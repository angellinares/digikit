//! The emulator controller: one owner thread for the (`!Send`) coupled
//! runtime, driven by commands. The desktop app's webview commands and the
//! protocol's RPC requests are two front ends to the same loop; both are
//! plain messages on one channel, so any host (desktop, daemon, a browser
//! worker with its own dispatcher) uses the same controller.
//!
//! The loop serves a command whenever one is waiting and otherwise advances
//! the guest by one chunk when a job (`step`, `run_until`, a cold boot) or the
//! free-run mode asks for it, so the UI and status requests stay live while a
//! job runs. See `docs/design/emulator-control.md`.

use std::{
    fs::File,
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU8, AtomicU64, Ordering},
        mpsc,
    },
    thread,
    time::{Duration, Instant},
};

use digi_coupled::{
    AudioOptions, CoupledRuntime as Runtime, STEP_CHUNK,
    pcm_observer::PcmSource,
    scenario::{self, Action, Scenario},
};
use elektron_native_boot::Snapshot;
use emmc_card::{Card, CardIdentity, RandomAccessRead};
use serde_json::{Value, json};
use sharc_peer::dsp_patch::DspPatch;

use crate::{
    cardmirror::Mirror,
    cards::{self, CardPaths},
    devicefolders::{DeviceFolders, DeviceFoldersConfig, device_ok},
    events::Events,
    firmware::{self, Analysis},
    health::{self, Alert, Health},
    load,
    proto::{Params, RpcError, RpcResult, base64, code},
    runtime_patch,
    snapshot_store::SnapshotStore,
};

pub const MAX_SYX: usize = 32 * 1024 * 1024;
/// Guest instructions NO is held when the controller closes the boot modal.
const NO_HOLD: u64 = 2_000_000;
/// How far a paced runtime may lag the wall clock before its stretch starts again, in seconds.
const PACE_SLACK_S: f64 = 0.05;

/// Pacing of a free-running runtime without audio: after `wall_s` seconds of wall clock a runtime that executed `executed` instructions
/// (`None`: its count went back) is ahead of the clock (`Some(true)`: wait), on time or a little behind (`Some(false)`: step), or
/// lagging by more than the slack (`None`: start the stretch again).
fn pace_ahead(wall_s: f64, executed: Option<u64>, ips: u64) -> Option<bool> {
    let seconds = executed? as f64 / ips as f64;
    if seconds + PACE_SLACK_S < wall_s {
        None
    } else {
        Some(seconds > wall_s)
    }
}

/// Most guest instructions a cold boot may take before it is called stuck.
const BOOT_LIMIT: u64 = 3_000_000_000;

type InitialButtons = Vec<(u8, bool)>;

fn parse_initial_buttons(value: Option<&Value>) -> Result<Option<InitialButtons>, RpcError> {
    let Some(value) = value else { return Ok(None) };
    let values = value
        .as_array()
        .ok_or_else(|| RpcError::bad_params("initial_buttons must be an array"))?;
    if values.len() > 32 {
        return Err(RpcError::bad_params(
            "initial_buttons exceeds 32 transitions",
        ));
    }
    values
        .iter()
        .map(|value| {
            let code = value
                .get("code")
                .and_then(Value::as_u64)
                .and_then(|n| u8::try_from(n).ok())
                .ok_or_else(|| {
                    RpcError::bad_params("initial_buttons code must be a logical u8 button")
                })?;
            let down = value
                .get("down")
                .and_then(Value::as_bool)
                .ok_or_else(|| RpcError::bad_params("initial_buttons down must be boolean"))?;
            Ok((code, down))
        })
        .collect::<Result<Vec<_>, _>>()
        .map(Some)
}

fn validate_initial_buttons(
    panel: &plusdrive_format::device_profile::PanelProfile,
    buttons: &[(u8, bool)],
) -> Result<(), RpcError> {
    let mut held = [0u8; 16];
    for &(code, down) in buttons {
        let (channel, bit) = panel
            .button(code)
            .ok_or_else(|| RpcError::bad_params("unknown initial logical button"))?;
        let mask = &mut held[channel as usize];
        let was_down = *mask & (1 << bit) != 0;
        if was_down == down {
            return Err(RpcError::bad_params(
                "initial_buttons must be transitions from the initial released state",
            ));
        }
        if down {
            *mask |= 1 << bit;
        } else {
            *mask &= !(1 << bit);
        }
    }
    Ok(())
}

struct FileBacking {
    file: Mutex<File>,
    len: u64,
    error: Arc<Mutex<Option<String>>>,
}
impl RandomAccessRead for FileBacking {
    fn len(&self) -> u64 {
        self.len
    }
    fn read_at(&self, offset: u64, destination: &mut [u8]) -> usize {
        let mut file = match self.file.lock() {
            Ok(file) => file,
            Err(_) => return 0,
        };
        if let Err(error) = file
            .seek(SeekFrom::Start(offset))
            .and_then(|_| file.read_exact(destination))
        {
            *self.error.lock().expect("backing error mutex") = Some(error.to_string());
            return 0;
        }
        destination.len()
    }
}
type ReadError = Arc<Mutex<Option<String>>>;

fn card(path: PathBuf) -> Result<(Card, ReadError), String> {
    let metadata = std::fs::metadata(&path).map_err(|e| format!("card image: {e}"))?;
    if !metadata.is_file() || metadata.len() % 512 != 0 {
        return Err("card image must be a regular 512-byte aligned file".into());
    }
    let identity = CardIdentity::from_env()?;
    let blocks = u32::try_from(metadata.len() / 512).map_err(|_| "card image is too large")?;
    if blocks > identity.blocks() {
        return Err(format!(
            "card image has {blocks:#x} sectors, more than the {} identity's {:#x}",
            identity.name(),
            identity.blocks()
        ));
    }
    let error = Arc::new(Mutex::new(None));
    let backing = FileBacking {
        file: Mutex::new(File::open(&path).map_err(|e| format!("card image: {e}"))?),
        len: metadata.len(),
        error: error.clone(),
    };
    let mut card = Card::with_backing(identity, Some(Box::new(backing)))
        .map_err(|e| format!("card: {e:?}"))?;
    apply_saved_overlay(&mut card, &path);
    Ok((card, error))
}

/// Where a card image keeps the firmware's writes between sessions.
pub fn overlay_path(image: &Path) -> PathBuf {
    image.with_file_name("overlay.bin")
}

/// Whether `card` took a saved overlay (`apply_saved_overlay`) when it was built and comes from a synced card folder: a card an earlier
/// boot used. The DT2 does not run its filesystem check again on such a card (docs/findings/37-boot-load.md), so the strict readiness
/// contract (`main-panel-fs-check-v1`) can never complete and the boot gets the relaxed one, as after a soft reset. A fresh card has no
/// writes and stays strict. Only a synced folder writes `overlay.bin` at quit; a test card has overlay data too, but its firmware has
/// not run the check yet, so it stays strict (tests that want the relaxed check ask for it).
fn saved_overlay_applied(card: Option<&Card>, synced: bool) -> bool {
    synced && card.is_some_and(|c| c.overlay_len() > 0)
}

/// Rename the saved overlay of `image` to `overlay.bin.set-aside-<ms since the epoch>` beside it; its new path, or `None` when
/// there is none. The card key hashes the overlay file, so the next load keys as a card without one.
fn set_aside_overlay(image: &Path) -> std::io::Result<Option<PathBuf>> {
    let path = overlay_path(image);
    if !path.is_file() {
        return Ok(None);
    }
    let ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis());
    let aside = path.with_file_name(format!("overlay.bin.set-aside-{ms}"));
    std::fs::rename(&path, &aside)?;
    Ok(Some(aside))
}

/// Put the writes a synced session saved next to `image` (`overlay.bin`) back on a fresh card. A damaged or
/// foreign file is ignored with a message. A ready snapshot restored afterwards brings its own overlay.
fn apply_saved_overlay(card: &mut Card, image: &Path) {
    let path = overlay_path(image);
    let Ok(bytes) = std::fs::read(&path) else {
        return;
    };
    let result = plusdrive_format::parse_overlay(&bytes)
        .map_err(|e| e.to_string())
        .and_then(|sectors| apply_overlay_sectors(card, &sectors));
    if let Err(error) = result {
        eprintln!("card: ignoring {}: {error}", path.display());
    }
}

/// Lay sectors the guest wrote over a fresh card.
fn apply_overlay_sectors(
    card: &mut Card,
    sectors: &[emmc_card::CardOverlaySector],
) -> Result<(), String> {
    let state = emmc_card::CardCheckpoint {
        blocks: card.blocks(),
        rca: card.rca(),
        selected: card.selected(),
        overlay: Default::default(),
    };
    card.restore_checkpoint_sectors(&state, sectors)
        .map_err(|e| format!("{e:?}"))
}

/// A digest of an overlay, for the key of a cached cold boot that started from it.
#[cfg(feature = "sharc")]
fn overlay_digest(sectors: &[emmc_card::CardOverlaySector]) -> Vec<u8> {
    use sha2::{Digest, Sha256};
    let mut hash = Sha256::new();
    for s in sectors {
        hash.update(s.sector.to_le_bytes());
        hash.update(&s.written);
        hash.update(&s.data);
    }
    hash.finalize().to_vec()
}

fn card_for(image: Option<PathBuf>) -> Result<(Option<Card>, Option<ReadError>), String> {
    match image {
        Some(path) => card(path).map(|(card, error)| (Some(card), Some(error))),
        None => Ok((None, None)),
    }
}

fn runtime_from(
    bytes: &[u8],
    image: Option<PathBuf>,
    audio: Option<&AudioOptions>,
    host_playback: bool,
    synced: bool,
) -> Result<(Runtime, Option<ReadError>), String> {
    let (card, error) = card_for(image)?;
    let used_card = saved_overlay_applied(card.as_ref(), synced);
    let mut runtime = Runtime::with_host_playback(bytes, card, audio, host_playback)?;
    if used_card {
        runtime.relax_fs_check();
    }
    Ok((runtime, error))
}

pub type Reply = mpsc::Sender<Result<Snapshot, String>>;
pub type JsonReply = mpsc::Sender<Result<Value, String>>;
pub type RpcReply = mpsc::Sender<RpcResult>;

/// What a host sends the controller. The first group is the desktop app's
/// webview protocol (session-checked, one `Snapshot` per answer); `Rpc` is the
/// control protocol.
pub enum Command {
    Diagnostics {
        session: u64,
        reply: JsonReply,
    },
    AudioStatus {
        session: u64,
        reply: JsonReply,
    },
    Startup {
        reply: Reply,
    },
    Load {
        session: u64,
        bytes: Vec<u8>,
        card: Option<PathBuf>,
        reply: Reply,
    },
    Restart {
        session: u64,
        next_session: u64,
        reply: Reply,
    },
    Step {
        session: u64,
        budget: u32,
        reply: Reply,
    },
    Button {
        session: u64,
        code: u8,
        down: bool,
        reply: Reply,
    },
    Turn {
        session: u64,
        encoder: u8,
        detents: i32,
        reply: Reply,
    },
    Tap {
        session: u64,
        code: u8,
        hold: u32,
        reply: Reply,
    },
    Stop {
        session: u64,
        reply: Reply,
    },
    Rpc {
        method: String,
        params: Value,
        reply: RpcReply,
    },
}

/// Who advances the guest.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    /// The webview pump's `emu_step` (desktop scenario runs).
    Ui,
    /// Nobody; `emu_step` returns the status without stepping.
    Paused,
    /// The controller, chunk after chunk, whenever it is idle, waiting while
    /// the output audio queue is at its target (the desktop default).
    Free,
}

impl Mode {
    pub fn name(self) -> &'static str {
        match self {
            Mode::Ui => "ui",
            Mode::Paused => "paused",
            Mode::Free => "free",
        }
    }
    pub fn parse(text: &str) -> Option<Self> {
        match text {
            "ui" => Some(Mode::Ui),
            "paused" => Some(Mode::Paused),
            "free" => Some(Mode::Free),
            _ => None,
        }
    }
}

/// A scenario to run in the `Step` path (the desktop `--scenario` mode); the
/// controller raises `scenario.done` when it ends.
pub struct ScenarioSetup {
    pub scenario: Scenario,
}

pub fn load_scenario(spec: &str) -> Result<Scenario, String> {
    if Path::new(spec).is_file() {
        let text = std::fs::read_to_string(spec).map_err(|e| format!("scenario file: {e}"))?;
        let value: Value =
            serde_json::from_str(&text).map_err(|e| format!("scenario file: {e}"))?;
        let found = scenario::find_scenario(&value)
            .ok_or("scenario file has no scenario (need \"scenarios\" or a scenario object)")?;
        scenario::parse_scenario(found)
    } else {
        scenario::parse_scenarios(scenario::DEFAULT_SCENARIOS)?
            .into_iter()
            .find(|candidate| candidate.name == spec)
            .ok_or_else(|| format!("unknown scenario: {spec}"))
    }
}

/// The audio inputs for the firmware with the given base SHA-256 (hex), or why there are none.
pub type AudioResolver = Arc<dyn Fn(&str) -> Result<AudioOptions, String> + Send + Sync>;

pub struct Config {
    pub audio: Option<AudioOptions>,
    /// The desktop analyzer source, when the host supplies one.
    pub pcm_source: Option<Arc<PcmSource>>,
    /// The ready inputs (DSP image, DSP state, ColdFire snapshot) of other devices than `audio`'s, for a build with
    /// the second generated core: a firmware loaded for one of them boots coupled (audio, DSP, restart) instead of
    /// ColdFire only. Matched by the firmware the inputs were made for (`SOURCE.json`, else `expected_syx`).
    pub audio_alt: Vec<AudioOptions>,
    /// Resolves the audio inputs per firmware load from the base firmware's SHA-256 (the desktop app, from the device profile).
    /// An `Err` is reported as an `audio.unavailable` event and the load runs ColdFire only. None: `audio` and `audio_alt` apply.
    pub audio_resolver: Option<AudioResolver>,
    pub scenario: Option<ScenarioSetup>,
    pub mode: Mode,
    /// The run directory. Patched-firmware snapshots are cached in `Config::snapshot_dir`, else `<run_dir>/patched`, or in `DIGI_SNAPSHOT_DIR` when it is set
    /// (a store that many run dirs share: its entries are named by their content key).
    pub run_dir: PathBuf,
    /// An explicit snapshot store; it takes precedence over `DIGI_SNAPSHOT_DIR` and `<run_dir>/patched`. A host that gives
    /// identical cards a shared boot cache sets it, instead of the process environment.
    pub snapshot_dir: Option<PathBuf>,
    pub events: Events,
    /// Called on the controller thread when `quit` arrives, after the reply.
    pub on_quit: Option<Box<dyn Fn() + Send>>,
    /// Keep the last loaded card in `<run_dir>/cards/last.json` and mount it
    /// again when a DT2 firmware is loaded without a card (the desktop app;
    /// off for scenarios and tests, which must not depend on earlier runs).
    pub remember_card: bool,
    /// Free running without a DSP audio session (a ColdFire-only runtime, as a DT2 opened in a session that has the DN2's audio inputs)
    /// waits for the wall clock: one emulated second per second. Without it such a runtime runs as fast as the CPU allows (about 20 times
    /// real time), and a mouse click on the faceplate lasts seconds of emulated time: the firmware sees a long press, so SETTINGS opens
    /// nothing. The desktop app sets it; the daemon and the tests keep the full speed.
    pub pace_free: bool,
    /// The host plays live audio (the desktop app; the daemon and the tests do not). A runtime built from `AudioOptions` follows
    /// `AudioOptions::playback` (the desktop sets both from `--no-audio`); a runtime built without options, a device with no
    /// SHARC+ profile, follows this, so every device's player (SHARC or peer CPU) has the one setting.
    pub playback: bool,
    /// The +Drive folder the startup card (`firmware.load`'s `card`) was built from: `card.export` writes
    /// there, and with `sync` a quit does so too.
    pub card_folder: Option<CardSource>,
    /// The folder the module store is mirrored to for the first load of the session (`--mirror-dir`); with `device_folders` it is only
    /// the default for the first device: a load of another device uses that device's folder. None: the device's own folder.
    pub mirror_dir: Option<PathBuf>,
    /// One folder per device (`plus_drive/<device>/` or the user's choice): the module store is mirrored to it, and the card of a load
    /// without a `card` is built from it (`devicefolders.rs`). None: only `mirror_dir`, if given.
    pub device_folders: Option<DeviceFoldersConfig>,
    /// The repository root that `firmware.load {runtime: true}` reads the module library and device files from
    /// (default: `$DIGI_REPO_ROOT`, else the working directory's repository; see `runtime_patch::find_root`).
    pub repo_root: Option<PathBuf>,
    /// The DSP choice the launcher asked for (`--no-dsp`, `--dsp-on`); the loads that do not name one use it (`firmware.load {dsp}`),
    /// None meaning on. On: coupled DSP audio when its inputs are set, a peer CPU that runs its program. Off: no DSP session, and the
    /// mailbox responder for a peer CPU. A webview reads it as `status.dsp_flag` and adopts it instead of its own saved choice.
    pub dsp: Option<bool>,
    /// Where runtime patching caches patched images (default `<repo root>/out/runtime-cache`); the desktop app uses its state directory.
    pub runtime_cache_dir: Option<PathBuf>,
    /// Where +Drive exports and mirror backups go when the request names none. `$DIGI_PLUSDRIVE_OUT` still wins;
    /// None: `out/plusdrive`.
    pub plusdrive_out_dir: Option<PathBuf>,
}

/// A +Drive folder and what to do with the firmware's changes to its card.
#[derive(Clone, Debug)]
pub struct CardSource {
    pub dir: PathBuf,
    /// Export the changes to `dir` when the session ends.
    pub sync: bool,
    /// Where exports and backups go (default `$DIGI_PLUSDRIVE_OUT` or `out/plusdrive`).
    pub out: Option<PathBuf>,
}

impl Config {
    pub fn new(audio: Option<AudioOptions>) -> Self {
        Self {
            audio,
            pcm_source: None,
            audio_alt: Vec::new(),
            audio_resolver: None,
            scenario: None,
            mode: Mode::Ui,
            run_dir: PathBuf::from("out/native/run"),
            snapshot_dir: None,
            events: Events::default(),
            on_quit: None,
            remember_card: false,
            playback: false,
            pace_free: false,
            card_folder: None,
            mirror_dir: None,
            device_folders: None,
            repo_root: None,
            dsp: None,
            runtime_cache_dir: None,
            plusdrive_out_dir: None,
        }
    }
}

/// A cloneable way to talk to a running controller.
#[derive(Clone)]
pub struct Handle {
    sender: mpsc::Sender<Command>,
    events: Events,
    /// Set by the controller while a job (a step run, a card or a patched boot) is running.
    working: Arc<AtomicBool>,
}

impl Handle {
    pub fn sender(&self) -> &mpsc::Sender<Command> {
        &self.sender
    }
    pub fn events(&self) -> &Events {
        &self.events
    }
    /// Whether a job is running now. A long job asks nothing of its clients, so this counts as activity for `--idle-exit`.
    pub fn working(&self) -> bool {
        self.working.load(Ordering::Relaxed)
    }
    /// Run one protocol method and wait for its result. A job method
    /// (`step`, `run_until`, a cold-boot `firmware.load`) answers when it ends.
    pub fn call(&self, method: &str, params: Value) -> RpcResult {
        let (reply, response) = mpsc::channel();
        self.sender
            .send(Command::Rpc {
                method: method.to_string(),
                params,
                reply,
            })
            .map_err(|_| RpcError::io("emulator controller stopped"))?;
        response
            .recv()
            .map_err(|_| RpcError::io("emulator controller dropped the reply"))?
    }
}

/// Start the controller thread.
pub fn spawn(config: Config) -> (Handle, thread::JoinHandle<()>) {
    let (sender, receiver) = mpsc::channel();
    let events = config.events.clone();
    let working = Arc::new(AtomicBool::new(false));
    let shared = Arc::clone(&working);
    let join = thread::Builder::new()
        .name("digi-controller".into())
        .spawn(move || {
            let mut actor = Actor::new(receiver, config);
            actor.working = shared;
            actor.run();
        })
        .expect("spawn controller thread");
    (
        Handle {
            sender,
            events,
            working,
        },
        join,
    )
}

/// What the controller knows about the firmware it is running.
/// What a swap leaves behind: the image now running is the baseline with module code written over it, and the boot cache holds the
/// baseline's ready state, not the running image's.
struct ReloadState {
    /// SHA-256 of the image running after the last `dev.reload`. The state is valid while `Loaded::current` still is that image.
    running_sha: String,
    /// The image whose ready pair is in the boot cache: the last image that was booted or restored from it.
    baseline: Vec<u8>,
}

/// A `dev.reload` reply with the build report of `build: true` added.
fn with_build(mut reply: Value, build: &Option<Value>) -> Value {
    if let Some(b) = build {
        reply["build"] = b.clone();
    }
    reply
}

/// The modules `dev.reload` swaps without a boot, besides every module that requires `core/ui`.
const SWAP_DEFAULT: &[&str] = &["core/ui", "core/digikit-menu"];

/// Identity of an image recovered from guest-programmed flash and installed by a soft reset.
struct FlashBoot {
    from_epoch: u64,
    container_sha256: String,
    syx_sha256: String,
}

impl FlashBoot {
    fn read(
        flash: &[u8],
        like: &[u8],
        from_epoch: u64,
    ) -> patchkit::error::Result<(Vec<u8>, Self)> {
        let image = patchkit::flash::image_from_flash(flash, like)?;
        // This is the container just validated and reconstructed from flash, without the erased tail.
        let container = patchkit::flash::container_of(&image)?;
        let boot = Self {
            from_epoch,
            container_sha256: firmware::sha256_hex(&container),
            syx_sha256: firmware::sha256_hex(&image),
        };
        Ok((image, boot))
    }

    fn receipt(&self) -> Value {
        json!({
            "from_epoch": self.from_epoch,
            "container_sha256": self.container_sha256,
            "syx_sha256": self.syx_sha256,
        })
    }
}

fn includes_runtime(modules: &[String]) -> bool {
    modules
        .iter()
        .any(|module| patchkit::live::owner_id(module) == "core/runtime")
}

fn patch_runtime_info(image: &[u8]) -> Option<Value> {
    patchkit::verify::patch_record(image)
        .ok()
        .flatten()
        .map(|record| {
            json!({
                "patched": false, "reason": "the image has a patch record",
                "has_runtime": includes_runtime(&record.modules),
                "modules": record.modules, "base_sha256": record.base_sha256,
            })
        })
}

fn installed_runtime_info(image: &[u8], report: &Value) -> Option<Value> {
    report
        .get("runtime")
        .filter(|r| r["patched"] == true && r["set"].is_string())
        .cloned()
        .or_else(|| patch_runtime_info(image))
}

/// The runtime report of a load. A report this load built (`patched: true`) is the answer. Otherwise the report kept for the same installed image (a restart) stays: an input that
/// already has a patch record reports `patched: false` without a set, which would replace the kept report with less.
fn load_runtime_report(requested: Option<Value>, kept: Option<Value>) -> Option<Value> {
    match requested {
        Some(r) if r["patched"] == true => Some(r),
        other => kept.or(other),
    }
}

struct Loaded {
    /// The .syx the DSP audio profile and the device profile belong to, when
    /// known (a first load of an already patched .syx has none).
    base: Option<Vec<u8>>,
    base_sha: String,
    /// The firmware as running now (the base plus injected changes).
    current: Vec<u8>,
    /// The patch report belongs to these installed bytes, never to a load still in progress.
    runtime_info: Option<Value>,
    card: Option<PathBuf>,
    base_analysis: Option<Analysis>,
    current_analysis: Option<Analysis>,
}

impl Loaded {
    fn stock(bytes: Vec<u8>, card: Option<PathBuf>) -> Self {
        Self {
            base_sha: firmware::sha256_hex(&bytes),
            base: Some(bytes.clone()),
            runtime_info: patch_runtime_info(&bytes),
            current: bytes,
            card,
            base_analysis: None,
            current_analysis: None,
        }
    }
    /// A patched image loaded as stock (the daemon's command line) is its own base here. Its patch record names the real base:
    /// take the stock image of that SHA-256 from `firmware/` (the ready inputs and the DSP at boot belong to the base).
    fn find_base(&mut self) -> Result<(), String> {
        if self.base.as_deref() != Some(self.current.as_slice()) {
            return Ok(());
        }
        let Some(record) = patchkit::verify::patch_record(&self.current).ok().flatten() else {
            return Ok(());
        };
        if record.base_sha256 == self.base_sha {
            return Ok(());
        }
        let registry =
            plusdrive_format::device_profile::Registry::load().map_err(|e| e.to_string())?;
        let name = registry
            .identify(&record.base_sha256)
            .map_err(|e| format!("the patched image's base is not a known firmware: {e}"))?
            .1
            .filename
            .clone()
            .ok_or("the base firmware has no file name in its device file")?;
        // `$DIGI_FIRMWARE_DIR`, else `firmware/` of the working directory or an ancestor of the executable (as `devices/`)
        let mut dirs: Vec<PathBuf> = Vec::new();
        if let Some(dir) = std::env::var_os("DIGI_FIRMWARE_DIR") {
            dirs.push(dir.into());
        } else {
            if let Ok(cwd) = std::env::current_dir() {
                dirs.extend(cwd.ancestors().map(|a| a.join("firmware")));
            }
            if let Ok(exe) = std::env::current_exe() {
                dirs.extend(exe.ancestors().skip(1).map(|a| a.join("firmware")));
            }
        }
        let bytes = dirs
            .iter()
            .find_map(|dir| std::fs::read(dir.join(&name)).ok())
            .ok_or_else(|| format!("the patched image's base firmware/{name} was not found"))?;
        if firmware::sha256_hex(&bytes) != record.base_sha256 {
            return Err(format!(
                "firmware/{name} is not the base this image was patched from"
            ));
        }
        self.base_sha = record.base_sha256;
        self.base = Some(bytes);
        self.base_analysis = None;
        Ok(())
    }
    fn ensure_analysis(&mut self) -> Result<(), String> {
        if self.current_analysis.is_none() {
            self.current_analysis = Some(Analysis::of(&self.current)?);
        }
        if self.base_analysis.is_none() {
            self.base_analysis = match &self.base {
                Some(base) if *base == self.current => self.current_analysis.clone(),
                Some(base) => Some(Analysis::of(base)?),
                None => None,
            };
        }
        Ok(())
    }
}

struct Scheduled {
    at: u64,
    action: Action,
}

enum Until {
    Elapsed(u64),
    Icount(u64),
    Frames(u64),
}

enum JobKind {
    Steps {
        end: u64,
    },
    Until(Until),
    /// A cold boot to the ready state; saves the snapshot cache when given.
    Boot {
        cache: Option<PathBuf>,
        limit: u64,
    },
}

struct Job {
    kind: JobKind,
    /// A ColdFire-only guest flash publishes its receipt when the boot reaches ready.
    flash_boot: Option<FlashBoot>,
    reply: RpcReply,
    started: Instant,
    wall_limit: Option<f64>,
    /// Fields merged into the final result (the `firmware.load` report).
    partial: Value,
    /// A scenario-style label for events.
    label: &'static str,
}

struct ScenarioRun {
    scenario: Scenario,
    next: usize,
    started: Option<Instant>,
}

/// SHA-256 of the .syx the ready inputs of `audio` were made for: `SOURCE.json` next to the DSP image, else the file `expected_syx`.
fn ready_inputs_sha(audio: &AudioOptions) -> Option<String> {
    let source = audio
        .image
        .parent()
        .and_then(|dir| std::fs::read_to_string(dir.join("SOURCE.json")).ok())
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .and_then(|v| v["syx_sha256"].as_str().map(str::to_string));
    source.or_else(|| {
        let bytes = std::fs::read(audio.expected_syx.as_ref()?).ok()?;
        Some(cards::sha256_hex(&bytes))
    })
}

/// A first patched coupled load has no retained stock bytes for its DSP diff. Use only the configured
/// automatic profile's explicit stock path, and validate its identity before the existing loader sees it.
fn first_coupled_stock_base(
    audio: Option<&AudioOptions>,
    base_sha: &str,
) -> Result<Option<Vec<u8>>, String> {
    let Some(audio) = audio.filter(|a| a.automatic && !a.zero) else {
        return Ok(None);
    };
    let path = audio
        .expected_syx
        .as_ref()
        .ok_or("first patched coupled load requires an explicit stock profile")?;
    let bytes = std::fs::read(path).map_err(|e| {
        format!(
            "cannot read first coupled stock profile {}: {e}",
            path.display()
        )
    })?;
    if firmware::sha256_hex(&bytes) != base_sha {
        return Err(format!(
            "first coupled stock profile {} does not match declared base_sha256 {base_sha}",
            path.display()
        ));
    }
    Ok(Some(bytes))
}

struct Actor {
    rx: mpsc::Receiver<Command>,
    /// The audio options in force: a loaded card's own ready state replaces the
    /// launch options' until a firmware is loaded without a card.
    audio: Option<AudioOptions>,
    audio_default: Option<AudioOptions>,
    /// The ready inputs of other devices (`Config::audio_alt`): a firmware of one of them boots coupled on its own DSP.
    audio_alt: Vec<AudioOptions>,
    /// Per-load audio inputs from the host (`Config::audio_resolver`); when set it replaces `audio_default`/`audio_alt`.
    audio_resolver: Option<AudioResolver>,
    run_dir: PathBuf,
    snapshot_dir: Option<PathBuf>,
    events: Events,
    on_quit: Option<Box<dyn Fn() + Send>>,
    runtime: Option<Runtime>,
    pcm_source: Option<Arc<PcmSource>>,
    /// DSP blocks, instructions and idle-skipped instructions the worker had counted when `sharc.profile` started counting.
    sharc_profile_base: (u64, u64, u64),
    /// `cf.profile` and `sharc.profile` were switched on and not off since: a new runtime (firmware load, restart) starts them again.
    #[cfg(feature = "cf-profile")]
    cf_profile_wanted: bool,
    #[cfg(feature = "cf-profile")]
    cf_profile_peer_wanted: bool,
    #[cfg(feature = "sharc-profile")]
    sharc_profile_wanted: bool,
    /// How many times a new runtime re-armed each profile since the last explicit `enable` of that profile: the counters of a
    /// read restarted that many times, and the reader can tell its recording has a gap.
    #[cfg(feature = "cf-profile")]
    cf_profile_restarts: u64,
    #[cfg(feature = "cf-profile")]
    cf_profile_peer_restarts: u64,
    #[cfg(feature = "sharc-profile")]
    sharc_profile_restarts: u64,
    /// The session id the webview protocol checks.
    session: u64,
    /// Raised whenever the runtime is replaced, whoever asked.
    epoch: u64,
    loaded: Option<Loaded>,
    read_error: Option<ReadError>,
    startup_snapshot: Option<Snapshot>,
    scenario_run: Option<ScenarioRun>,
    mode: Mode,
    job: Option<Job>,
    schedule: Vec<Scheduled>,
    /// A frame a control chunk produced that the webview has not seen yet.
    held_frame: Option<Vec<u8>>,
    /// Panel LED values (and RGB) a control chunk consumed that the webview has not seen yet.
    held_leds: Option<(String, Option<String>)>,
    /// A card being built and booted on a worker thread.
    card_job: Option<CardJob>,
    /// A patched MAIN being cold booted with DSP audio on a worker thread.
    patch_job: Option<PatchJob>,
    /// Shared with `Handle::working`.
    working: Arc<AtomicBool>,
    /// The last card job's outcome, for `card.status`.
    card_last: Value,
    /// The +Drive folder the loaded card was built from, with the card image it belongs to:
    /// `card.export` without a `dir` writes there, and a quit does so when `sync` was set.
    card_folder: Option<CardFolder>,
    /// The module store mirrored to the folder of the loaded device (`card.folder`, `card.sync`); `mirror_select` follows the device.
    mirror: Option<Mirror>,
    /// The mirror runs (`--mirror-dir` or the device folders with sync).
    mirror_on: bool,
    /// `--mirror-dir`: the folder of the first device that loads.
    mirror_first: Option<PathBuf>,
    /// The folder of each device (the user's choices and the defaults).
    folders: DeviceFolders,
    /// Build the card of a load from the device's folder (`device_folders` is set).
    device_cards: bool,
    /// Export the card's changes to the device's folder on quit (`device_folders.sync`).
    folder_sync: bool,
    /// The running card was built from this device folder: (image, folder). A card the user chose (samples) is not.
    auto_card: Option<(PathBuf, PathBuf)>,
    /// The card `default_card` just built from a device folder, taken by the load that mounts it.
    next_auto: Option<(PathBuf, PathBuf)>,
    /// Press NO once the runtime is ready (closes DT2's FILE SYSTEM OK modal).
    auto_no: bool,
    /// `firmware.load {auto_no}`: press NO once the runtime it installs is ready.
    want_auto_no: bool,
    remember_card: bool,
    /// `Config::playback`.
    host_playback: bool,
    /// `Config::pace_free`.
    pace_free: bool,
    /// The wall clock and the emulated instruction count at the start of the current paced stretch (see `must_wait_for_clock`).
    pace_anchor: Option<(Instant, u64)>,
    /// Taken by the first load that mounts a card image.
    startup_card_folder: Option<CardSource>,
    repo_root: Option<PathBuf>,
    /// `Config::runtime_cache_dir`.
    runtime_cache_dir: Option<PathBuf>,
    /// `Config::plusdrive_out_dir`.
    plusdrive_out_dir: Option<PathBuf>,
    /// The last guest flash that installed the current image. Explicit loads drop the receipt.
    flash_boot: Option<FlashBoot>,
    /// The ready state `dev.reload` restores before it writes module code (see `rpc_dev_reload`).
    reload: Option<ReloadState>,
    /// The `runtime.maps` answer for the image with this SHA-256 (the apply that makes it takes about a second).
    maps_cache: Option<(String, Value)>,
    quit: bool,
    /// Fault, DSP halt and main-loop stall detection (events `fault`, `halt`, `stall`).
    health: Health,
    /// Live CPU meters (`status.load`).
    load_meter: load::Meter,
    health_tick: u32,
    /// The guest wrote SOFTRST to RCM.RCR (`Status::soft_reset`): the boot is restarted when the running job has finished.
    reset_pending: bool,
    /// The card writes of the run that asked for the reset, for the cold boot that follows (the card keeps its contents).
    reset_overlay: Option<Vec<emmc_card::CardOverlaySector>>,
    /// `card.reset_overlay` set the saved overlay aside: this session's card writes are not saved or exported at quit. A new
    /// runtime (the reload that follows) clears it.
    overlay_set_aside: bool,
    /// The DSP choice in force (`Config::dsp`, then the last `firmware.load {dsp}`): false boots ColdFire only, with the responder for a peer CPU.
    dsp: bool,
    /// `Config::dsp`, kept for `status.dsp_flag`.
    dsp_flag: Option<bool>,
    /// Soft resets in a row before the boot got ready (a bound for boot loops).
    boot_resets: u32,
    /// CPU exceptions run the guest's handler (RPC `cpu.exceptions`), for every runtime installed from now on.
    deliver_exceptions: bool,
    /// The PC probe (RPC `pc.probe.set`), armed in every runtime installed from now on, so it is active from reset.
    pc_probe: Option<elektron_native_boot::PcProbeSpec>,
    /// The RAM range the model keeps across a soft reset (`keep_ram` of the device profile), as the guest left it, for the cold boot that follows.
    reset_ram: Option<Vec<u8>>,
}

/// `plus_drive/` for the device folders: `$DIGI_PLUS_DRIVE`, else the repository's (the app runs from a checkout). None outside one.
fn default_plus_drive_root(repo_root: Option<&Path>) -> Option<PathBuf> {
    std::env::var_os("DIGI_PLUS_DRIVE")
        .map(PathBuf::from)
        .or_else(|| {
            runtime_patch::find_root(repo_root)
                .ok()
                .map(|root| root.join("plus_drive"))
        })
}

fn no_firmware<T>() -> Result<T, RpcError> {
    Err(RpcError::no_firmware())
}

/// The ColdFire core a `cf.profile` call addresses.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[cfg_attr(not(feature = "cf-profile"), allow(dead_code))]
enum CfCore {
    Main,
    Peer,
}

#[cfg_attr(not(feature = "cf-profile"), allow(dead_code))]
impl CfCore {
    fn parse(core: Option<&str>) -> Result<Self, RpcError> {
        match core {
            None | Some("main") => Ok(Self::Main),
            Some("peer") => Ok(Self::Peer),
            Some(other) => Err(RpcError::bad_params(format!(
                "core is \"main\" or \"peer\", not \"{other}\""
            ))),
        }
    }
}

/// The peer profile needs a peer core in the runtime (its presence comes from the device profile).
#[cfg_attr(not(feature = "cf-profile"), allow(dead_code))]
fn require_peer(has_peer_cpu: bool) -> Result<(), RpcError> {
    if has_peer_cpu {
        Ok(())
    } else {
        Err(RpcError::bad_params(
            "no peer CPU in this runtime (the device has none, or it runs the mailbox responder)",
        ))
    }
}

#[cfg(feature = "sharc")]
fn frames(runtime: &Runtime) -> u64 {
    runtime.frames_sent()
}
#[cfg(not(feature = "sharc"))]
fn frames(_runtime: &Runtime) -> u64 {
    0
}

#[cfg(feature = "sharc")]
fn dsp_halted(runtime: &Runtime) -> Option<String> {
    runtime.dsp_halted()
}
#[cfg(not(feature = "sharc"))]
fn dsp_halted(_runtime: &Runtime) -> Option<String> {
    None
}
#[cfg(feature = "sharc")]
fn sink_underruns(runtime: &Runtime) -> Option<u64> {
    runtime.sink_underruns()
}
#[cfg(not(feature = "sharc"))]
fn sink_underruns(_runtime: &Runtime) -> Option<u64> {
    None
}

impl Actor {
    fn new(rx: mpsc::Receiver<Command>, config: Config) -> Self {
        Self {
            rx,
            audio_default: config.audio.clone(),
            audio_alt: config.audio_alt,
            audio_resolver: config.audio_resolver,
            audio: config.audio.filter(|_| config.dsp != Some(false)),
            run_dir: config.run_dir,
            snapshot_dir: config.snapshot_dir,
            events: config.events,
            on_quit: config.on_quit,
            runtime: None,
            pcm_source: config.pcm_source,
            sharc_profile_base: (0, 0, 0),
            #[cfg(feature = "cf-profile")]
            cf_profile_wanted: false,
            #[cfg(feature = "cf-profile")]
            cf_profile_peer_wanted: false,
            #[cfg(feature = "sharc-profile")]
            sharc_profile_wanted: false,
            #[cfg(feature = "cf-profile")]
            cf_profile_restarts: 0,
            #[cfg(feature = "cf-profile")]
            cf_profile_peer_restarts: 0,
            #[cfg(feature = "sharc-profile")]
            sharc_profile_restarts: 0,
            session: 0,
            epoch: 0,
            loaded: None,
            read_error: None,
            startup_snapshot: None,
            scenario_run: config.scenario.map(|setup| ScenarioRun {
                scenario: setup.scenario,
                next: 0,
                started: None,
            }),
            mode: config.mode,
            job: None,
            schedule: Vec::new(),
            held_frame: None,
            held_leds: None,
            card_job: None,
            patch_job: None,
            working: Arc::new(AtomicBool::new(false)),
            card_last: json!({"state": "idle"}),
            card_folder: None,
            mirror: None,
            mirror_on: config.mirror_dir.is_some()
                || config.device_folders.as_ref().is_some_and(|f| f.sync),
            mirror_first: config.mirror_dir,
            device_cards: config.device_folders.is_some(),
            folder_sync: config.device_folders.as_ref().is_some_and(|f| f.sync),
            folders: match &config.device_folders {
                Some(f) => DeviceFolders::new(
                    f.root
                        .clone()
                        .or_else(|| default_plus_drive_root(config.repo_root.as_deref())),
                    f.choices.clone(),
                ),
                None => DeviceFolders::default(),
            },
            auto_card: None,
            next_auto: None,
            auto_no: false,
            want_auto_no: false,
            remember_card: config.remember_card,
            host_playback: config.playback,
            pace_free: config.pace_free,
            pace_anchor: None,
            startup_card_folder: config.card_folder,
            repo_root: config.repo_root,
            runtime_cache_dir: config.runtime_cache_dir,
            plusdrive_out_dir: config.plusdrive_out_dir,
            flash_boot: None,
            reload: None,
            maps_cache: None,
            quit: false,
            health: Health::new(
                std::env::var("DIGI_STALL_MS")
                    .ok()
                    .and_then(|v| v.parse().ok())
                    .unwrap_or(health::DEFAULT_STALL_MS),
            ),
            load_meter: load::Meter::default(),
            health_tick: 0,
            reset_pending: false,
            reset_overlay: None,
            overlay_set_aside: false,
            boot_resets: 0,
            deliver_exceptions: false,
            pc_probe: None,
            reset_ram: None,
            dsp: config.dsp.unwrap_or(true),
            dsp_flag: config.dsp,
        }
    }

    /// The launch audio options of the device whose firmware has SHA-256 `base_sha` (the stock image a patched one is made from): the
    /// default or the alternate whose ready inputs were made for it, else the default (which then reports why it cannot be used).
    fn audio_for_base(&self, base_sha: &str) -> Option<AudioOptions> {
        if let Some(resolver) = &self.audio_resolver {
            return match resolver(base_sha) {
                Ok(options) => Some(options),
                Err(reason) => {
                    self.emit("audio.unavailable", json!({"reason": reason}));
                    None
                }
            };
        }
        let default = self.audio_default.as_ref();
        default
            .into_iter()
            .chain(self.audio_alt.iter())
            .find(|a| ready_inputs_sha(a).is_some_and(|sha| sha == base_sha))
            .or(default)
            .cloned()
    }

    /// The RAM range the device model keeps across a soft reset: `(base, bytes)` from the device file (`[digikit] keep_base`, `keep_bytes`).
    fn keep_ram_range(&mut self) -> Option<(u32, u32)> {
        let diag = self.runtime.as_mut()?.diagnostics();
        let device = diag["device"].as_str()?;
        plusdrive_format::device_profile::Registry::load()
            .ok()?
            .keep_ram(device)
    }

    /// The guest asked for a soft reset (RCM.RCR): boot the same patched firmware again from the reset entry, on the card as the
    /// guest left it (its writes laid over the image), with coupled DSP audio when available.
    fn soft_reset(&mut self) {
        // The guest rewrote the flash container (the OS upgrade): the bootstrap boots what it wrote, so the emulator does too.
        let installed_flash = self.flash_boot.take();
        let mut flash_boot = self
            .job
            .as_mut()
            .and_then(|job| job.flash_boot.take())
            .or(installed_flash);
        let mut flashed_image = None;
        if let (Some(runtime), Some(loaded)) = (&self.runtime, &self.loaded) {
            let writes = runtime.flash_writes();
            if writes.erases > 0 || writes.programs > 0 {
                flash_boot = None;
            }
            if writes.programs > 0
                && let Some(flash) = runtime.flash_bytes(0x80000, 0x300000)
            {
                match FlashBoot::read(flash, &loaded.current, self.epoch) {
                    Ok((image, boot)) => {
                        self.emit("flash.booted", json!({"sha256": boot.syx_sha256}));
                        flashed_image = Some(image);
                        flash_boot = Some(boot);
                    }
                    Err(e) => self.emit("flash.invalid", json!({"reason": e.to_string()})),
                }
            }
        }
        // A firmware given on the command line is loaded as stock, without an analysis: make it here.
        let analysed = match self.loaded.as_mut() {
            Some(loaded) => loaded.find_base().and_then(|()| {
                if let Some(image) = &flashed_image {
                    return Analysis::of(image);
                }
                loaded.ensure_analysis()?;
                Ok(loaded
                    .current_analysis
                    .clone()
                    .expect("ensure_analysis made it"))
            }),
            None => Err("no firmware loaded".into()),
        };
        let new = match analysed {
            Ok(new) => new,
            Err(reason) => {
                self.reset_overlay = None;
                self.reset_ram = None;
                self.emit(
                    "cpu.reset",
                    json!({"restart": "unsupported", "reason": reason}),
                );
                self.finish_job(Err(RpcError::new(
                    code::GUEST_FAULT,
                    "boot loop: the restart failed",
                )));
                self.mode = Mode::Paused;
                return;
            }
        };
        let loaded = self.loaded.as_ref().expect("checked above");
        let same_image = flashed_image.is_none();
        let runtime_info = same_image.then(|| loaded.runtime_info.clone()).flatten();
        let (bytes, card, base_sha, base_bytes) = (
            flashed_image.unwrap_or_else(|| loaded.current.clone()),
            loaded.card.clone(),
            loaded.base_sha.clone(),
            loaded.base.clone(),
        );
        self.reset_overlay = self.runtime.as_ref().map(|r| r.card_overlay());
        self.reset_ram = self
            .keep_ram_range()
            .and_then(|(base, bytes)| self.runtime.as_mut().map(|r| r.peek_ram(base, bytes)));
        let (tx, _rx) = mpsc::channel();
        // A reset during boot continues the original load request, as the coupled worker does.
        let boot = self.job.take();
        let reply = boot.as_ref().map_or(&tx, |job| &job.reply);
        let mut report = boot
            .as_ref()
            .map_or_else(|| json!({}), |job| job.partial.clone());
        if let Some(fields) = report.as_object_mut() {
            fields.remove("runtime");
        }
        if let Some(runtime) = runtime_info {
            report["runtime"] = runtime;
        }
        match self.load_patched(
            bytes,
            card,
            new,
            base_sha,
            base_bytes,
            &mut report,
            "cold",
            None,
            reply,
        ) {
            Ok(true) => {
                // A coupled worker preserves the caller's mode. A ColdFire boot job resumes free running.
                if let Some(job) = &mut self.patch_job {
                    job.flash_boot = flash_boot;
                } else if let Some(job) = &mut self.job {
                    job.flash_boot = flash_boot;
                    self.mode = Mode::Free;
                }
                self.emit("cpu.reset", json!({"restart": "cold boot started"}));
            }
            Ok(false) => {
                self.reset_overlay = None;
                self.reset_ram = None;
                self.mode = Mode::Paused;
                let reason = "the boot was installed without a worker";
                self.emit(
                    "cpu.reset",
                    json!({"restart": "unsupported", "reason": reason}),
                );
                let _ = reply.send(Err(RpcError::new(code::GUEST_FAULT, reason)));
            }
            Err(e) => {
                self.reset_overlay = None;
                self.reset_ram = None;
                self.emit(
                    "cpu.reset",
                    json!({"restart": "unsupported", "reason": e.message}),
                );
                self.mode = Mode::Paused;
                let _ = reply.send(Err(e));
            }
        }
    }

    fn install_flash_boot(&mut self, boot: Option<FlashBoot>) {
        if let (Some(boot), Some(loaded)) = (boot, &self.loaded)
            && boot.syx_sha256 == firmware::sha256_hex(&loaded.current)
        {
            self.flash_boot = Some(boot);
        }
    }

    /// Finish an old-runtime target, or continue a cold boot with the coupled path's reset bound.
    fn handle_reset(&mut self) {
        if !self.reset_pending {
            return;
        }
        if matches!(
            self.job.as_ref().map(|j| &j.kind),
            Some(JobKind::Boot { .. })
        ) {
            self.boot_resets += 1;
            self.reset_pending = false;
            if self.boot_resets > 8 {
                self.finish_job(Err(RpcError::new(
                    code::GUEST_FAULT,
                    "boot loop: the restart failed",
                )));
                self.mode = Mode::Paused;
                self.emit("cpu.reset", json!({"restart": "unsupported", "reason": "boot loop", "count": self.boot_resets}));
            } else {
                self.emit(
                    "cpu.reset",
                    json!({"during_boot": true, "count": self.boot_resets}),
                );
                self.soft_reset();
            }
        } else {
            // Targets belong to the old runtime. Do not keep stepping it after RCM.RCR.
            self.finish_job(Ok(json!({"runtime_replaced": true})));
        }
    }

    /// Whether a free-running runtime without DSP audio is ahead of the wall clock (`Config::pace_free`). The paced stretch starts at the
    /// first check and again after any pause, job or clock rebase; a stretch that fell more than `PACE_SLACK_S` behind (a slow host, a
    /// long command) starts again instead of catching up in a burst.
    fn must_wait_for_clock(&mut self) -> bool {
        let paced = self.pace_free
            && self.mode == Mode::Free
            && self.job.is_none()
            && self.runtime.as_ref().is_some_and(|r| !r.has_audio());
        let (elapsed, ips) = match self.runtime.as_ref() {
            Some(r) if paced => (r.elapsed_instructions(), r.cf_ips()),
            _ => {
                self.pace_anchor = None;
                return false;
            }
        };
        let now = Instant::now();
        let (start, base) = *self.pace_anchor.get_or_insert((now, elapsed));
        match pace_ahead(
            now.duration_since(start).as_secs_f64(),
            elapsed.checked_sub(base),
            ips,
        ) {
            Some(ahead) => ahead,
            // the clock went back (rebased) or the stretch lags: start a new one
            None => {
                self.pace_anchor = Some((now, elapsed));
                false
            }
        }
    }

    /// Tell `Handle::working` whether a job is running.
    fn publish_working(&self) {
        let working = self.job.is_some() || self.card_job.is_some() || self.patch_job.is_some();
        self.working.store(working, Ordering::Relaxed);
    }

    fn run(mut self) {
        while !self.quit {
            self.publish_working();
            self.poll_card();
            self.poll_patch();
            self.mirror_tick();
            if self.reset_pending && self.job.is_none() && self.patch_job.is_none() {
                self.reset_pending = false;
                self.soft_reset();
            }
            // While a card or a patched MAIN boots on its worker thread the
            // running guest waits.
            let carding = self.card_job.is_some() || self.patch_job.is_some();
            let busy = self.runtime.is_some()
                && (self.job.is_some() || (self.mode == Mode::Free && !carding));
            let command = if busy {
                if self.job.is_none()
                    && (self.runtime.as_ref().is_some_and(Runtime::audio_ahead)
                        || self.must_wait_for_clock())
                {
                    // Free running with the audio queue at its target, or (no audio) ahead of the wall clock: wait for
                    // a command instead of stepping.
                    match self.rx.recv_timeout(std::time::Duration::from_millis(1)) {
                        Ok(command) => Some(command),
                        Err(mpsc::RecvTimeoutError::Timeout) => continue,
                        Err(mpsc::RecvTimeoutError::Disconnected) => break,
                    }
                } else {
                    match self.rx.try_recv() {
                        Ok(command) => Some(command),
                        Err(mpsc::TryRecvError::Empty) => None,
                        Err(mpsc::TryRecvError::Disconnected) => break,
                    }
                }
            } else if carding {
                match self.rx.recv_timeout(Duration::from_millis(50)) {
                    Ok(command) => Some(command),
                    Err(mpsc::RecvTimeoutError::Timeout) => continue,
                    Err(mpsc::RecvTimeoutError::Disconnected) => break,
                }
            } else if self.mirror.as_ref().is_some_and(Mirror::pending) {
                // a card write waits for its quiet period: wake up to mirror the store
                match self.rx.recv_timeout(Duration::from_millis(100)) {
                    Ok(command) => Some(command),
                    Err(mpsc::RecvTimeoutError::Timeout) => continue,
                    Err(mpsc::RecvTimeoutError::Disconnected) => break,
                }
            } else {
                match self.rx.recv() {
                    Ok(command) => Some(command),
                    Err(_) => break,
                }
            };
            match command {
                Some(command) => self.command(command),
                None => self.advance(),
            }
        }
        // The handle went away without a `quit` (the desktop window closed): the card is still live.
        self.finish_card();
        if let Some(job) = self.job.take() {
            let _ = job
                .reply
                .send(Err(RpcError::io("controller stopped during a job")));
        }
        if let Some(job) = self.patch_job.take() {
            job.cancel.store(true, Ordering::Relaxed);
            let _ = job
                .reply
                .send(Err(RpcError::io("controller stopped during a cold boot")));
        }
    }

    // ----- shared helpers -------------------------------------------------

    /// Feed one chunk's status to the health watcher and emit its alerts.
    /// The DSP halt flag is read every 16th call (it needs the audio session).
    fn watch(&mut self, status: &elektron_native_boot::Status) {
        self.health_tick = self.health_tick.wrapping_add(1);
        let sample = self.health_tick % 16 == 1;
        let dsp_halted = if sample {
            self.runtime.as_ref().and_then(dsp_halted)
        } else {
            None
        };
        let sink_underruns = if sample {
            self.runtime.as_ref().and_then(sink_underruns)
        } else {
            None
        };
        let elapsed = self
            .runtime
            .as_ref()
            .map_or(0, Runtime::elapsed_instructions);
        let obs = health::Observation {
            elapsed,
            instr_per_ms: self.runtime.as_ref().map_or(0, |r| r.cf_ips() / 1000),
            hits: status.mainloop_hits,
            main_ui: status.main_ui_reached,
            cpu_running: status.cpu_state == "running",
            error: status.error.clone(),
            dsp_halted,
            sink_underruns,
        };
        if status.soft_reset && !self.reset_pending && self.patch_job.is_none() {
            self.reset_pending = true;
        }
        for alert in self.health.observe(self.epoch, &obs) {
            match alert {
                Alert::Fault(error) => self.emit(
                    "fault",
                    json!({"error": error, "pc": status.pc, "cpu_state": status.cpu_state}),
                ),
                Alert::Halt(reason) => self.emit("halt", json!({"reason": reason})),
                Alert::Stall { hits, stalled_ms } => self.emit(
                    "stall",
                    json!({"mainloop_hits": hits, "stalled_ms": stalled_ms, "pc": status.pc,
                           "cpu_state": status.cpu_state}),
                ),
                Alert::StallEnd { hits } => self.emit("stall.end", json!({"mainloop_hits": hits})),
                Alert::Underrun { new, total } => {
                    self.emit("underrun", json!({"new": new, "total": total}))
                }
            }
        }
        if status.guard_hits > 0 {
            let firsts = self
                .runtime
                .as_mut()
                .map(|r| r.take_guard_first_hits())
                .unwrap_or_default();
            for hit in firsts {
                self.emit(
                    "guard",
                    json!({"label": hit.label, "pc": hit.pc, "addr": hit.addr, "size": hit.size,
                           "hit_icount": hit.icount, "total": status.guard_hits}),
                );
            }
        }
    }

    fn emit(&self, kind: &str, data: Value) {
        let (icount, elapsed) = self
            .runtime
            .as_ref()
            .map_or((0, 0), |r| (r.icount(), r.elapsed_emulated()));
        let mut event = json!({
            "kind": kind, "session": self.session, "epoch": self.epoch,
            "icount": icount, "elapsed": elapsed,
        });
        if let Value::Object(map) = data {
            for (key, value) in map {
                event[key] = value;
            }
        }
        self.events.emit(event);
    }

    fn envelope(&self, mut result: Value) -> Value {
        let (icount, elapsed) = self
            .runtime
            .as_ref()
            .map_or((0, 0), |r| (r.icount(), r.elapsed_emulated()));
        if !result.is_object() {
            result = json!({ "value": result });
        }
        result["session"] = self.session.into();
        result["epoch"] = self.epoch.into();
        result["icount"] = icount.into();
        result["elapsed"] = elapsed.into();
        result["mode"] = self.mode.name().into();
        result
    }

    /// Give the webview a frame a control chunk consumed.
    fn with_held(&mut self, mut snapshot: Snapshot) -> Snapshot {
        if snapshot.frame.is_none() {
            snapshot.frame = self.held_frame.take();
        } else {
            self.held_frame = None;
        }
        if snapshot.leds.is_none() {
            if let Some((leds, rgb)) = self.held_leds.take() {
                snapshot.leds = Some(leds);
                snapshot.rgb = rgb;
            }
        } else {
            self.held_leds = None;
        }
        snapshot
    }

    fn card_error(&self) -> Option<String> {
        self.read_error
            .as_ref()
            .and_then(|error| error.lock().ok().and_then(|mut slot| slot.take()))
    }

    fn install(&mut self, mut runtime: Runtime, error: Option<ReadError>) {
        runtime.set_deliver_exceptions(self.deliver_exceptions);
        if let Some(spec) = &self.pc_probe {
            runtime.set_pc_probe(spec);
        }
        // DSP off on a device with a second CPU that runs a program: the mailbox responder answers instead (no peer audio, fast UI).
        if !self.dsp && runtime.has_peer_cpu() {
            runtime.use_peer_responder();
        }
        self.sharc_profile_base = (0, 0, 0);
        #[cfg(feature = "cf-profile")]
        if self.cf_profile_wanted {
            runtime.set_cf_profile(true);
            self.cf_profile_restarts += 1;
        }
        #[cfg(feature = "cf-profile")]
        if self.cf_profile_peer_wanted && runtime.set_peer_profile(true) {
            self.cf_profile_peer_restarts += 1;
        }
        // A runtime without a DSP session answers false: it does not count and does not fail the install.
        #[cfg(feature = "sharc-profile")]
        if self.sharc_profile_wanted && runtime.set_sharc_profile(true) {
            self.sharc_profile_restarts += 1;
        }
        if let Some(source) = &self.pcm_source {
            runtime.observe_pcm_windows(source);
        }
        self.runtime = Some(runtime);
        self.flash_boot = None;
        self.overlay_set_aside = false;
        self.read_error = error;
        if std::mem::take(&mut self.want_auto_no) {
            self.auto_no = true;
        }
        self.schedule.clear();
        self.held_frame = None;
        self.held_leds = None;
        self.epoch += 1;
        self.load_meter.reset();
        self.mirror_select();
        self.mirror_reset();
    }

    // ----- webview commands (the pre-existing protocol) --------------------

    fn command(&mut self, command: Command) {
        let command = match command {
            Command::Diagnostics {
                session: token,
                reply,
            } => {
                let result = if token != self.session {
                    Err("stale emulator session".into())
                } else {
                    self.runtime
                        .as_mut()
                        .map(Runtime::diagnostics)
                        .ok_or_else(|| "No firmware selected".into())
                };
                let _ = reply.send(result);
                return;
            }
            Command::AudioStatus {
                session: token,
                reply,
            } => {
                let result = if token != self.session {
                    Err("stale emulator session".into())
                } else {
                    let meter = &mut self.load_meter;
                    self.runtime
                        .as_mut()
                        .map(|runtime| {
                            let mut report = runtime.audio_status().unwrap_or(Value::Null);
                            // The panel's one-second poll also carries the CPU meters.
                            if report.is_object() {
                                report["load"] = poll_load(meter, &runtime.status(), &report);
                            }
                            report
                        })
                        .ok_or_else(|| "No firmware selected".into())
                };
                let _ = reply.send(result);
                return;
            }
            Command::Rpc {
                method,
                params,
                reply,
            } => {
                self.rpc(&method, &params, reply);
                return;
            }
            command => command,
        };
        if !matches!(&command, Command::Load { .. } | Command::Startup { .. }) {
            self.startup_snapshot = None;
        }
        let (request_session, reply) = match &command {
            Command::Diagnostics { .. } | Command::AudioStatus { .. } | Command::Rpc { .. } => {
                unreachable!("handled above")
            }
            Command::Startup { reply } => (self.session, reply.clone()),
            Command::Load { session, reply, .. }
            | Command::Restart { session, reply, .. }
            | Command::Step { session, reply, .. }
            | Command::Button { session, reply, .. }
            | Command::Turn { session, reply, .. }
            | Command::Tap { session, reply, .. }
            | Command::Stop { session, reply } => (*session, reply.clone()),
        };
        if request_session != self.session
            && !matches!(command, Command::Load { .. } | Command::Stop { .. })
        {
            let _ = reply.send(Err("stale emulator session".into()));
            return;
        }
        let result = match command {
            Command::Diagnostics { .. } | Command::AudioStatus { .. } | Command::Rpc { .. } => {
                unreachable!("handled above")
            }
            Command::Startup { .. } => self
                .startup_snapshot
                .take()
                .map(Ok)
                .unwrap_or_else(|| self.ui_snapshot("No startup firmware selected")),
            Command::Load {
                session: next,
                bytes,
                card: image,
                ..
            } => self.ui_load(next, bytes, image),
            Command::Restart { next_session, .. } => self.ui_restart(next_session),
            Command::Step { budget, .. } => self.ui_step(budget),
            Command::Button { code, down, .. } => {
                self.ui_input(|runtime| runtime.button(code, down))
            }
            Command::Turn {
                encoder, detents, ..
            } => self.ui_input(|runtime| runtime.turn(encoder, detents)),
            Command::Tap { code, hold, .. } => self.ui_tap(code, hold),
            Command::Stop { .. } => {
                if request_session < self.session {
                    Err("stale emulator session".into())
                } else {
                    self.session = request_session;
                    let result = self.ui_snapshot("No firmware selected");
                    if result.is_ok() {
                        self.cancel_card();
                        self.runtime = None;
                        self.loaded = None;
                        self.job = None;
                    }
                    result
                }
            }
        };
        let _ = reply.send(result);
    }

    fn ui_snapshot(&mut self, missing: &str) -> Result<Snapshot, String> {
        let snapshot = self
            .runtime
            .as_mut()
            .ok_or_else(|| missing.to_string())
            .map(Runtime::snapshot)?;
        Ok(self.with_held(snapshot))
    }

    fn ui_load(
        &mut self,
        next: u64,
        bytes: Vec<u8>,
        image: Option<PathBuf>,
    ) -> Result<Snapshot, String> {
        self.startup_snapshot = None;
        if next <= self.session {
            return Err("stale emulator session".into());
        }
        // what the running firmware wrote goes to its own device's folder before the next firmware takes over
        self.mirror_flush();
        self.next_auto = None;
        self.cancel_card();
        self.audio = self.audio_for_base(&cards::sha256_hex(&bytes));
        self.card_last = json!({"state": "idle"});
        self.runtime = None;
        self.read_error = None;
        self.session = next;
        self.loaded = None;
        self.job = None;
        if bytes.len() > MAX_SYX {
            return Err("firmware image exceeds 32 MiB cache limit".into());
        }
        let mounted = if image.is_none() {
            self.remembered_card(&bytes)
        } else {
            None
        };
        let (runtime, error, image) = match mounted {
            Some((last, paths)) => {
                let mut audio = self.audio.clone();
                if let (Some(audio), true) = (audio.as_mut(), paths.ready_cached()) {
                    audio.snapshot = paths.snapshot();
                    audio.state = paths.dsp_state();
                }
                let synced = self.card_synced(Some(&paths.image));
                match runtime_from(
                    &bytes,
                    Some(paths.image.clone()),
                    audio.as_ref(),
                    self.host_playback,
                    synced,
                ) {
                    Ok((runtime, error)) => {
                        self.audio = audio;
                        self.card_last = json!({
                            "state": "ready", "phase": "ready", "message": "Card mounted",
                            "fraction": 1.0, "key": paths.key, "name": last.name,
                            "samples": last.samples, "auto": true,
                            "card": paths.image.display().to_string(),
                        });
                        (runtime, error, Some(paths.image))
                    }
                    // A cache that no longer boots: start without a card.
                    Err(_) => {
                        let (runtime, error) = runtime_from(
                            &bytes,
                            None,
                            self.audio.as_ref(),
                            self.host_playback,
                            false,
                        )?;
                        (runtime, error, None)
                    }
                }
            }
            None => {
                let (runtime, error) = runtime_from(
                    &bytes,
                    image.clone(),
                    self.audio.as_ref(),
                    self.host_playback,
                    self.card_synced(image.as_deref()),
                )?;
                (runtime, error, image)
            }
        };
        self.adopt_card_folder(image.as_ref());
        self.loaded = Some(Loaded::stock(bytes, image));
        self.install(runtime, error);
        let snapshot = self.runtime.as_mut().expect("new runtime").snapshot();
        self.startup_snapshot = Some(snapshot.clone());
        self.emit("session.changed", json!({"reason": "load"}));
        Ok(snapshot)
    }

    /// Whether the card `image` comes from a synced card folder: the loaded one, the startup `--card-folder` the first card load will
    /// adopt, or a device folder card (`adopt_card_folder`).
    /// The directory of the booted-state snapshots (see `Config::run_dir`).
    fn snapshot_root(&self) -> PathBuf {
        self.snapshot_dir.clone().unwrap_or_else(|| {
            std::env::var_os("DIGI_SNAPSHOT_DIR")
                .map_or_else(|| self.run_dir.join("patched"), PathBuf::from)
        })
    }

    fn card_synced(&self, image: Option<&Path>) -> bool {
        let Some(image) = image else {
            return false;
        };
        if let Some(used) = cards::private_card(image) {
            return used;
        }
        self.card_folder
            .as_ref()
            .is_some_and(|f| f.sync && f.image == image)
            || self.startup_card_folder.as_ref().is_some_and(|s| s.sync)
            || (self.folder_sync && self.next_auto.as_ref().is_some_and(|(i, _)| i == image))
    }

    /// The first load that mounts a card image takes the startup `--card-folder`: that card's +Drive folder.
    fn adopt_card_folder(&mut self, card: Option<&PathBuf>) {
        // A card `default_card` built from the device's folder: that folder is its +Drive folder.
        self.auto_card = None;
        if card.is_some_and(|image| cards::private_card(image).is_some()) {
            self.card_folder = None;
            return;
        }
        if let Some((image, dir)) = self.next_auto.take()
            && card == Some(&image)
        {
            self.card_folder = Some(CardFolder {
                image: image.clone(),
                dir: dir.clone(),
                sync: self.folder_sync,
                out: None,
            });
            self.auto_card = Some((image, dir));
            return;
        }
        let (Some(card), Some(source)) = (card, self.startup_card_folder.take()) else {
            return;
        };
        eprintln!(
            "card: {} is the +Drive folder of this card; {}",
            display_path(&source.dir),
            if source.sync {
                "the firmware's changes are exported to it on exit"
            } else {
                "exit does not export (card.export does)"
            }
        );
        self.card_folder = Some(CardFolder {
            image: card.clone(),
            dir: source.dir,
            sync: source.sync,
            out: source.out,
        });
    }

    /// The card `last.json` names, when it is this DT2 firmware's and its
    /// cache is whole (with audio the ready state must be cached too: a cold
    /// boot is never started here).
    fn remembered_card(&self, syx: &[u8]) -> Option<(cards::LastCard, CardPaths)> {
        if !self.remember_card || plusdrive_format::Dt2Seed::from_syx(syx).is_err() {
            return None;
        }
        let last = cards::read_last(&self.run_dir)?;
        if last.firmware_sha256 != cards::sha256_hex(syx) {
            return None;
        }
        let paths = CardPaths::new(&self.run_dir, &last.key);
        let whole = paths.image.is_file()
            && (self.audio.as_ref().is_none_or(|a| a.zero) || paths.ready_cached());
        whole.then_some((last, paths))
    }

    /// The card of an image loaded without a `card` parameter, first match:
    /// 1. the running card of the same device when the user chose it (samples picked in the app): it stays;
    /// 2. a card built from the device's folder (`plus_drive/<device>/` or the user's choice) when the folder holds something the
    ///    device's card takes: built again from the folder as it is now (cached by content), so a new folder applies at a load;
    /// 3. a DT2 image: the running DT2's card, else the card remembered for this stock firmware. An image of another device never
    ///    gets the DT2's card (opening a DN2 file in a DT2 session must not mount it).
    /// `stock` is the unpatched image when `bytes` is a patched one: the card belongs to the stock firmware.
    fn default_card(&mut self, bytes: &[u8], stock: Option<&[u8]>) -> Option<PathBuf> {
        self.next_auto = None;
        let device = runtime_patch::device_short(bytes)?;
        let running = self
            .loaded
            .as_ref()
            .filter(|l| runtime_patch::device_short(&l.current) == Some(device))
            .and_then(|l| l.card.clone());
        let own = self.auto_card.as_ref().map(|(image, _)| image);
        if let Some(card) = running.as_ref().filter(|card| Some(*card) != own) {
            return Some(card.clone());
        }
        if let Some(card) =
            self.card_from_device_folder(device, stock.unwrap_or(bytes), stock.is_some())
        {
            return Some(card);
        }
        if device != "dt2" {
            return None;
        }
        running.or_else(|| {
            self.remembered_card(stock.unwrap_or(bytes))
                .map(|(_, paths)| paths.image)
        })
    }

    /// Build (or reuse) the card of `device`'s folder. A folder with nothing for the card, or a build that fails, gives no card (the
    /// load goes on without it); the failure is printed.
    fn card_from_device_folder(
        &mut self,
        device: &str,
        syx: &[u8],
        stock: bool,
    ) -> Option<PathBuf> {
        if !self.device_cards {
            return None;
        }
        let dir = self.folders.folder(device).filter(|d| d.is_dir())?;
        let files = cards::device_files(device, &dir)
            .ok()
            .filter(|f| !f.is_empty())?;
        // The card belongs to the stock firmware: a patched image that was not patched here names its base in its patch record.
        let found;
        let syx = if stock {
            syx
        } else {
            let mut image = Loaded::stock(syx.to_vec(), None);
            let _ = image.find_base();
            found = image.base.unwrap_or_default();
            &found
        };
        match cards::ensure_card(device, &self.run_dir, syx, &dir, &files, |_, _| {}) {
            Ok((paths, cached, _)) => {
                eprintln!(
                    "card: {} {} from {} ({} files)",
                    if cached { "reusing" } else { "built" },
                    display_path(&paths.image),
                    display_path(&dir),
                    files.len()
                );
                self.next_auto = Some((paths.image.clone(), dir));
                Some(paths.image)
            }
            Err(error) => {
                eprintln!("card: no card from {}: {error}", display_path(&dir));
                None
            }
        }
    }

    fn ui_restart(&mut self, next_session: u64) -> Result<Snapshot, String> {
        let Some(loaded) = self.loaded.as_ref() else {
            return Err("No firmware selected".into());
        };
        if next_session <= self.session {
            return Err("stale emulator session".into());
        }
        // The webview restarts from the base firmware (as it always has);
        // an injected DSP change is re-applied by `firmware.load`, not here.
        let (bytes, image) = (
            loaded
                .base
                .clone()
                .unwrap_or_else(|| loaded.current.clone()),
            loaded.card.clone(),
        );
        let image_changed = loaded.current != bytes;
        let synced = self.card_synced(image.as_deref());
        let (runtime, error) = runtime_from(
            &bytes,
            image,
            self.audio.as_ref(),
            self.host_playback,
            synced,
        )?;
        self.session = next_session;
        self.loaded = self.loaded.take().map(|mut l| {
            if image_changed {
                l.runtime_info = patch_runtime_info(&bytes);
            }
            l.current = bytes;
            l.current_analysis = None;
            l
        });
        self.install(runtime, error);
        self.emit("session.changed", json!({"reason": "restart"}));
        Ok(self.runtime.as_mut().expect("restarted runtime").snapshot())
    }

    fn ui_input(
        &mut self,
        action: impl FnOnce(&mut Runtime) -> Result<(), String>,
    ) -> Result<Snapshot, String> {
        let runtime = self
            .runtime
            .as_mut()
            .ok_or_else(|| "No firmware selected".to_string())?;
        action(runtime)?;
        let snapshot = runtime.snapshot();
        Ok(self.with_held(snapshot))
    }

    fn ui_tap(&mut self, code: u8, hold: u32) -> Result<Snapshot, String> {
        let runtime = self
            .runtime
            .as_mut()
            .ok_or_else(|| "No firmware selected".to_string())?;
        runtime.button(code, true)?;
        let held = (hold.clamp(1, 100_000_000)) as u64;
        let initial = runtime.snapshot();
        let start = initial.status.icount;
        let mut status = initial.status;
        let mut frame = initial.frame;
        let mut leds = initial.leds;
        let mut rgb = initial.rgb;
        let result = loop {
            let remaining = held.saturating_sub(status.icount.saturating_sub(start));
            if remaining == 0 {
                break Ok(Snapshot {
                    status,
                    frame,
                    leds,
                    rgb,
                    polled: false,
                });
            }
            let snapshot = runtime.step_chunk(remaining.min(u64::from(STEP_CHUNK)) as u32);
            if let Some(error) = snapshot.status.error.clone() {
                break Err(error);
            }
            status = snapshot.status;
            if snapshot.frame.is_some() {
                frame = snapshot.frame;
            }
            if snapshot.leds.is_some() {
                leds = snapshot.leds;
                rgb = snapshot.rgb;
            }
        };
        let released = runtime.button(code, false);
        match (result, released) {
            (Ok(snapshot), Ok(())) => Ok(self.with_held(snapshot)),
            (Err(error), _) | (_, Err(error)) => Err(error),
        }
    }

    fn ui_step(&mut self, budget: u32) -> Result<Snapshot, String> {
        if self.runtime.is_none() {
            return Err("No firmware selected".into());
        }
        // Something else advances the guest: report, do not step.
        if self.mode == Mode::Free && self.job.is_none() {
            // Do not wait for the DSP frames in flight while free running.
            let snapshot = self.runtime.as_mut().expect("runtime").peek();
            let mut snapshot = self.with_held(snapshot);
            snapshot.polled = true;
            return Ok(snapshot);
        }
        if self.mode != Mode::Ui || self.job.is_some() {
            return self
                .ui_snapshot("No firmware selected")
                .map(|mut snapshot| {
                    snapshot.polled = true;
                    snapshot
                });
        }
        let mut budget = budget;
        if self.scenario_run.is_some() {
            budget = self.scenario_tick(budget)?;
        }
        let runtime = self.runtime.as_mut().expect("runtime");
        let snapshot = runtime.step_chunk(budget.min(STEP_CHUNK));
        self.watch(&snapshot.status);
        if let Some(error) = self.card_error() {
            Err(format!("card image read: {error}"))
        } else {
            Ok(self.with_held(snapshot))
        }
    }

    /// The desktop `--scenario` mode: fire due events, finish the run with a
    /// `scenario.done` event, and clip the chunk so exact events land exactly.
    fn scenario_tick(&mut self, mut budget: u32) -> Result<u32, String> {
        use scenario::When;
        let (Some(runtime), Some(run)) = (self.runtime.as_mut(), self.scenario_run.as_mut()) else {
            return Ok(budget);
        };
        if run.started.is_none() {
            // the file's instruction counts are authored at the base rate: scale them to this runtime's
            run.scenario = run.scenario.clone().at_rate(runtime.cf_ips());
        }
        let started = *run.started.get_or_insert_with(Instant::now);
        let elapsed = runtime.elapsed_instructions();
        while let Some(event) = run.scenario.events.get(run.next).copied() {
            let due = match event.when {
                When::Instr(n) => elapsed >= n,
                When::Frames(n) => frames(runtime) >= n,
            };
            if !due {
                break;
            }
            scenario::fire(runtime, event.action)?;
            run.next += 1;
        }
        let done = run.scenario.instructions.is_some_and(|n| elapsed >= n)
            || run
                .scenario
                .seconds
                .is_some_and(|s| frames(runtime) as f64 >= s * scenario::FRAMES_PER_SECOND);
        if done {
            let report = json!({
                "scenario": run.scenario.name,
                "wall_seconds": started.elapsed().as_secs_f64(),
                "elapsed_instructions": elapsed,
                "audio": runtime.audio_status().unwrap_or(Value::Null),
                "diagnostics": runtime.diagnostics(),
            });
            self.scenario_run = None;
            self.emit("scenario.done", json!({"report": report}));
            return Ok(0);
        }
        if run.scenario.exact_events
            && let Some(event) = run.scenario.events.get(run.next)
            && let When::Instr(n) = event.when
            && n > elapsed
        {
            budget = budget.min(u32::try_from(n - elapsed).unwrap_or(u32::MAX));
        }
        Ok(budget)
    }

    // ----- jobs and free running ------------------------------------------

    fn fire_due(&mut self) -> Result<(), RpcError> {
        if self.auto_no && self.runtime.as_mut().is_some_and(|r| r.status().ready) {
            self.auto_no = false;
            let elapsed = self.runtime.as_ref().map_or(0, Runtime::elapsed_emulated);
            self.place_input(
                None,
                Action::Button {
                    code: 12,
                    down: true,
                },
            )?;
            self.place_input(
                Some(elapsed + NO_HOLD),
                Action::Button {
                    code: 12,
                    down: false,
                },
            )?;
        }
        let Some(runtime) = self.runtime.as_mut() else {
            return Ok(());
        };
        let elapsed = runtime.elapsed_emulated();
        while self.schedule.first().is_some_and(|s| s.at <= elapsed) {
            let due = self.schedule.remove(0);
            scenario::fire(runtime, due.action).map_err(RpcError::bad_params)?;
        }
        Ok(())
    }

    /// One chunk of the active job, or of free running.
    fn advance(&mut self) {
        if let Err(error) = self.fire_due() {
            self.finish_job(Err(error));
            return;
        }
        if let Some(done) = self.job_progress() {
            self.finish_job(done);
            return;
        }
        let Some(runtime) = self.runtime.as_mut() else {
            return;
        };
        let icount = runtime.icount();
        let mut budget = u64::from(STEP_CHUNK);
        if let Some(job) = &self.job {
            budget = budget.min(match &job.kind {
                JobKind::Steps { end } => end.saturating_sub(icount),
                JobKind::Until(Until::Elapsed(n)) => runtime.instructions_until(*n),
                JobKind::Until(Until::Icount(n)) => n.saturating_sub(icount),
                JobKind::Until(Until::Frames(_)) => budget,
                JobKind::Boot { limit, .. } => limit.saturating_sub(icount),
            });
        }
        if let Some(next) = self.schedule.first() {
            budget = budget.min(runtime.instructions_until(next.at));
        }
        let snapshot = runtime.step_chunk(budget.max(1) as u32);
        self.watch(&snapshot.status);
        if snapshot.frame.is_some() {
            self.held_frame = snapshot.frame.clone();
        }
        if let Some(leds) = &snapshot.leds {
            self.held_leds = Some((leds.clone(), snapshot.rgb.clone()));
        }
        if let Some(error) = snapshot.status.error.clone() {
            self.finish_job(Err(RpcError::new(code::GUEST_FAULT, error)));
            self.mode = Mode::Paused;
            self.reset_pending = false;
            return;
        }
        if let Some(error) = self.card_error() {
            self.finish_job(Err(RpcError::io(format!("card image read: {error}"))));
            self.mode = Mode::Paused;
            self.reset_pending = false;
            return;
        }
        self.handle_reset();
    }

    /// Whether the active job is finished before another chunk.
    fn job_progress(&mut self) -> Option<RpcResult> {
        let job = self.job.as_ref()?;
        let runtime = self.runtime.as_mut()?;
        let icount = runtime.icount();
        if let Some(limit) = job.wall_limit
            && job.started.elapsed().as_secs_f64() > limit
        {
            return Some(Err(RpcError::new(code::TIMEOUT, "wall-clock timeout")));
        }
        match &job.kind {
            JobKind::Steps { end } => (icount >= *end).then(|| Ok(json!({}))),
            JobKind::Until(Until::Elapsed(n)) => {
                (runtime.elapsed_emulated() >= *n).then(|| Ok(json!({})))
            }
            JobKind::Until(Until::Icount(n)) => (icount >= *n).then(|| Ok(json!({}))),
            JobKind::Until(Until::Frames(n)) => (frames(runtime) >= *n).then(|| Ok(json!({}))),
            JobKind::Boot { cache, limit } => {
                if runtime.status().ready {
                    self.boot_resets = 0;
                    // The boot cache is an optimisation. A snapshot does not carry a running second CPU (`save_state`), so a device with
                    // one boots cold every time; an explicit `state.save` still reports it.
                    let saved = match cache {
                        Some(path) if runtime.peer_cpu().is_none() => save_cache(runtime, path),
                        _ => Ok(None),
                    };
                    runtime.rebase_clock();
                    Some(saved.map(|cache| json!({"booted": true, "cache_saved": cache})))
                } else if icount >= *limit {
                    Some(Err(RpcError::new(
                        code::TIMEOUT,
                        format!("not ready after {limit} instructions"),
                    )))
                } else {
                    None
                }
            }
        }
    }

    fn finish_job(&mut self, result: RpcResult) {
        let Some(job) = self.job.take() else {
            return;
        };
        let seconds = job.started.elapsed().as_secs_f64();
        let label = job.label;
        let result = result.map(|mut value| {
            if let (Value::Object(into), Value::Object(from)) = (&mut value, &job.partial) {
                for (key, v) in from {
                    into.entry(key.clone()).or_insert_with(|| v.clone());
                }
            }
            if value.get("seconds").is_none() || label == "firmware.load" {
                value["seconds"] = seconds.into();
            }
            self.envelope(value)
        });
        let result = result.map_err(|mut error| {
            let status = self.envelope(json!({}));
            error.data = Some(error.data.take().unwrap_or(status));
            error
        });
        if result.is_ok() {
            self.install_flash_boot(job.flash_boot);
        }
        if label == "firmware.load" {
            let ok = result.is_ok();
            self.emit("firmware.loaded", json!({"ok": ok, "seconds": seconds}));
        }
        let _ = job.reply.send(result);
    }

    // ----- the control protocol --------------------------------------------

    fn rpc(&mut self, method: &str, params: &Value, reply: RpcReply) {
        let p = Params(params);
        // `session`: the webview's session token (`emu_call`). `firmware.load` and `restart` start a new session with it (it must
        // be newer than the current one, and is taken when the call succeeds); every other method must carry the current one.
        let token = match p.opt_u64("session") {
            Ok(token) => token,
            Err(error) => {
                let _ = reply.send(Err(error));
                return;
            }
        };
        let starts_session = matches!(method, "firmware.load" | "restart");
        if let Some(token) = token
            && if starts_session {
                token <= self.session
            } else {
                token != self.session
            }
        {
            let _ = reply.send(Err(RpcError::new(
                code::STALE_SESSION,
                "stale emulator session",
            )));
            return;
        }
        let outcome: Result<Option<Value>, RpcError> = match method {
            "status" => self.rpc_status().map(Some),
            "profile.capabilities" => Ok(Some(json!({
                "main_pc": cfg!(feature = "cf-profile"),
                "dsp_pc": cfg!(feature = "sharc-profile"),
                "dsp_active": self.runtime.as_ref().is_some_and(|r| r.companion_kind().as_str() == "sharc"),
            }))),
            "run.mode" => self.rpc_run_mode(&p).map(Some),
            "step" => self.rpc_step(&p, &reply),
            "run_until" => self.rpc_run_until(&p, &reply),
            "firmware.load" => self.rpc_firmware_load(&p, &reply),
            "restart" => self.rpc_restart(&p, &reply),
            "input.button" | "input.turn" => self.rpc_input(method, &p).map(Some),
            "input.tap" => self.rpc_tap(&p).map(Some),
            "input.schedule" => self.rpc_schedule(&p).map(Some),
            "inputs.recorded" => self.rpc_recorded().map(Some),
            "framebuffer.get" => self.rpc_framebuffer(&p).map(Some),
            "leds.get" => self.rpc_leds().map(Some),
            "mem.cf.peek" => self.rpc_mem_peek(&p).map(Some),
            "mem.cf.poke" => self.rpc_mem_poke(&p).map(Some),
            "mem.peer.peek" => self.rpc_mem_peer_peek(&p).map(Some),
            "flash.status" => self.rpc_flash_status().map(Some),
            "flash.read" => self.rpc_flash_read(&p).map(Some),
            "mem.cf.write" => self.rpc_mem_write(&p).map(Some),
            "dev.reload" => self.rpc_dev_reload(&p, &reply),
            "runtime.maps" => self.rpc_runtime_maps(&p).map(Some),
            "guard.set" => self.rpc_guard_set(&p).map(Some),
            "guard.report" => self
                .with_runtime(|r| Ok(serde_json::to_value(r.guard_report()).unwrap_or(Value::Null)))
                .map(Some),
            "pc.probe.set" => self.rpc_pc_probe_set(&p).map(Some),
            "pc.probe.report" => self.with_runtime(|r| Ok(r.pc_probe_report())).map(Some),
            "pc.probe.clear" => self
                .with_runtime(|r| {
                    r.clear_pc_probe();
                    Ok(json!({"cleared": true}))
                })
                .map(Some),
            "guard.clear" => self
                .with_runtime(|r| {
                    r.clear_guard_hits();
                    Ok(json!({"cleared": true}))
                })
                .map(Some),
            "card.overlay" => self.rpc_card_overlay(&p).map(Some),
            "midi.in" | "midi.usb.in" => self.rpc_midi_in(method, &p).map(Some),
            "midi.out" | "midi.usb.out" => self.rpc_midi_out(method, &p).map(Some),
            "usb.bulk.in" => self.rpc_bulk_in(&p).map(Some),
            "usb.bulk.out" => self.rpc_bulk_out(&p).map(Some),
            "usb.ctrl" => self.rpc_usb_ctrl(&p).map(Some),
            "usb.phy" => self.rpc_usb_phy(&p).map(Some),
            "card.export" => self.rpc_card_export(&p).map(Some),
            "watchdog.config" => self.rpc_watchdog(&p).map(Some),
            "cpu.exceptions" => self.rpc_cpu_exceptions(&p).map(Some),
            "diagnostics" => self.with_runtime(|r| Ok(r.diagnostics())).map(Some),
            "audio.report" => self
                .with_runtime(|r| Ok(r.audio_status().unwrap_or(Value::Null)))
                .map(|audio| Some(json!({ "audio": audio }))),
            "state.digest" => self.rpc_state_digest(&p).map(Some),
            "state.save" => self.rpc_state_save(&p).map(Some),
            "state.load" => self.rpc_state_load(&p).map(Some),
            "pcm.tap" => self.rpc_pcm_tap(&p).map(Some),
            "cf.profile" => self.rpc_cf_profile(&p).map(Some),
            "sharc.profile" => self.rpc_sharc_profile(&p).map(Some),
            "dsp.peek" => self.rpc_dsp_peek(&p).map(Some),
            "dsp.peek_word" => self.rpc_dsp_peek_word(&p).map(Some),
            "dsp.patch" => self.rpc_dsp_patch(&p).map(Some),
            "dsp.ddr_monitor" => self.rpc_dsp_ddr_monitor(&p).map(Some),
            "card.load" => self.rpc_card_load(&p, &reply),
            "card.status" => Ok(Some(self.card_status())),
            "card.folder" => self.rpc_card_folder().map(Some),
            "card.folder_set" => self.rpc_card_folder_set(&p).map(Some),
            "card.sync" => self.rpc_card_sync().map(Some),
            "card.reset_overlay" => self.rpc_card_reset_overlay().map(Some),
            "job.cancel" => Ok(Some(json!({"cancelled": self.cancel_job()}))),
            "quit" => {
                self.quit = true;
                self.finish_card();
                self.runtime = None;
                Ok(Some(json!({"quitting": true})))
            }
            other => Err(RpcError::new(
                code::METHOD_NOT_FOUND,
                format!("unknown method {other}"),
            )),
        };
        if let (Some(token), true, true) = (token, starts_session, outcome.is_ok()) {
            self.session = token;
        }
        match outcome {
            Ok(Some(value)) => {
                let _ = reply.send(Ok(self.envelope(value)));
            }
            Ok(None) => {} // a job now holds the reply
            Err(error) => {
                let _ = reply.send(Err(error));
            }
        }
        if self.quit
            && let Some(hook) = self.on_quit.take()
        {
            hook();
        }
    }

    fn with_runtime<T>(
        &mut self,
        action: impl FnOnce(&mut Runtime) -> Result<T, RpcError>,
    ) -> Result<T, RpcError> {
        match self.runtime.as_mut() {
            Some(runtime) => action(runtime),
            None => no_firmware(),
        }
    }

    /// `state.save {path}`: the ColdFire state (registers, RAM, peripherals, the card's write overlay)
    /// as a snapshot file, written whole (`.part`, then renamed). The scenario clock restarts here
    /// (`rebase_clock`), as after a cold boot that reached ready, so a run that goes on after the save
    /// and one that restores it count `elapsed` the same way.
    fn rpc_state_save(&mut self, p: &Params) -> RpcResult {
        let path = PathBuf::from(p.str("path")?);
        if self.job.is_some() {
            return Err(RpcError::new(
                code::BUSY,
                "a job is running; wait for it before saving",
            ));
        }
        let runtime = self.runtime.as_mut().ok_or_else(RpcError::no_firmware)?;
        save_cache(runtime, &path)?;
        runtime.rebase_clock();
        let bytes = std::fs::metadata(&path).map_or(0, |m| m.len());
        Ok(json!({"path": path.display().to_string(), "bytes": bytes}))
    }

    /// `state.load {path}`: restore a `state.save` snapshot into the runtime a `firmware.load` just
    /// installed (not stepped yet; the same MAIN and the same card, which the snapshot checks by
    /// digest and capacity). A fresh state after a reset is `firmware.load` then `state.load`, about
    /// 0.3 s instead of a cold boot.
    fn rpc_state_load(&mut self, p: &Params) -> RpcResult {
        let path = PathBuf::from(p.str("path")?);
        if self.job.is_some() {
            return Err(RpcError::new(
                code::BUSY,
                "a job is running; wait for it before loading",
            ));
        }
        let runtime = self.runtime.as_mut().ok_or_else(RpcError::no_firmware)?;
        if runtime.icount() != 0 {
            return Err(RpcError::new(
                code::BAD_PARAMS,
                "state.load needs a runtime that has not run: firmware.load first",
            ));
        }
        let data =
            std::fs::read(&path).map_err(|e| RpcError::io(format!("{}: {e}", path.display())))?;
        runtime.restore_state(&data).map_err(|e| {
            RpcError::new(code::FIRMWARE_REJECTED, format!("{}: {e}", path.display()))
        })?;
        runtime.resume_watch();
        self.flash_boot = None;
        self.held_frame = None;
        self.held_leds = None;
        self.epoch += 1;
        Ok(
            json!({"path": path.display().to_string(), "bytes": data.len(), "icount": runtime.icount()}),
        )
    }

    fn start_job(
        &mut self,
        kind: JobKind,
        reply: &RpcReply,
        wall_limit: Option<f64>,
        partial: Value,
        label: &'static str,
    ) -> Result<(), RpcError> {
        if self.job.is_some() {
            return Err(RpcError::new(code::BUSY, "another job is running"));
        }
        self.job = Some(Job {
            kind,
            flash_boot: None,
            reply: reply.clone(),
            started: Instant::now(),
            wall_limit,
            partial,
            label,
        });
        Ok(())
    }

    fn rpc_status(&mut self) -> RpcResult {
        let loaded = self.loaded.as_ref().map(|l| {
            json!({
                "base_sha256": l.base_sha,
                "syx_sha256": firmware::sha256_hex(&l.current),
                "card": l.card,
                "injected": l.base.as_ref() != Some(&l.current),
                "runtime": l.runtime_info,
            })
        });
        // One job: a cold boot, else a card load, else a stepping job.
        let job = if let Some(j) = &self.patch_job {
            // The count restarts at 0 when a soft reset reboots the job, so a client counts any change as progress.
            let (phase, progress) = match j.phase.load(Ordering::Relaxed) {
                // The phase is only reported with a DSP start; a load without the DSP just boots.
                PHASE_DSP if self.dsp => ("starting the DSP", Value::Null),
                PHASE_DSP => ("booting", Value::Null),
                PHASE_COLDFIRE => (
                    "booting",
                    json!(f64::from_bits(j.fraction.load(Ordering::Relaxed))),
                ),
                _ => ("booting", Value::Null),
            };
            Some(json!({
                "kind": "boot", "phase": phase,
                "icount": j.progress.load(Ordering::Relaxed),
                "progress": progress,
                "wall_seconds": j.started.elapsed().as_secs_f64(),
            }))
        } else if let Some(j) = &self.card_job {
            let status = j.status.lock().map(|s| s.clone()).unwrap_or(Value::Null);
            Some(json!({
                "kind": "card", "phase": status["phase"], "progress": status["fraction"],
                "wall_seconds": j.started.elapsed().as_secs_f64(),
            }))
        } else {
            self.job.as_ref().map(
                |j| json!({"kind": j.label, "wall_seconds": j.started.elapsed().as_secs_f64()}),
            )
        };
        let scheduled = self.schedule.len();
        let Some(runtime) = self.runtime.as_mut() else {
            return Ok(json!({"firmware": null, "job": job, "flash_boot": null}));
        };
        let status = runtime.status();
        let cf = serde_json::to_value(&status).unwrap_or(Value::Null);
        let audio = summarize_audio(runtime);
        let load = poll_load(&mut self.load_meter, &status, &audio);
        let dsp = runtime.companion_kind().as_str();
        let frame = runtime.current_frame().map(|(revision, _)| revision);
        Ok(json!({
            "controller_cpu_ns": elektron_native_boot::thread_cpu_ns(),
            "firmware": loaded, "cf": cf, "audio": audio, "dsp": dsp, "dsp_enabled": self.dsp, "dsp_flag": self.dsp_flag, "job": job,
            "scheduled_inputs": scheduled, "frame_revision": frame, "flash_boot": self.flash_boot.as_ref().map(FlashBoot::receipt),
            "heartbeat": {"mainloop_hits": cf["mainloop_hits"], "stalled": self.health.stalled(),
                          "stall_count": self.health.stall_count, "stall_ms": self.health.stall_ms,
                          "underrun_count": self.health.underrun_count,
                          "mainloop_pc": cf["mainloop_pc"]},
            "dsp_frames": frames(runtime),
            "load": load,
        }))
    }

    /// `watchdog.config {stall_ms}`: set the stall threshold in emulated ms (0 disables) and
    /// report the heartbeat.
    fn rpc_watchdog(&mut self, p: &Params) -> RpcResult {
        if let Ok(ms) = p.u64("stall_ms") {
            self.health.stall_ms = ms;
        }
        let hits = self.runtime.as_mut().map(|r| r.status().mainloop_hits);
        Ok(
            json!({"stall_ms": self.health.stall_ms, "stalled": self.health.stalled(),
                  "stall_count": self.health.stall_count,
                  "mainloop_hits": hits}),
        )
    }

    /// `cpu.exceptions {deliver}`: a CPU exception runs the guest's handler (`true`) or stops the run with an error (`false`, the default). Kept
    /// for every runtime installed later (a soft reset boots a new one). The digikit runtime's crash capture needs it
    /// (docs/findings/46-digikit-debug.md).
    fn rpc_cpu_exceptions(&mut self, p: &Params) -> RpcResult {
        if let Some(deliver) = p.opt_bool("deliver")? {
            self.deliver_exceptions = deliver;
            if let Some(r) = self.runtime.as_mut() {
                r.set_deliver_exceptions(deliver);
            }
        }
        Ok(json!({"deliver": self.deliver_exceptions}))
    }

    /// `state.digest {arch?}`: the digest of the saved state. `arch: true` leaves out the counters of how the instructions were run
    /// (interpreted, idle skipped, RAM clear skipped), so runs that reach the same guest state by different paths have the same digest.
    fn rpc_state_digest(&mut self, p: &Params) -> RpcResult {
        let arch = p.opt_bool("arch")?.unwrap_or(false);
        self.with_runtime(|r| {
            if arch {
                r.state_digest_arch()
            } else {
                r.state_digest()
            }
            .map(|digest| json!({"digest": digest}))
            .map_err(|e| RpcError::new(code::GUEST_FAULT, e))
        })
    }

    /// `runtime.maps {modules_dir?}`: what a host needs to name addresses of the image that runs now: `{image_sha256, matches, ship, symbols}`.
    /// `ship` is the ship map (docs/ADDRMAP.md) as JSON text; `symbols` maps `DKRT_STATE`, `DKRT_HOST_DIR` and `dyndsp_info` to their byte
    /// addresses, the memory the host reads (`mem.cf.peek`) for the load table. The map is made from the running image's patch record, so
    /// after a `dev.reload` swap the next call answers for the new image. `matches` is false when the image on disk gives other bytes than
    /// the running ones (a hot DSP injection, or an object changed since): the names may be wrong. An image with no patch record is an error.
    fn rpc_runtime_maps(&mut self, p: &Params) -> RpcResult {
        let rejected =
            |m: String| RpcError::new(code::FIRMWARE_REJECTED, format!("runtime.maps: {m}"));
        let loaded = self.loaded.as_ref().ok_or_else(RpcError::no_firmware)?;
        let sha = firmware::sha256_hex(&loaded.current);
        if let Some((s, v)) = &self.maps_cache
            && *s == sha
        {
            return Ok(v.clone());
        }
        let record = patchkit::verify::patch_record(&loaded.current)
            .map_err(|e| rejected(e.to_string()))?
            .ok_or_else(|| rejected("the running image has no patch record (load a patched image or `runtime: true`)".into()))?;
        let root = runtime_patch::find_root(
            p.opt_str("modules_dir")?
                .map(Path::new)
                .or(self.repo_root.as_deref()),
        )
        .map_err(&rejected)?;
        let stock = loaded
            .base
            .clone()
            .filter(|b| firmware::sha256_hex(b) == record.base_sha256)
            .or_else(|| runtime_patch::find_stock(&root, &record.base_sha256))
            .ok_or_else(|| {
                rejected(format!(
                    "the stock image {} is not in firmware/",
                    record.base_sha256
                ))
            })?;
        let maps = runtime_patch::image_maps(&root, &stock, &loaded.current).map_err(&rejected)?;
        let value = json!({
            "image_sha256": sha,
            "matches": maps.matches,
            "ship": maps.ship,
            "symbols": maps.symbols,
        });
        self.maps_cache = Some((sha, value.clone()));
        Ok(value)
    }

    /// `mem.cf.peek {addr}`: one guest longword, read without side effects.
    fn rpc_mem_peek(&mut self, p: &Params) -> RpcResult {
        let addr = u32::try_from(p.u64("addr")?)
            .map_err(|_| RpcError::bad_params("addr is a 32-bit byte address"))?;
        let value = self.with_runtime(|r| Ok(r.peek32(addr)))?;
        Ok(json!({"addr": addr, "value": value}))
    }

    /// `mem.peer.peek {addr, len}`: bytes of the peer CPU's private memory (its SDRAM or SRAM), read without side effects, as hex.
    fn rpc_mem_peer_peek(&mut self, p: &Params) -> RpcResult {
        let addr = u32::try_from(p.u64("addr")?)
            .map_err(|_| RpcError::bad_params("addr is a 32-bit byte address"))?;
        let len = usize::try_from(p.u64("len")?).unwrap_or(usize::MAX);
        if len == 0 || len > 65_536 {
            return Err(RpcError::bad_params("len is 1 to 65536"));
        }
        let bytes = self.with_runtime(|r| {
            r.peer_private(addr, len).ok_or_else(|| {
                RpcError::bad_params("no peer CPU running, or addr outside its SDRAM and SRAM")
            })
        })?;
        let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
        Ok(json!({"addr": addr, "len": len, "hex": hex}))
    }

    /// `mem.cf.poke {addr, value}`: write one longword of SDRAM (a test aid: break the guest on
    /// purpose to exercise `fault`/`stall`). Not part of the replay record.
    /// `card.export {dir?, out?, prune?, working_project?}`: bring a +Drive folder up to date with what the firmware wrote to the
    /// card (finding 24). `dir` defaults to the folder the card was loaded from.
    /// The whole tree goes to `<out>/export/<stamp>/` first (`out` defaults to `$DIGI_PLUSDRIVE_OUT` or
    /// `out/plusdrive`), then only new or changed files are copied, each replaced file moved to
    /// `<out>/backup/<stamp>/`. Files the firmware deleted are listed; `prune` moves them to the backup. The working
    /// project (`.mmcfs/boot/050000.bin`, rewritten by the firmware at every start) is left out unless `working_project`.
    fn rpc_card_export(&mut self, p: &Params) -> RpcResult {
        let explicit = p.opt_str("dir")?.map(PathBuf::from);
        let out = p.opt_str("out")?.map(PathBuf::from);
        let prune = p.opt_bool("prune")?.unwrap_or(false);
        let working = p.opt_bool("working_project")?.unwrap_or(false);
        let report = self
            .export_card(explicit, out, prune, working)
            .map_err(RpcError::io)?;
        Ok(json!({
            "added": report.added, "replaced": report.replaced, "unchanged": report.unchanged.len(),
            "deleted_by_firmware": report.deleted_by_firmware, "pruned": report.pruned, "kept": report.kept,
            "issues": report.issues,
            "export_dir": report.export_dir.display().to_string(),
            "backup_dir": report.backup_dir.display().to_string(),
        }))
    }

    fn export_card(
        &mut self,
        explicit: Option<PathBuf>,
        out: Option<PathBuf>,
        prune: bool,
        working_project: bool,
    ) -> Result<plusdrive_format::export::Report, String> {
        let image = self
            .loaded
            .as_ref()
            .and_then(|l| l.card.clone())
            .ok_or("no card is loaded")?;
        let folder = match (&explicit, &self.card_folder) {
            (Some(dir), _) => dir.clone(),
            (None, Some(f)) if f.image == image => f.dir.clone(),
            _ => return Err("no +Drive folder is known for this card; pass dir".into()),
        };
        let overlay = self
            .runtime
            .as_ref()
            .map(|r| r.card_overlay())
            .ok_or("no runtime")?;
        let base = plusdrive_format::export::FileImage::open(&image)?;
        let mut options = plusdrive_format::export::Options::new(out.unwrap_or_else(|| {
            std::env::var_os("DIGI_PLUSDRIVE_OUT").map_or_else(
                || {
                    self.plusdrive_out_dir
                        .clone()
                        .unwrap_or_else(|| PathBuf::from("out/plusdrive"))
                },
                PathBuf::from,
            )
        }));
        options.prune = prune;
        options.include_working_project = working_project;
        let layout = self.card_layout()?;
        plusdrive_format::export::export(&base, &overlay, &folder, &layout, &options)
    }

    /// The card layout of the running device (its profile's `[card]` section), found by the base firmware's hash.
    fn card_layout(&self) -> Result<plusdrive_format::CardLayout, String> {
        let loaded = self.loaded.as_ref().ok_or("no firmware is loaded")?;
        let registry =
            plusdrive_format::device_profile::Registry::load().map_err(|e| e.to_string())?;
        let (device, _) = registry
            .identify(&loaded.base_sha)
            .map_err(|e| e.to_string())?;
        device
            .card
            .clone()
            .ok_or_else(|| format!("device {} has no [card] layout", device.short))
    }

    /// At quit: save the firmware's card writes next to the image (`overlay.bin`, merged over an older one, so a
    /// session that did not start from it loses nothing), then, for a synced card, export them to its folder.
    /// Failures are printed: the quit goes on.
    ///
    /// Nothing is saved, mirrored or exported unless the firmware reached ready in this session (a ready snapshot
    /// restored at load counts: its counters come with it): a boot that was cut short holds half-finished card
    /// writes, and saved over the old overlay they would keep the next boot from reaching ready. The same holds
    /// after `card.reset_overlay`, whose runtime still holds the sectors that were set aside.
    fn finish_card(&mut self) {
        let Some(runtime) = self.runtime.as_mut() else {
            return;
        };
        let ready = runtime.status().ready;
        if !ready || self.overlay_set_aside {
            if self.card_folder.is_some() || self.mirror.is_some() {
                eprintln!(
                    "card: the card changes of this session were not saved because {}",
                    if self.overlay_set_aside {
                        "the saved overlay was set aside (card.reset_overlay)"
                    } else {
                        "the firmware never reached ready"
                    }
                );
            }
            return;
        }
        self.mirror_flush();
        let Some(folder) = self.card_folder.as_ref().filter(|f| f.sync) else {
            return;
        };
        let (image, dir, out) = (folder.image.clone(), folder.dir.clone(), folder.out.clone());
        if self.loaded.as_ref().and_then(|l| l.card.as_ref()) != Some(&image) {
            return;
        }
        let Some(overlay) = self.runtime.as_ref().map(|r| r.card_overlay()) else {
            return;
        };
        let path = overlay_path(&image);
        if !overlay.is_empty() {
            let merged = merge_overlay(std::fs::read(&path).ok(), overlay);
            let partial = path.with_extension("bin.part");
            let saved = std::fs::write(&partial, plusdrive_format::encode_overlay(&merged))
                .and_then(|()| std::fs::rename(&partial, &path));
            if let Err(error) = saved {
                eprintln!("card: could not save {}: {error}", path.display());
            }
        }
        let dir_shown = dir.clone();
        match self.export_card(Some(dir), out, false, false) {
            Ok(report) => eprintln!(
                "card: exported {} changed files to {} ({} added, {} replaced; {} deleted by the firmware, kept; {} issues); backup {}",
                report.added.len() + report.replaced.len(),
                display_path(&dir_shown),
                report.added.len(),
                report.replaced.len(),
                report.deleted_by_firmware.len(),
                report.issues.len(),
                report.backup_dir.display()
            ),
            Err(error) => eprintln!("card: export failed: {error}"),
        }
    }

    // ----- the module store as a folder (cardmirror.rs, plusdrive mirror.rs) -------------------------------------------

    /// What the mirror reads: the card as built (its image file, or nothing), the guest's writes over it, and the store's place on the
    /// card (the device profile).
    fn mirror_view(
        &mut self,
    ) -> Result<
        (
            Box<dyn RandomAccessRead>,
            Vec<emmc_card::CardOverlaySector>,
            plusdrive_format::device_profile::StoreLayout,
        ),
        String,
    > {
        let range = self
            .card_layout()?
            .store
            .ok_or("this device has no module store on its card")?;
        let base: Box<dyn RandomAccessRead> =
            match self.loaded.as_ref().and_then(|l| l.card.clone()) {
                Some(image) => Box::new(plusdrive_format::export::FileImage::open(&image)?),
                None => Box::new(plusdrive_format::mirror::EmptyImage),
            };
        let overlay = self
            .runtime
            .as_ref()
            .map(|r| r.card_overlay())
            .ok_or("no runtime")?;
        Ok((base, overlay, range))
    }

    /// The short id of the loaded device (`dt2`, `dn2`).
    fn loaded_device(&self) -> Option<&'static str> {
        let loaded = self.loaded.as_ref()?;
        runtime_patch::device_short(&loaded.current)
            .or_else(|| loaded.base.as_deref().and_then(runtime_patch::device_short))
    }

    /// The mirror writes to the folder of the loaded device: the user's choice, else `plus_drive/<device>/` (made if missing). A
    /// change of folder starts a new mirror; the caller has flushed the old one to its own folder first.
    fn mirror_select(&mut self) {
        if self
            .loaded
            .as_ref()
            .and_then(|l| l.card.as_deref())
            .is_some_and(|image| cards::private_card(image).is_some())
        {
            self.mirror = None;
            return;
        }
        if !self.mirror_on {
            return;
        }
        let Some(device) = self.loaded_device() else {
            return;
        };
        if let Some(dir) = self.mirror_first.take() {
            self.folders.set_session(device, dir);
        }
        let Some(dir) = self.folders.folder(device) else {
            self.mirror = None;
            return;
        };
        if let Err(e) = std::fs::create_dir_all(&dir) {
            eprintln!("card: {}: {e}", dir.display());
        }
        if self.mirror.as_ref().map(|m| &m.dir) != Some(&dir) {
            self.mirror = Some(Mirror::new(dir));
        }
    }

    /// A new runtime: the mirror starts from the store the card holds now (an image's, and what a soft reset carried over), and from the
    /// runtime's own write count.
    fn mirror_reset(&mut self) {
        if self.mirror.is_none() {
            return;
        }
        let seen = match self.mirror_view() {
            Ok((base, overlay, range)) => {
                let view = plusdrive_format::OverlayImage::new(base.as_ref(), &overlay);
                plusdrive_format::mirror::store_files(&view, &range)
                    .map(|f| f.into_keys().collect())
                    .unwrap_or_default()
            }
            Err(_) => Default::default(),
        };
        let writes = self.runtime.as_ref().map_or(0, |r| r.card_write_count());
        if let Some(m) = self.mirror.as_mut() {
            m.reset(seen, writes);
        }
    }

    /// Once per pass of the run loop: the card's write count, and the pass itself when the quiet period has run out.
    fn mirror_tick(&mut self) {
        let Some(writes) = self.runtime.as_ref().map(|r| r.card_write_count()) else {
            return;
        };
        let now = Instant::now();
        let due = match self.mirror.as_mut() {
            Some(m) => {
                m.note_writes(writes, now);
                m.due(now)
            }
            None => false,
        };
        if due {
            let _ = self.mirror_pass();
        }
    }

    /// Mirror the store now. The outcome is kept for `card.folder`.
    fn mirror_pass(&mut self) -> Result<(), String> {
        let now = Instant::now();
        let Some(dir) = self.mirror.as_ref().map(|m| m.dir.clone()) else {
            return Err("no folder is set for the module store".into());
        };
        let outcome = (|| {
            let (base, overlay, range) = self.mirror_view()?;
            let view = plusdrive_format::OverlayImage::new(base.as_ref(), &overlay);
            let stamp = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0, |d| d.as_secs());
            let out = std::env::var_os("DIGI_PLUSDRIVE_OUT").map_or_else(
                || {
                    self.plusdrive_out_dir
                        .clone()
                        .unwrap_or_else(|| PathBuf::from("out/plusdrive"))
                },
                PathBuf::from,
            );
            let backup = out.join("backup").join(format!("mirror-{stamp}"));
            let mut seen = self
                .mirror
                .as_mut()
                .map(|m| std::mem::take(&mut m.seen))
                .unwrap_or_default();
            let report =
                plusdrive_format::mirror::mirror_store(&view, &range, &dir, &backup, &mut seen);
            if let Some(m) = self.mirror.as_mut() {
                m.seen = seen;
            }
            report
        })();
        let result = outcome.as_ref().map(|_| ()).map_err(Clone::clone);
        if let Some(m) = self.mirror.as_mut() {
            m.done(outcome, now);
        }
        result
    }

    /// At the end of the session: mirror what the quiet period had not reached yet.
    fn mirror_flush(&mut self) {
        if self
            .mirror
            .as_ref()
            .is_some_and(|m| m.pending() || m.behind())
            && self.runtime.is_some()
        {
            if let Err(e) = self.mirror_pass() {
                eprintln!("card: the module store was not mirrored: {e}");
            }
        }
    }

    /// `card.folder`: the module store's folder: its path, the files under `digikit/` with size and file hash, the time of the last pass
    /// (ms since the epoch) and what it did, and whether the card has writes the folder does not hold yet. And the folder's place in
    /// the device's choice: `device`, `default_folder`, `custom` (the user chose the folder), `chosen_missing` (a saved choice whose
    /// folder is gone: the default is used), `next_folder` (what the next load uses) and `reload_needed` (it is not `folder`: a device
    /// with a path filesystem takes the new folder when its card is built again, at the next load). `overlay`: the loaded card has a saved
    /// `overlay.bin` (`card.reset_overlay` can set it aside).
    fn rpc_card_folder(&mut self) -> RpcResult {
        let mut status = match &self.mirror {
            Some(m) => m.status(plusdrive_format::mirror::folder_files(&m.dir)),
            None => {
                json!({"folder": null, "continuous": false, "files": [], "last_sync": null, "error": null})
            }
        };
        status["overlay"] = self
            .loaded
            .as_ref()
            .and_then(|l| l.card.as_deref())
            .is_some_and(|image| overlay_path(image).is_file())
            .into();
        if let Some(device) = self.loaded_device() {
            let next = self.folders.folder(device);
            status["device"] = device.into();
            status["default_folder"] = self
                .folders
                .default_folder(device)
                .map(|p| p.display().to_string())
                .into();
            status["custom"] = self.folders.choice(device).is_some().into();
            status["chosen_missing"] = self
                .folders
                .missing_choice(device)
                .map(|p| p.display().to_string())
                .into();
            status["next_folder"] = next.as_ref().map(|p| p.display().to_string()).into();
            status["reload_needed"] = (self
                .mirror
                .as_ref()
                .is_some_and(|m| Some(&m.dir) != next.as_ref()))
            .into();
        }
        Ok(status)
    }

    /// `card.folder_set {dir, device?}`: the user's folder for a device (the loaded one by default); no `dir`: back to
    /// `plus_drive/<device>/`. Saved in the host's choices file. A device without a path filesystem (the DN2) mirrors to the new folder
    /// at once; a device whose card is built from the folder (the DT2) takes it at the next load (`reload_needed`), and a mirror pass
    /// into a folder that holds the user's files before they were read into the card would replace them. The answer is `card.folder`'s.
    fn rpc_card_folder_set(&mut self, p: &Params) -> RpcResult {
        let device = match p.opt_str("device")? {
            Some(d) => d.to_string(),
            None => self
                .loaded_device()
                .map(str::to_string)
                .ok_or_else(RpcError::no_firmware)?,
        };
        if !device_ok(&device) {
            return Err(RpcError::bad_params(format!(
                "not a device name: {device:?}"
            )));
        }
        let dir = p
            .opt_str("dir")?
            .filter(|d| !d.is_empty())
            .map(PathBuf::from);
        if dir.as_ref().is_some_and(|d| !d.is_absolute()) {
            return Err(RpcError::bad_params("dir must be an absolute path"));
        }
        self.folders
            .set_choice(&device, dir.as_deref())
            .map_err(RpcError::bad_params)?;
        if self.mirror_on && self.loaded_device() == Some(device.as_str()) {
            let path_fs = self.card_layout().is_ok_and(|l| l.path_fs.is_some());
            if !path_fs {
                self.mirror_flush();
                self.mirror_select();
                self.mirror_reset();
                // the outcome (or the error) is in the answer
                let _ = self.mirror_pass();
            }
        }
        self.rpc_card_folder()
    }

    /// `card.sync`: mirror the store now (no wait for the quiet period); the answer is `card.folder`'s.
    fn rpc_card_sync(&mut self) -> RpcResult {
        self.mirror_pass().map_err(RpcError::io)?;
        self.rpc_card_folder()
    }

    /// `card.reset_overlay`: rename the loaded card's `overlay.bin` to `overlay.bin.set-aside-<ms>` (never deleted). The running
    /// session then saves and exports nothing at quit; reload the firmware to boot on the card without the overlay.
    /// Returns `{overlay, set_aside}` (`set_aside` is null when the card has no overlay).
    fn rpc_card_reset_overlay(&mut self) -> RpcResult {
        if self.job.is_some() || self.card_job.is_some() || self.patch_job.is_some() {
            return Err(RpcError::new(code::BUSY, "another job is running"));
        }
        let image = self
            .loaded
            .as_ref()
            .and_then(|l| l.card.clone())
            .ok_or_else(|| RpcError::bad_params("no card is loaded"))?;
        if cards::private_card(&image).is_some() {
            return Err(RpcError::bad_params(
                "use Revert to last save to reset a Workbench session card",
            ));
        }
        let overlay = overlay_path(&image);
        let aside = set_aside_overlay(&image)
            .map_err(|e| RpcError::io(format!("could not set {} aside: {e}", overlay.display())))?;
        if aside.is_some() {
            self.overlay_set_aside = true;
        }
        Ok(json!({
            "overlay": overlay.display().to_string(),
            "set_aside": aside.map(|p| p.display().to_string()),
        }))
    }

    /// `card.overlay {path}`: write the guest's writes to the card as a sparse file: per touched sector
    /// `u64 le sector, [u8; 64] mask (bit i of byte i/8 names data byte i), [u8; 512] data`. Applied over the card's
    /// base image it gives the card the guest sees (`tools/emulator/card_overlay.py`).
    fn rpc_card_overlay(&mut self, p: &Params) -> RpcResult {
        let path = p.str("path")?.to_string();
        if let Some(expected) = p.opt_str("card")?
            && (self.loaded.as_ref().and_then(|l| l.card.as_deref()) != Some(Path::new(expected))
                || self.reset_pending
                || self.patch_job.is_some()
                || self.card_job.is_some()
                || self.job.is_some())
        {
            return Err(RpcError::new(
                code::STALE_SESSION,
                "the card is no longer mounted and idle",
            ));
        }
        let require_ready = p.opt_bool("require_ready")?.unwrap_or(false);
        let (sectors, writes) = self.with_runtime(|r| {
            if require_ready && !r.status().ready {
                return Err(RpcError::new(
                    code::BUSY,
                    "wait for the emulator to finish booting before saving its card",
                ));
            }
            Ok((r.card_overlay(), r.card_write_count()))
        })?;
        let mut out = Vec::with_capacity(sectors.len() * (8 + 64 + 512));
        for s in &sectors {
            out.extend_from_slice(&s.sector.to_le_bytes());
            out.extend_from_slice(&s.written);
            out.extend_from_slice(&s.data);
        }
        std::fs::write(&path, &out).map_err(|e| RpcError::io(format!("{path}: {e}")))?;
        Ok(json!({
            "path": path, "sectors": sectors.len(), "writes": writes,
            "base_sha256": self.loaded.as_ref().map(|l| &l.base_sha),
            "syx_sha256": self.loaded.as_ref().map(|l| firmware::sha256_hex(&l.current)),
            "dsp_enabled": self.dsp,
        }))
    }

    /// `midi.in {bytes | file, period?}` queues bytes on the MIDI DIN input (UART9), one per `period` instructions
    /// (default 42,240: the 31250 baud wire rate; 0 = as fast as the firmware takes its interrupts).
    /// `midi.usb.in {bytes | file, chunk?, period?, epoch?}` hands the bytes to the firmware's USB MIDI receive callback (USB itself is not
    /// modelled; docs/CONTROL.md) in calls of `chunk` bytes (1 to 384, default 64) `period` instructions apart (default 132,000, a
    /// full-speed frame; 16,500 is a high-speed microframe). `bytes` is a hex string (spaces allowed) or an array of numbers.
    /// When given, `epoch` requires the same idle runtime before any bytes are queued.
    fn rpc_midi_in(&mut self, method: &str, p: &Params) -> RpcResult {
        let usb = method == "midi.usb.in";
        if usb && let Some(epoch) = p.opt_u64("epoch")? {
            if epoch != self.epoch {
                return Err(RpcError::new(code::STALE_SESSION, "stale emulator epoch"));
            }
            if self.reset_pending
                || self.patch_job.is_some()
                || self.card_job.is_some()
                || self.job.is_some()
            {
                return Err(RpcError::new(
                    code::BUSY,
                    "a job is running; wait for it before sending USB MIDI",
                ));
            }
        }
        let data = bytes_param(p)?;
        let period = p
            .opt_u64("period")?
            .unwrap_or(elektron_native_boot::midi::WIRE_PERIOD);
        let usb_chunk = p.opt_u64("chunk")?.map(|n| n as usize);
        let usb_period = p.opt_u64("period")?;
        let queued = self.with_runtime(|r| {
            if usb {
                r.usb_midi_in_paced(&data, usb_chunk, usb_period)
            } else {
                r.midi_in(&data, period)
            }
            .map_err(RpcError::bad_params)
        })?;
        Ok(json!({"bytes": data.len(), "queued": queued}))
    }

    /// `midi.out {file?}` returns (and clears) the bytes the firmware sent on MIDI DIN since the last call as a
    /// hex string; `midi.usb.out` the bytes it handed to the USB MIDI transmit function. The first
    /// `midi.usb.out` or `midi.usb.in` starts the USB capture. `file` also writes them raw.
    fn rpc_midi_out(&mut self, method: &str, p: &Params) -> RpcResult {
        let usb = method == "midi.usb.out";
        let (bytes, status) = self.with_runtime(|r| {
            if usb {
                r.usb_midi_watch().map_err(RpcError::bad_params)?;
            }
            let bytes = if usb {
                r.take_usb_out()
            } else {
                r.take_midi_out()
            };
            Ok((bytes, r.midi_status()))
        })?;
        if let Some(path) = p.opt_str("file")? {
            std::fs::write(path, &bytes).map_err(|e| RpcError::io(format!("{path}: {e}")))?;
        }
        let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
        Ok(json!({"bytes": bytes.len(), "hex": hex, "status": status}))
    }

    /// `usb.bulk.in {bytes | file, period?, connect?, zlp?}`: a host message on the vendor bulk endpoint (EP2 OUT of `core/usb-bulk`; docs/CONTROL.md).
    /// It is delivered through the dTDs the guest has queued (the adapter's completion callbacks run at interrupt level), `period` instructions
    /// apart (default 49,500, one 16 KiB high-speed transfer); with no dTD queued the host is NAKed and the message waits. `connect` is the address of
    /// the adapter's connect callback (`usb_bulk_connect` of the patch plan), called first: the bus reset after the enumeration is not modelled.
    fn rpc_bulk_in(&mut self, p: &Params) -> RpcResult {
        let data = if p.get("bytes").is_none() && p.opt_str("file")?.is_none() {
            vec![]
        } else {
            bytes_param(p)?
        };
        let period = p.opt_u64("period")?;
        let zlp = p.opt_bool("zlp")?;
        let connect = p
            .opt_u64("connect")?
            .map(|a| {
                u32::try_from(a).map_err(|_| RpcError::bad_params("connect is a 32-bit address"))
            })
            .transpose()?;
        let queued = self.with_runtime(|r| {
            r.usb_bulk_in(&data, period, connect, zlp)
                .map_err(RpcError::bad_params)
        })?;
        Ok(json!({"bytes": data.len(), "queued": queued}))
    }

    /// `usb.bulk.out {file?}` returns (and clears) what the guest queued on EP2 IN since the last call, as a hex string. The first `usb.bulk.in` or
    /// `usb.bulk.out` starts the capture. `file` also writes the bytes raw.
    fn rpc_bulk_out(&mut self, p: &Params) -> RpcResult {
        let (bytes, status) = self.with_runtime(|r| {
            r.usb_bulk_watch().map_err(RpcError::bad_params)?;
            Ok((r.take_bulk_out(), r.midi_status()))
        })?;
        if let Some(path) = p.opt_str("file")? {
            std::fs::write(path, &bytes).map_err(|e| RpcError::io(format!("{path}: {e}")))?;
        }
        let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
        Ok(json!({"bytes": bytes.len(), "hex": hex, "status": status}))
    }

    /// `usb.ctrl {setup, setup_addr, call, send}`: one control request to the firmware's EP0 handling (docs/CONTROL.md). Runs the emulator until the
    /// setup handler `call` has returned. Result: `sends`, every entry to `send` in order as `{len, bytes}` (hex; empty array if `send` was not entered), and `stalled`.
    fn rpc_usb_ctrl(&mut self, p: &Params) -> RpcResult {
        let addr = |key: &str| -> Result<u32, RpcError> {
            let v = p
                .opt_u64(key)?
                .ok_or_else(|| RpcError::bad_params(format!("{key} is required")))?;
            u32::try_from(v).map_err(|_| RpcError::bad_params(format!("{key} is a 32-bit address")))
        };
        let setup = p
            .opt_str("setup")?
            .ok_or_else(|| RpcError::bad_params("setup is required"))?;
        let setup: [u8; 8] = decode_hex(setup)
            .map_err(RpcError::bad_params)?
            .try_into()
            .map_err(|_| RpcError::bad_params("setup is 8 bytes (16 hex digits)"))?;
        let (setup_addr, call, send) = (addr("setup_addr")?, addr("call")?, addr("send")?);
        let (sent, stalled) = self.with_runtime(|r| {
            r.usb_ctrl(setup, setup_addr, call, send)
                .map_err(RpcError::bad_params)
        })?;
        let sends: Vec<_> = sent
            .iter()
            .map(|(len, bytes)| {
                let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
                json!({"len": len, "bytes": hex})
            })
            .collect();
        Ok(json!({"sends": sends, "stalled": stalled}))
    }

    /// `usb.phy {vbus?, run?}`: `vbus` sets VBUS present (OTGSC.BSV, off by default); `run` sets or clears USBCMD.RS as a write (a controller started or stopped by something else). The USB controller's PHY events since the last call, oldest first (`{"w": [reg, value]}` a ULPI viewport write, `{"r": [reg, value]}` a read,
    /// `{"rs": 0 | 1}` a change of USBCMD.RS, `{"rst": 1}` a controller reset), and the PHY register file as hex.
    fn rpc_usb_phy(&mut self, p: &Params) -> RpcResult {
        if let Some(on) = p.opt_bool("run")? {
            self.with_runtime(|r| {
                r.set_usb_run(on);
                Ok(())
            })?;
        }
        if let Some(present) = p.opt_bool("vbus")? {
            self.with_runtime(|r| {
                r.set_usb_vbus(present);
                Ok(())
            })?;
        }
        let (events, regs) = self.with_runtime(|r| Ok(r.take_usb_phy()))?;
        let events: Vec<Value> = events
            .iter()
            .map(|(kind, a, b)| match *kind {
                "rs" => json!({"rs": a}),
                "rst" => json!({"rst": a}),
                k => json!({ k: [a, b] }),
            })
            .collect();
        let hex: String = regs.iter().map(|b| format!("{b:02x}")).collect();
        Ok(json!({"events": events, "regs": hex}))
    }

    /// `guard.set {protect: [{lo, hi, label?}], allow_pc: [{lo, hi}]}`: arm write-range guards
    /// (`hi` exclusive; addresses are integers or `"0x..."` strings). An empty `protect` disarms.
    fn rpc_guard_set(&mut self, p: &Params) -> RpcResult {
        let (protect, allow_pc) =
            elektron_native_boot::parse_guard_spec(p.0).map_err(RpcError::bad_params)?;
        let (ranges, allowed) = (protect.len(), allow_pc.len());
        self.with_runtime(|r| {
            r.set_write_guards(protect, allow_pc);
            Ok(())
        })?;
        Ok(json!({"protect": ranges, "allow_pc": allowed}))
    }

    /// `pc.probe.set {task_ptr?, keep?, probes: [{pc, label?, words?: [addr], stack?, frame?}]}` or `{file, name?}` (the spec is the
    /// JSON file, or its member `name`): set the ColdFire PC probe
    /// (docs/INSTRUMENTATION.md "PC probe"). The spec is kept and armed in every runtime installed later, so a probe set
    /// before `firmware.load` or `restart` is active from reset; with a runtime loaded it is armed now too, and its hits
    /// start from zero. Empty `probes` removes it.
    fn rpc_pc_probe_set(&mut self, p: &Params) -> RpcResult {
        let from_file = match p.opt_str("file")? {
            Some(path) => {
                let text = std::fs::read_to_string(path)
                    .map_err(|e| RpcError::io(format!("pc.probe.set: {path}: {e}")))?;
                let mut doc: Value = serde_json::from_str(&text)
                    .map_err(|e| RpcError::bad_params(format!("pc.probe.set: {path}: {e}")))?;
                if let Some(name) = p.opt_str("name")? {
                    doc = doc.get(name).cloned().ok_or_else(|| {
                        RpcError::bad_params(format!("pc.probe.set: no entry {name} in {path}"))
                    })?;
                }
                Some(doc)
            }
            None => None,
        };
        let spec = elektron_native_boot::parse_pc_probe_spec(from_file.as_ref().unwrap_or(p.0))
            .map_err(RpcError::bad_params)?;
        let count = spec.probes.len();
        if let Some(r) = self.runtime.as_mut() {
            r.set_pc_probe(&spec);
        }
        self.pc_probe = Some(spec).filter(|s| !s.probes.is_empty());
        Ok(json!({"probes": count}))
    }

    /// `flash.status`: what the guest wrote to the container area of the flash since the boot (the OS upgrade): `{erases, programs, bytes}`.
    fn rpc_flash_status(&mut self) -> RpcResult {
        let w = self.with_runtime(|r| Ok(r.flash_writes()))?;
        Ok(json!({"erases": w.erases, "programs": w.programs, "bytes": w.bytes}))
    }

    /// `flash.read {offset, length}`: bytes of the model's flash as a hex string (the container is at 0x80000; at most 4 MiB per call).
    fn rpc_flash_read(&mut self, p: &Params) -> RpcResult {
        let offset =
            usize::try_from(p.u64("offset")?).map_err(|_| RpcError::bad_params("offset"))?;
        let length =
            usize::try_from(p.u64("length")?).map_err(|_| RpcError::bad_params("length"))?;
        if length > 4 << 20 {
            return Err(RpcError::bad_params("length is at most 4 MiB"));
        }
        let bytes = self.with_runtime(|r| {
            r.flash_bytes(offset, length)
                .map(<[u8]>::to_vec)
                .ok_or_else(|| RpcError::bad_params("the range is outside the 16 MiB flash"))
        })?;
        let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
        Ok(json!({"offset": offset, "length": length, "hex": hex}))
    }

    fn rpc_mem_poke(&mut self, p: &Params) -> RpcResult {
        let addr = u32::try_from(p.u64("addr")?)
            .map_err(|_| RpcError::bad_params("addr is a 32-bit byte address"))?;
        let value = u32::try_from(p.u64("value")?)
            .map_err(|_| RpcError::bad_params("value is a 32-bit word"))?;
        self.with_runtime(|r| r.poke32(addr, value).map_err(RpcError::bad_params))?;
        Ok(json!({"addr": addr, "value": value}))
    }

    /// `mem.cf.write {addr, hex}`: write a byte range of SDRAM (any alignment) in one call, with one decode-cache invalidation for
    /// the range: code written here runs as new code. Not part of the replay record.
    fn rpc_mem_write(&mut self, p: &Params) -> RpcResult {
        let addr = u32::try_from(p.u64("addr")?)
            .map_err(|_| RpcError::bad_params("addr is a 32-bit byte address"))?;
        let bytes = decode_hex(p.str("hex")?).map_err(RpcError::bad_params)?;
        self.with_runtime(|r| r.write_ram(addr, &bytes).map_err(RpcError::bad_params))?;
        Ok(json!({"addr": addr, "len": bytes.len()}))
    }

    /// `dev.reload {modules_dir?, swap_modules?}`: bring the running session to the module objects as they are on disk now, by the
    /// cheapest correct way. The session's module set is the patch record of the running image; the image is made again from the
    /// stock image (the same patchkit apply as `firmware.load {runtime}`, nothing cached) and compared with the image whose ready
    /// state the boot cache holds (the baseline: the running image, or after a swap the one it was swapped from).
    ///
    /// - Only ranges of swap modules differ (`swap_modules`; default `core/ui`, `core/digikit-menu` and every module that requires
    ///   `core/ui`): restore the baseline's cached ready state, write the new bytes of every changed module over it (whole: code,
    ///   data and zeroed bss) and reply `{path: "swap", ranges, bytes, ms, ...}`. This equals a fresh boot of the new image as long
    ///   as nothing in the ready state holds a pointer into the swapped code: the firmware reaches UI code only through the SETTINGS
    ///   hook and the views opened from it, and the ready state is the main screen, SETTINGS never opened. A hook site that changes
    ///   is written too (it is a patch range of its module). The patch record is not compared or written.
    /// - Any other ColdFire range differs, a section other than MAIN or DSP differs, or there is no ready state to restore: load the
    ///   new image (`path: "boot"`, `reason`; a cold boot unless the new image was booted before). A DSP-only difference goes to the
    ///   hot injection of `firmware.load` (`path: "dsp"`).
    /// - Nothing differs: `{path: "none"}`.
    ///
    /// With `build: true` the stale objects of the session's modules are built first, in this process (`runtime_patch::build_modules`):
    /// a `core/*` module's into the module, a content module's into `out/cache/dko`. The reply gets `build: {built: [{id, objects,
    /// ms}], skipped: [id], ms}`. A compiler or assembler error is the error message (nothing is reloaded). SHARC+ objects are built too (Selache
    /// as a library, in this process).
    ///
    /// After a swap the boot cache has no entry for the new image: a plain `firmware.load` of it, or a `restart`, boots cold once.
    fn rpc_dev_reload(&mut self, p: &Params, reply: &RpcReply) -> Result<Option<Value>, RpcError> {
        let started = Instant::now();
        let rejected =
            |m: String| RpcError::new(code::FIRMWARE_REJECTED, format!("dev.reload: {m}"));
        if self.job.is_some() || self.patch_job.is_some() {
            return Err(RpcError::new(
                code::BUSY,
                "a job is running; wait for it before dev.reload",
            ));
        }
        let loaded = self.loaded.as_ref().ok_or_else(RpcError::no_firmware)?;
        let current = loaded.current.clone();
        let record = patchkit::verify::patch_record(&current)
            .map_err(|e| rejected(e.to_string()))?
            .ok_or_else(|| rejected("the running image has no patch record (load a patched image or `runtime: true`)".into()))?;
        let root = runtime_patch::find_root(
            p.opt_str("modules_dir")?
                .map(Path::new)
                .or(self.repo_root.as_deref()),
        )
        .map_err(&rejected)?;
        let ids: Vec<String> = record
            .modules
            .iter()
            .map(|t| patchkit::live::owner_id(t).to_string())
            .collect();
        let build = if p.opt_bool("build")?.unwrap_or(false) {
            let sum = runtime_patch::build_modules(&root, &ids).map_err(&rejected)?;
            Some(json!({
                "built": sum.built.iter().map(|b| json!({
                    "id": b.id,
                    "objects": b.objects.iter().map(|o| o.display().to_string()).collect::<Vec<_>>(),
                    "ms": b.ms,
                })).collect::<Vec<_>>(),
                "skipped": sum.skipped,
                "ms": started.elapsed().as_secs_f64() * 1e3,
            }))
        } else {
            None
        };
        let stock = loaded
            .base
            .clone()
            .filter(|b| firmware::sha256_hex(b) == record.base_sha256)
            .or_else(|| runtime_patch::find_stock(&root, &record.base_sha256))
            .ok_or_else(|| {
                rejected(format!(
                    "the stock image {} is not in firmware/",
                    record.base_sha256
                ))
            })?;
        let card = {
            let own = self.auto_card.as_ref().map(|(image, _)| image);
            loaded
                .card
                .as_ref()
                .filter(|c| Some(*c) != own)
                .map(|c| c.display().to_string())
        };
        let stock_main_len = patchkit::firmware::Firmware::parse(&stock)
            .map_err(|e| rejected(e.to_string()))?
            .section(3)
            .map(|s| s.data.len())
            .ok_or_else(|| rejected("the stock image has no MAIN section".into()))?;
        let re = runtime_patch::reapply(&root, &stock, &ids, &["core/ui"]).map_err(&rejected)?;
        let (new_syx, plan) = (re.applied.syx, re.applied.plan);
        let baseline = match &self.reload {
            Some(r) if r.running_sha == firmware::sha256_hex(&current) => r.baseline.clone(),
            _ => current.clone(),
        };
        let diff_of = |from: &[u8]| {
            patchkit::live::diff(from, &new_syx, stock_main_len, &plan)
                .map_err(|e| rejected(e.to_string()))
        };
        // Nothing to do when the running image already is the new one; otherwise the writes are the baseline's difference (a state
        // swapped back to its baseline's bytes is a swap with no ranges).
        let from_current = diff_of(&current)?;
        if from_current.is_empty() {
            let ms = started.elapsed().as_secs_f64() * 1e3;
            return Ok(Some(with_build(
                json!({"path": "none", "ms": ms, "apply_ms": ms}),
                &build,
            )));
        }
        let diff = if baseline == current {
            from_current
        } else {
            diff_of(&baseline)?
        };
        let apply_ms = started.elapsed().as_secs_f64() * 1e3;
        let swap: Vec<String> = match p.get("swap_modules") {
            Some(Value::Array(a)) => a
                .iter()
                .map(|v| {
                    v.as_str()
                        .map(str::to_string)
                        .ok_or_else(|| RpcError::bad_params("swap_modules is a list of module ids"))
                })
                .collect::<Result<_, _>>()?,
            Some(_) => return Err(RpcError::bad_params("swap_modules is a list of module ids")),
            None => SWAP_DEFAULT
                .iter()
                .map(|s| s.to_string())
                .chain(re.requirers)
                .collect(),
        };
        let differing: Vec<&patchkit::live::Change> =
            diff.changes.iter().filter(|c| c.differs).collect();
        let blocker = if !diff.other_sections.is_empty() {
            Some(format!("sections {:?} changed", diff.other_sections))
        } else if let Some(c) = differing.iter().find(|c| !swap.contains(&c.owner)) {
            let who = if c.owner.is_empty() {
                "unowned MAIN bytes"
            } else {
                c.owner.as_str()
            };
            Some(format!("{who} changed at {:#x}", c.addr))
        } else if diff.dsp_changed {
            Some("the DSP section changed".to_string())
        } else {
            None
        };
        // Everything but a swap loads the new image: forced when the ColdFire side differs, a hot DSP injection when it does not.
        let force = !differing.is_empty();
        let load_new = |this: &mut Self, reason: String| {
            let path = if force { "boot" } else { "dsp" };
            let params = json!({
                "bytes": true, "force": force, "start": "auto", "restart": true, "card": card,
                "report_extra": with_build(json!({"path": path, "reason": reason, "apply_ms": apply_ms}), &build),
            });
            this.reload = Some(ReloadState {
                running_sha: firmware::sha256_hex(&new_syx),
                baseline: new_syx.clone(),
            });
            this.firmware_load(&Params(&params), new_syx.clone(), reply)
        };
        if let Some(reason) = blocker {
            return load_new(self, reason);
        }
        // The swap: the baseline's ready state, then the new module bytes.
        let restore_started = Instant::now();
        let restore = json!({"bytes": true, "force": true, "start": "snapshot", "restart": true, "card": card});
        let restored = match self.firmware_load(&Params(&restore), baseline.clone(), reply) {
            Ok(Some(report)) => report,
            Ok(None) => {
                return Err(rejected(
                    "internal: restoring a ready state started a boot".into(),
                ));
            }
            Err(e) => return load_new(self, format!("no ready state to restore: {}", e.message)),
        };
        let restore_ms = restore_started.elapsed().as_secs_f64() * 1e3;
        let write_started = Instant::now();
        let mut bytes = 0;
        for c in &diff.changes {
            let addr = u32::try_from(c.addr)
                .map_err(|_| rejected(format!("{:#x} is not a 32-bit address", c.addr)))?;
            self.with_runtime(|r| r.write_ram(addr, &c.bytes).map_err(RpcError::bad_params))?;
            bytes += c.bytes.len();
        }
        let write_ms = write_started.elapsed().as_secs_f64() * 1e3;
        let analysis = Analysis::of(&new_syx).map_err(&rejected)?;
        if let Some(l) = self.loaded.as_mut() {
            l.runtime_info = patch_runtime_info(&new_syx);
            l.current = new_syx.clone();
            l.current_analysis = Some(analysis);
        }
        self.reload = Some(ReloadState {
            running_sha: firmware::sha256_hex(&new_syx),
            baseline,
        });
        Ok(Some(with_build(
            json!({
                "path": "swap", "ranges": diff.changes.len(), "bytes": bytes, "owners": diff.owners(),
                "ms": started.elapsed().as_secs_f64() * 1e3, "apply_ms": apply_ms, "restore_ms": restore_ms, "write_ms": write_ms,
                "restore": restored["start_used"],
            }),
            &build,
        )))
    }

    fn rpc_run_mode(&mut self, p: &Params) -> RpcResult {
        let mode = p.str("mode")?;
        let mode =
            Mode::parse(mode).ok_or_else(|| RpcError::bad_params("mode is ui, free or paused"))?;
        let previous = std::mem::replace(&mut self.mode, mode);
        self.emit("mode", json!({"mode": mode.name()}));
        Ok(json!({"previous": previous.name()}))
    }

    fn rpc_step(&mut self, p: &Params, reply: &RpcReply) -> Result<Option<Value>, RpcError> {
        let n = p.u64("instructions")?;
        let icount = self.with_runtime(|r| Ok(r.icount()))?;
        if n == 0 {
            return Ok(Some(json!({"stepped": 0})));
        }
        let wall = p.opt_f64("timeout_wall_s")?;
        self.start_job(
            JobKind::Steps { end: icount + n },
            reply,
            wall,
            json!({"requested": n}),
            "step",
        )?;
        Ok(None)
    }

    fn rpc_run_until(&mut self, p: &Params, reply: &RpcReply) -> Result<Option<Value>, RpcError> {
        let (icount, elapsed) =
            self.with_runtime(|r| Ok((r.icount(), r.elapsed_instructions())))?;
        let until = if let Some(n) = p.opt_u64("elapsed")? {
            Until::Elapsed(n)
        } else if let Some(n) = p.opt_u64("icount")? {
            Until::Icount(n)
        } else if let Some(n) = p.opt_u64("frames")? {
            Until::Frames(n)
        } else if let Some(s) = p.opt_f64("audio_s")? {
            Until::Frames((s * scenario::FRAMES_PER_SECOND).round() as u64)
        } else {
            return Err(RpcError::bad_params(
                "run_until needs one of elapsed, icount, frames, audio_s",
            ));
        };
        let _ = (icount, elapsed);
        if matches!(until, Until::Frames(_))
            && !self.runtime.as_ref().is_some_and(Runtime::has_audio)
        {
            return Err(RpcError::new(
                code::AUDIO_UNAVAILABLE,
                "frames and audio_s need a DSP audio session",
            ));
        }
        let wall = p.opt_f64("timeout_wall_s")?;
        self.start_job(JobKind::Until(until), reply, wall, json!({}), "run_until")?;
        Ok(None)
    }

    fn rpc_input(&mut self, method: &str, p: &Params) -> RpcResult {
        let action = if method == "input.button" {
            Action::Button {
                code: p.u8("code")?,
                down: p.opt_bool("down")?.unwrap_or(true),
            }
        } else {
            Action::Turn {
                encoder: p.u8("encoder")?,
                detents: i32::try_from(p.opt_i64("detents")?.unwrap_or(1))
                    .map_err(|_| RpcError::bad_params("detents out of range"))?,
            }
        };
        let at = p.opt_u64("at_instr")?;
        self.place_input(at, action)
            .map(|at| json!({"scheduled_at": at}))
    }

    /// Fire now (no `at`, or already due) or queue for `at`; the instruction
    /// count the input lands at.
    fn place_input(&mut self, at: Option<u64>, action: Action) -> Result<u64, RpcError> {
        let runtime = self.runtime.as_mut().ok_or_else(RpcError::no_firmware)?;
        let elapsed = runtime.elapsed_emulated();
        match at {
            None => {
                scenario::fire(runtime, action).map_err(RpcError::bad_params)?;
                Ok(elapsed)
            }
            Some(at) if at < elapsed => Err(RpcError::bad_params(format!(
                "at_instr {at} is in the past (elapsed {elapsed})"
            ))),
            Some(at) if at == elapsed => {
                scenario::fire(runtime, action).map_err(RpcError::bad_params)?;
                Ok(at)
            }
            Some(at) => {
                let index = self.schedule.partition_point(|s| s.at <= at);
                self.schedule.insert(index, Scheduled { at, action });
                Ok(at)
            }
        }
    }

    fn rpc_tap(&mut self, p: &Params) -> RpcResult {
        let code = p.u8("code")?;
        let hold = p
            .opt_u64("hold")?
            .unwrap_or(40_000_000)
            .clamp(1, 100_000_000);
        let at = p.opt_u64("at_instr")?;
        let down = self.place_input(at, Action::Button { code, down: true })?;
        let up = self.place_input(Some(down + hold), Action::Button { code, down: false })?;
        Ok(json!({"scheduled_at": down, "release_at": up}))
    }

    fn rpc_schedule(&mut self, p: &Params) -> RpcResult {
        let events = p
            .get("events")
            .and_then(Value::as_array)
            .ok_or_else(|| RpcError::bad_params("events must be an array"))?;
        let parsed = scenario::parse_scenario(&json!({
            "name": "schedule", "instructions": 1, "events": events,
        }))
        .map_err(RpcError::bad_params)?;
        let mut placed = 0;
        for event in parsed.events {
            match event.when {
                scenario::When::Instr(at) => {
                    self.place_input(Some(at), event.action)?;
                    placed += 1;
                }
                scenario::When::Frames(_) => {
                    return Err(RpcError::bad_params("input.schedule takes at_instr events"));
                }
            }
        }
        Ok(json!({"placed": placed}))
    }

    fn rpc_recorded(&mut self) -> RpcResult {
        self.with_runtime(|r| Ok(json!({"scenario": r.recorded_scenario()})))
    }

    /// `framebuffer.get {hash?, data?, source?}`: the frame; `hash: true` adds the SHA-256
    /// of its bytes, `data: false` omits them.
    fn rpc_framebuffer(&mut self, p: &Params) -> RpcResult {
        let hash = p.opt_bool("hash")?.unwrap_or(false);
        let data = p.opt_bool("data")?.unwrap_or(true);
        let intro = match p.opt_str("source")?.unwrap_or("current") {
            "current" => false,
            "intro" => true,
            _ => {
                return Err(RpcError::new(
                    code::BAD_PARAMS,
                    "source must be current or intro",
                ));
            }
        };
        self.with_runtime(|r| {
            let (revision, bytes) = if intro {
                r.intro_frame()
            } else {
                r.current_frame()
            }
            .map(|(revision, bytes)| (revision, bytes.to_vec()))
            .ok_or_else(|| RpcError::new(code::GUEST_FAULT, "no frame yet"))?;
            let mut frame = json!({
                "revision": revision, "width": 128, "height": 64,
                "format": "oled-1bpp-column-major",
                "note": "byte (7 - y/8) + 8*x, bit y%8",
            });
            if intro {
                frame["source"] = "intro".into();
            }
            if data {
                frame["data_b64"] = base64(&bytes).into();
            }
            if hash {
                frame["sha256"] = firmware::sha256_hex(&bytes).into();
            }
            Ok(frame)
        })
    }

    /// `leds.get`: the panel LEDs as the emulator holds them now, read without
    /// consuming them from the UI.
    fn rpc_leds(&mut self) -> RpcResult {
        self.with_runtime(|r| {
            let (led_revision, leds, rgb) = r.current_leds();
            Ok(json!({"led_revision": led_revision, "leds": leds, "rgb": rgb}))
        })
    }

    fn rpc_pcm_tap(&mut self, p: &Params) -> RpcResult {
        let action = p.opt_str("action")?.unwrap_or("report");
        self.with_runtime(|r| {
            if !r.can_capture_pcm() {
                return Err(RpcError::new(
                    code::AUDIO_UNAVAILABLE,
                    "no native audio session",
                ));
            }
            match action {
                "start" => {
                    r.observe_pcm(false);
                    Ok(json!({"started": true}))
                }
                "report" => {
                    r.sync_audio();
                    let tap = r
                        .pcm_tap()
                        .ok_or_else(|| RpcError::bad_params("pcm.tap was not started"))?;
                    Ok(json!({
                        "samples": tap.count, "seconds": tap.seconds(),
                        "rms": tap.rms(), "peak": tap.peak,
                        "nonzero": tap.nonzero, "non_finite": tap.non_finite,
                        "sha256": tap.sha256_hex(),
                        "window_rms": tap.window_rms,
                    }))
                }
                "capture" => {
                    let path = p.str("path")?;
                    r.sync_audio();
                    r.capture_pcm(Path::new(path))
                        .map(|()| json!({"capturing": path}))
                        .map_err(RpcError::io)
                }
                "capture_stop" => r
                    .stop_pcm_capture()
                    .map(|()| json!({"capturing": null}))
                    .map_err(RpcError::io),
                _ => Err(RpcError::bad_params(
                    "action is start, report, capture or capture_stop",
                )),
            }
        })
    }

    /// `cf.profile {enable?, core?}`: true starts the ColdFire profile of the core and clears it, false stops and clears, no `enable`
    /// reads the counters since the start (like `sharc.profile`). `core` is `"main"` (default) or `"peer"` (the second ColdFire of a
    /// two-CPU board; refused where the runtime has none). The cores are independent.
    fn rpc_cf_profile(&mut self, p: &Params) -> RpcResult {
        #[cfg(feature = "cf-profile")]
        {
            let enable = p.opt_bool("enable")?;
            let core = CfCore::parse(p.opt_str("core")?)?;
            if core == CfCore::Peer {
                return self.rpc_cf_profile_peer(enable);
            }
            let restarts = self.cf_profile_restarts;
            // Set before the runtime call: a stop always clears the flag, a start is kept until a runtime arms it.
            if let Some(on) = enable {
                self.cf_profile_wanted = on;
                self.cf_profile_restarts = 0;
            }
            self.with_runtime(|r| {
                if let Some(on) = enable {
                    r.set_cf_profile(on);
                    return Ok(json!({"enabled": on, "core": "main"}));
                }
                let mut v = r.cf_profile();
                v["core"] = "main".into();
                v["controller_cpu_ns"] = elektron_native_boot::thread_cpu_ns().into();
                v["restarts"] = restarts.into();
                Ok(v)
            })
        }
        #[cfg(not(feature = "cf-profile"))]
        {
            let _ = p;
            Err(RpcError::new(
                code::METHOD_NOT_FOUND,
                "built without cf-profile",
            ))
        }
    }

    /// The `core: "peer"` half of `cf.profile`.
    #[cfg(feature = "cf-profile")]
    fn rpc_cf_profile_peer(&mut self, enable: Option<bool>) -> RpcResult {
        let restarts = self.cf_profile_peer_restarts;
        let runtime = self.runtime.as_mut().ok_or_else(RpcError::no_firmware)?;
        require_peer(runtime.has_peer_cpu())?;
        if let Some(on) = enable {
            self.cf_profile_peer_wanted = on;
            self.cf_profile_peer_restarts = 0;
            runtime.set_peer_profile(on);
            return Ok(json!({"enabled": on, "core": "peer"}));
        }
        let mut v = runtime.peer_profile().ok_or_else(|| {
            RpcError::bad_params(
                "the peer profile is off: start it with cf.profile {enable: true, core: \"peer\"}",
            )
        })?;
        v["restarts"] = restarts.into();
        Ok(v)
    }

    /// `sharc.profile {enable?}`: DSP instruction counts as raw `dk.profile/1` counters (docs/CONTROL.md). `enable: true` starts (and clears) the
    /// counting, `enable: false` stops and clears it; no `enable` reads the cumulative counts. Only with the `sharc-profile` feature.
    fn rpc_sharc_profile(&mut self, p: &Params) -> RpcResult {
        #[cfg(feature = "sharc-profile")]
        {
            let enable = p.opt_bool("enable")?;
            let started = self.sharc_profile_base;
            let restarts = self.sharc_profile_restarts;
            if let Some(on) = enable {
                self.sharc_profile_wanted = on;
                self.sharc_profile_restarts = 0;
            }
            let mut now = None;
            let answer = self.with_runtime(|r| {
                let unavailable = |m: &str| RpcError::new(code::AUDIO_UNAVAILABLE, m);
                if let Some(on) = enable {
                    if !r.set_sharc_profile(on) {
                        return Err(unavailable("no DSP audio session"));
                    }
                    let frames = r.frames_sent();
                    now = r.worker_report().map(|w| {
                        let t = w.tiers.as_ref();
                        (
                            frames,
                            t.map_or(0, |t| t.icount),
                            t.map_or(0, |t| t.idle_skipped),
                        )
                    });
                    return Ok(json!({"enabled": on}));
                }
                let w = r
                    .worker_report()
                    .ok_or_else(|| unavailable("no DSP audio session"))?;
                let (Some(regions), Some(hist)) = (w.region_profile.as_ref(), w.pc_hist.as_ref())
                else {
                    return Err(unavailable(
                        "the DSP profile is off (call sharc.profile with enable: true)",
                    ));
                };
                let counts = crate::sharc_profile::SharcCounts {
                    blocks: r.frames_sent().saturating_sub(started.0),
                    icount: w
                        .tiers
                        .as_ref()
                        .map_or(0, |t| t.icount.saturating_sub(started.1)),
                    idle_skipped: w
                        .tiers
                        .as_ref()
                        .map_or(0, |t| t.idle_skipped.saturating_sub(started.2)),
                    regions: regions
                        .entries()
                        .map(|(pc, e)| (pc, e.fast.instructions, e.aot.instructions))
                        .collect(),
                    hist: hist.clone(),
                    engine: w.tiers.as_ref().map_or_else(Default::default, |t| {
                        crate::sharc_profile::EngineTiers {
                            fast: t.fast_insns,
                            block: t.block_instructions.saturating_sub(t.fast_insns),
                            interpreted: t.interpreted,
                            idle_skipped: t.idle_skipped,
                            traps: t.traps + t.block_traps,
                        }
                    }),
                };
                let mut v = crate::sharc_profile::profile_json(&counts);
                v["restarts"] = restarts.into();
                Ok(v)
            })?;
            if let Some(base) = now {
                self.sharc_profile_base = base;
            }
            Ok(answer)
        }
        #[cfg(not(feature = "sharc-profile"))]
        {
            let _ = p;
            Err(RpcError::new(
                code::METHOD_NOT_FOUND,
                "built without sharc-profile",
            ))
        }
    }

    /// `dsp.peek {addr, len}`: DSP memory bytes as a hex string (`??` where
    /// the engine does not know the byte), at most 64 KiB.
    fn rpc_dsp_peek(&mut self, p: &Params) -> RpcResult {
        let addr = u32::try_from(p.u64("addr")?)
            .map_err(|_| RpcError::bad_params("addr is a 32-bit byte address"))?;
        let len = usize::try_from(p.u64("len")?).unwrap_or(usize::MAX);
        if len == 0 || len > 65_536 {
            return Err(RpcError::bad_params("len is 1 to 65536"));
        }
        let bytes = self.with_runtime(|r| {
            r.peek_dsp(addr, len)
                .map_err(|e| RpcError::new(code::AUDIO_UNAVAILABLE, e))
        })?;
        let hex: String = bytes
            .iter()
            .map(|b| b.map_or("??".to_string(), |b| format!("{b:02x}")))
            .collect();
        let unknown = bytes.iter().filter(|b| b.is_none()).count();
        Ok(json!({"addr": addr, "len": len, "hex": hex, "unknown": unknown}))
    }

    /// `dsp.peek_word {addr}`: one exact 32-bit DSP word, including compact
    /// MMR addresses. Unknown/unmodeled words remain null; no byte alignment.
    fn rpc_dsp_peek_word(&mut self, p: &Params) -> RpcResult {
        let addr = u32::try_from(p.u64("addr")?)
            .map_err(|_| RpcError::bad_params("addr is a 32-bit DSP word address"))?;
        let value = self.with_runtime(|r| {
            r.peek_dsp_word(addr)
                .map_err(|e| RpcError::new(code::AUDIO_UNAVAILABLE, e))
        })?;
        Ok(json!({"addr": addr, "value": value}))
    }

    /// Actions apply to the active coupled DSP. Event kind names describe
    /// helper paths, including host peeks; they do not prove guest provenance.
    fn rpc_dsp_ddr_monitor(&mut self, p: &Params) -> RpcResult {
        use sharc_peer::ddr_monitor::{DdrMonitorCommand, DdrMonitorRange};
        let command = match p.opt_str("action")?.unwrap_or("status") {
            "status" => DdrMonitorCommand::Status,
            "clear" => DdrMonitorCommand::Clear,
            "disarm" => DdrMonitorCommand::Disarm,
            "arm" => {
                let address = |key| {
                    u32::try_from(p.u64(key)?).map_err(|_| {
                        RpcError::bad_params("start and end are 32-bit byte addresses")
                    })
                };
                DdrMonitorCommand::Arm(DdrMonitorRange {
                    start: address("start")?,
                    end: address("end")?,
                })
            }
            _ => {
                return Err(RpcError::bad_params(
                    "action is arm, status, clear or disarm",
                ));
            }
        };
        command.validate().map_err(RpcError::bad_params)?;
        let status = self.with_runtime(|r| {
            r.dsp_ddr_monitor(command)
                .map_err(|e| RpcError::new(code::AUDIO_UNAVAILABLE, e))
        })?;
        Ok(json!(status))
    }

    fn rpc_dsp_patch(&mut self, p: &Params) -> RpcResult {
        let text = match (p.opt_str("text")?, p.opt_str("file")?) {
            (Some(text), _) => text.to_string(),
            (None, Some(file)) => {
                std::fs::read_to_string(file).map_err(|e| RpcError::io(format!("{file}: {e}")))?
            }
            _ => return Err(RpcError::bad_params("dsp.patch needs text or file")),
        };
        let patch = DspPatch::parse(&text).map_err(RpcError::bad_params)?;
        if let (Some(base), Some(loaded)) = (&patch.base_sha256, &self.loaded)
            && *base != loaded.base_sha
            && !base.bytes().all(|b| b == b'0')
        {
            return Err(RpcError::new(
                code::FIRMWARE_REJECTED,
                "the patch's BASE is not the running firmware",
            ));
        }
        let started = Instant::now();
        let injected = self.with_runtime(|r| {
            r.inject_dsp_patch(patch)
                .map_err(|e| RpcError::new(code::AUDIO_UNAVAILABLE, e))
        })?;
        Ok(json!({"injected": injected, "seconds": started.elapsed().as_secs_f64()}))
    }

    fn rpc_restart(&mut self, p: &Params, reply: &RpcReply) -> Result<Option<Value>, RpcError> {
        let Some(loaded) = self.loaded.as_ref() else {
            return no_firmware();
        };
        // The card stays when the user chose it; a card built from the device's folder is built again from the folder as it is now
        // (a folder chosen in the Card panel applies here).
        let own = self.auto_card.as_ref().map(|(image, _)| image);
        let params = json!({
            "bytes": true, "force": true, "start": "auto", "restart": true,
            "auto_no": p.opt_bool("auto_no")?.unwrap_or(false),
            "card": loaded.card.as_ref().filter(|c| Some(*c) != own).map(|c| c.display().to_string()),
        });
        let current = loaded.current.clone();
        self.firmware_load(&Params(&params), current, reply)
    }

    fn rpc_firmware_load(
        &mut self,
        p: &Params,
        reply: &RpcReply,
    ) -> Result<Option<Value>, RpcError> {
        let path = p.str("syx")?;
        let bytes = std::fs::read(path).map_err(|e| RpcError::io(format!("{path}: {e}")))?;
        if let Some(expected) = p.opt_str("source_sha256")?
            && firmware::sha256_hex(&bytes) != expected
        {
            return Err(RpcError::new(
                code::FIRMWARE_REJECTED,
                "the selected firmware differs from the saved session",
            ));
        }
        self.firmware_load(p, bytes, reply)
    }

    /// `firmware.load`: decide how to get from the running firmware to `bytes`
    /// (see the design's "Firmware injection"), do it, and report.
    /// Loads firmware. The load reads the DSP choice from `self.dsp`, so a `dsp` parameter is applied first and put back when the
    /// load fails: a rejected image must not change the choice of the running firmware.
    fn firmware_load(
        &mut self,
        p: &Params,
        bytes: Vec<u8>,
        reply: &RpcReply,
    ) -> Result<Option<Value>, RpcError> {
        let before = self.dsp;
        let result = self.firmware_load_inner(p, bytes, reply);
        if result.is_err() {
            self.dsp = before;
        } else {
            self.flash_boot = None;
        }
        result
    }

    fn firmware_load_inner(
        &mut self,
        p: &Params,
        mut bytes: Vec<u8>,
        reply: &RpcReply,
    ) -> Result<Option<Value>, RpcError> {
        let rejected = |m: String| RpcError::new(code::FIRMWARE_REJECTED, m);
        if self.job.is_some() || self.patch_job.is_some() {
            return Err(RpcError::new(
                code::BUSY,
                "a job is running; wait for it before loading firmware",
            ));
        }
        if bytes.len() > MAX_SYX {
            return Err(rejected("firmware image exceeds 32 MiB".into()));
        }
        // What the running firmware wrote (a pending debounce) goes to its own device's folder before the next load switches the
        // mirror to the folder of the device it loads.
        self.mirror_flush();
        self.next_auto = None;
        let started = Instant::now();
        let start = p.opt_str("start")?.unwrap_or("auto");
        if !matches!(start, "auto" | "snapshot" | "cold") {
            return Err(RpcError::bad_params("start is auto, snapshot or cold"));
        }
        let initial_buttons = parse_initial_buttons(p.get("initial_buttons"))?;
        let force = p.opt_bool("force")?.unwrap_or(false);
        self.want_auto_no = p.opt_bool("auto_no")?.unwrap_or(false);
        let mut base_param = p.opt_str("base_sha256")?.map(str::to_ascii_lowercase);
        // `runtime`: patch the stock image with the device's patch set here (cached); a patched input is left as it is.
        let runtime_requested = p.opt_bool("runtime")?.unwrap_or(false);
        let patch_set = p.opt_str("patch_set")?;
        if patch_set.is_some() && !runtime_requested {
            return Err(RpcError::bad_params("patch_set needs runtime: true"));
        }
        // `replace`: load as the first firmware (nothing of the running one is reused, and a different device is fine): the webview's
        // Open and Reload. Without it the image is a variant of the running one (injection).
        let replace = p.opt_bool("replace")?.unwrap_or(false);
        let restart = p.opt_bool("restart")?.unwrap_or(false);
        // The image's device decides which of the caller's preferences apply (the UI sends its own unconditionally).
        let offers = LoadOffers::of(&bytes);
        let mut dsp_note = None;
        // `dsp`: the DSP choice of this load and the loads after it (true when the controller started without `--no-dsp`).
        if let Some(dsp) = p.opt_bool("dsp")? {
            if !offers.dsp_choice {
                dsp_note = Some(json!({
                    "requested": dsp, "in_force": self.dsp, "applied": false,
                    "reason": "device has no DSP choice",
                }));
            } else if dsp != self.dsp && !replace {
                return Err(RpcError::bad_params(
                    "dsp changes with replace: true (a load that starts the firmware over)",
                ));
            } else {
                self.dsp = dsp;
            }
        }
        let mut stock_base: Option<Vec<u8>> = None;
        let mut runtime_report = None;
        let runtime_requested = if runtime_requested && !offers.runtime {
            runtime_report = Some(json!({
                "patched": false,
                "skipped": "device has no digikit runtime",
                "reason": "runtime: skipped (device has no digikit runtime)",
            }));
            false
        } else {
            runtime_requested
        };
        if runtime_requested {
            let set = patch_set.unwrap_or("emulator");
            let started = Instant::now();
            let patch_error = |m: String| rejected(format!("runtime patch: {m}"));
            let root = runtime_patch::find_root(self.repo_root.as_deref()).map_err(&patch_error)?;
            match runtime_patch::prepare(&root, self.runtime_cache_dir.as_deref(), &bytes, set)
                .map_err(&patch_error)?
            {
                runtime_patch::Outcome::AlreadyPatched => {
                    runtime_report =
                        Some(json!({"patched": false, "reason": "the input has a patch record"}));
                }
                runtime_patch::Outcome::Patched(patched) => {
                    runtime_report = Some(json!({
                        "patched": true, "set": patched.set, "cache_hit": patched.cache_hit,
                        "has_runtime": patched.image_id.is_some(),
                        "image_id": patched.image_id.map(|id| patchkit::error::hex(&id)),
                        "modules": patched.modules, "base_sha256": patched.base_sha256,
                        "cache_file": patched.cache_file.display().to_string(),
                        "seconds": started.elapsed().as_secs_f64(),
                    }));
                    base_param.get_or_insert_with(|| patched.base_sha256.clone());
                    stock_base = Some(std::mem::replace(&mut bytes, patched.syx));
                }
            }
        }
        let card_param = p.opt_str("card")?.map(PathBuf::from);
        let patch = match p.opt_str("dsp_patch")? {
            Some(file) => {
                let text = std::fs::read_to_string(file)
                    .map_err(|e| RpcError::io(format!("{file}: {e}")))?;
                Some(DspPatch::parse(&text).map_err(RpcError::bad_params)?)
            }
            None => None,
        };
        let new = Analysis::of(&bytes).map_err(&rejected)?;
        if let Some(expected) = p.opt_str("image_sha256")?
            && new.sha256 != expected
        {
            return Err(rejected(
                "the patched image differs from the saved session".into(),
            ));
        }
        if let Some(patch) = &patch
            && let Some(base) = &patch.base_sha256
            && *base != new.sha256
            && !base.bytes().all(|b| b == b'0')
        {
            return Err(rejected(format!(
                "dsp_patch BASE {base} is not this .syx ({})",
                new.sha256
            )));
        }
        let mut report = json!({
            "syx_sha256": new.sha256, "start_requested": start,
            "main_changed": false, "sections_changed": [],
            "dsp": null, "audio": false, "cache_hit": false, "snapshot_ok": false,
        });
        if let Some(note) = dsp_note {
            report["dsp_choice"] = note;
        }
        if let Some(error) = offers.registry_error {
            report["offers_error"] = json!(error);
        }
        // Fields a caller that loads on behalf of another method (`dev.reload`) adds to the report, the cold boot's included.
        if let Some(extra) = p.get("report_extra").and_then(Value::as_object) {
            for (key, value) in extra {
                if key != "runtime" {
                    report[key.as_str()] = value.clone();
                }
            }
        }
        let kept = if restart {
            self.loaded
                .as_ref()
                .filter(|l| l.current == bytes)
                .and_then(|l| l.runtime_info.clone())
        } else {
            None
        };
        if let Some(r) = load_runtime_report(runtime_report, kept) {
            report["runtime"] = r;
        }

        // Running firmware to compare with.
        if self.loaded.is_some() {
            let loaded = self.loaded.as_mut().expect("loaded");
            loaded.ensure_analysis().map_err(&rejected)?;
        }
        if let Some(buttons) = &initial_buttons {
            let base = base_param
                .as_deref()
                .or_else(|| {
                    (!replace)
                        .then(|| self.loaded.as_ref().map(|l| l.base_sha.as_str()))
                        .flatten()
                })
                .unwrap_or(&new.sha256);
            let stock_main = !replace
                && self
                    .loaded
                    .as_ref()
                    .and_then(|l| l.base_analysis.as_ref())
                    .is_some_and(|a| a.main_sha256() == new.main_sha256());
            if base == new.sha256 || stock_main || !cfg!(feature = "sharc") {
                return Err(RpcError::bad_params(
                    "initial_buttons requires a patched coupled cold boot",
                ));
            }
            if !self
                .audio_for_base(base)
                .or_else(|| self.audio.clone())
                .is_some_and(|a| !a.zero)
            {
                return Err(RpcError::bad_params(
                    "initial_buttons requires configured coupled audio",
                ));
            }
            let registry = plusdrive_format::device_profile::Registry::load()
                .map_err(|e| rejected(e.to_string()))?;
            let (device, _) = registry
                .identify(base)
                .map_err(|e| rejected(e.to_string()))?;
            let panel = device
                .panel
                .as_ref()
                .ok_or_else(|| RpcError::bad_params("initial_buttons requires a panel profile"))?;
            validate_initial_buttons(panel, buttons)?;
        }
        if replace {
            // As `ui_load` always did: forget the running firmware, its card job and its audio setup.
            self.cancel_card();
            self.audio = if self.dsp {
                self.audio_for_base(base_param.as_deref().unwrap_or(&new.sha256))
            } else {
                None
            };
            self.card_last = json!({"state": "idle"});
            self.read_error = None;
            self.runtime = None;
            self.loaded = None;
        }
        let have_runtime = self.runtime.is_some() && self.loaded.is_some();
        if let (Some(base), Some(loaded)) = (&base_param, &self.loaded)
            && have_runtime
            && *base != loaded.base_sha
        {
            return Err(rejected(format!(
                "base_sha256 {base} is not the running firmware's base {}",
                loaded.base_sha
            )));
        }

        let job_started = if !have_runtime {
            // First load: stock when the file is a known one (or base_sha256
            // names itself), otherwise a patched build of `base_sha256`.
            let base_sha = base_param.clone().unwrap_or_else(|| new.sha256.clone());
            if base_sha != new.sha256 && stock_base.is_none() {
                let audio = self
                    .audio_for_base(&base_sha)
                    .or_else(|| self.audio.clone());
                stock_base =
                    first_coupled_stock_base(audio.as_ref(), &base_sha).map_err(&rejected)?;
            }
            let card = card_param
                .clone()
                .or_else(|| self.default_card(&bytes, stock_base.as_deref()));
            // A generic stock ready snapshot contains its own card overlay
            // and card-dependent RAM. A private card needs a ready state
            // built for its own image and checkpoint, even on stock MAIN.
            let private = card
                .as_deref()
                .is_some_and(|image| cards::private_card(image).is_some());
            if base_sha == new.sha256 && !private {
                self.load_stock(bytes, card, new, &mut report, start)?
            } else {
                self.load_patched(
                    bytes,
                    card,
                    new,
                    base_sha,
                    stock_base,
                    &mut report,
                    start,
                    initial_buttons.as_deref(),
                    reply,
                )?
            }
        } else {
            let loaded = self.loaded.as_ref().expect("loaded");
            let running = loaded.current_analysis.clone().expect("analysis");
            let base_analysis = loaded.base_analysis.clone();
            let base_bytes = loaded.base.clone();
            let base_sha = loaded.base_sha.clone();
            let changed = running.changed_sections(&new);
            report["sections_changed"] = json!(changed);
            let main_changed = changed.contains(&new.roles.main);
            report["main_changed"] = main_changed.into();
            if !main_changed && !force {
                if initial_buttons.is_some() {
                    return Err(RpcError::bad_params(
                        "initial_buttons cannot be applied to a hot load",
                    ));
                }
                self.load_hot(bytes, new, running, &mut report)?
            } else {
                // not for a hot load: it keeps the running card
                let card = card_param.or_else(|| self.default_card(&bytes, base_bytes.as_deref()));
                let stock_main = base_analysis
                    .as_ref()
                    .is_some_and(|b| b.main_sha256() == new.main_sha256());
                match base_bytes {
                    Some(base_bytes) if stock_main => self.load_stock_over(
                        base_bytes,
                        bytes,
                        card,
                        new,
                        base_analysis,
                        &mut report,
                        start,
                    )?,
                    base_bytes => self.load_patched(
                        bytes,
                        card,
                        new,
                        base_sha,
                        base_bytes,
                        &mut report,
                        start,
                        initial_buttons.as_deref(),
                        reply,
                    )?,
                }
            }
        };
        // A patch file on top of the .syx.
        if let Some(patch) = patch
            && !job_started
        {
            let ops = patch.ops.len();
            let injected = self
                .runtime
                .as_mut()
                .ok_or_else(RpcError::no_firmware)?
                .inject_dsp_patch(patch)
                .map_err(|e| RpcError::new(code::AUDIO_UNAVAILABLE, e))?;
            report["dsp_patch_file"] = json!({"ops": ops, "injected": injected});
            if report["start_used"] == "none" {
                report["start_used"] = "hot-dsp".into();
            }
        }
        if job_started {
            // The cold boot answers when it is ready.
            return Ok(None);
        }
        self.want_auto_no = false;
        report["seconds"] = started.elapsed().as_secs_f64().into();
        self.emit(
            "firmware.loaded",
            json!({"ok": true, "start_used": report["start_used"]}),
        );
        Ok(Some(report))
    }

    /// First load of a known firmware, as the webview does it.
    fn load_stock(
        &mut self,
        bytes: Vec<u8>,
        card: Option<PathBuf>,
        new: Analysis,
        report: &mut Value,
        start: &str,
    ) -> Result<bool, RpcError> {
        // A firmware with a DSP restores a ready snapshot (it holds the DSP state); one
        // without a DSP has none and boots cold. The roles come from the registry, or from the stock
        // base a patch record names, so a patched image answers as its base does.
        if start == "cold" && new.roles.dsp.is_some() {
            return Err(RpcError::bad_params(
                "start cold needs a patched MAIN; a stock firmware restores its snapshot",
            ));
        }
        let (runtime, error) = runtime_from(
            &bytes,
            card.clone(),
            self.audio.as_ref(),
            self.host_playback,
            self.card_synced(card.as_deref()),
        )
        .map_err(|e| RpcError::new(code::FIRMWARE_REJECTED, e))?;
        report["audio"] = runtime.has_audio().into();
        report["snapshot_ok"] = (runtime.has_audio() || runtime.is_zero()).into();
        report["start_used"] = if runtime.has_audio() || runtime.is_zero() {
            "snapshot"
        } else {
            "cold"
        }
        .into();
        self.adopt_card_folder(card.as_ref());
        let mut loaded = Loaded::stock(bytes, card);
        if let Some(set) = report
            .get("runtime")
            .filter(|r| r["patched"] == true && r["set"].is_string())
        {
            loaded.runtime_info = Some(set.clone());
        }
        loaded.base_analysis = Some(new.clone());
        loaded.current_analysis = Some(new);
        self.loaded = Some(loaded);
        self.install(runtime, error);
        self.session = self.session.max(1);
        self.emit("session.changed", json!({"reason": "firmware.load"}));
        Ok(false)
    }

    /// The running firmware has the same MAIN as `new` or `new`'s MAIN is the
    /// base's: rebuild from the base (snapshot restore with audio) and
    /// re-apply the DSP difference.
    fn load_stock_over(
        &mut self,
        base_bytes: Vec<u8>,
        bytes: Vec<u8>,
        card: Option<PathBuf>,
        new: Analysis,
        base_analysis: Option<Analysis>,
        report: &mut Value,
        start: &str,
    ) -> Result<bool, RpcError> {
        if start == "cold" && new.roles.dsp.is_some() {
            return Err(RpcError::bad_params(
                "start cold is for a patched MAIN; this MAIN is the base's",
            ));
        }
        let (runtime, error) = runtime_from(
            &base_bytes,
            card.clone(),
            self.audio.as_ref(),
            self.host_playback,
            self.card_synced(card.as_deref()),
        )
        .map_err(|e| RpcError::new(code::FIRMWARE_REJECTED, e))?;
        report["audio"] = runtime.has_audio().into();
        report["snapshot_ok"] = (runtime.has_audio() || runtime.is_zero()).into();
        report["start_used"] = if runtime.has_audio() || runtime.is_zero() {
            "snapshot"
        } else {
            "cold"
        }
        .into();
        let base_sha = firmware::sha256_hex(&base_bytes);
        self.adopt_card_folder(card.as_ref());
        self.loaded = Some(Loaded {
            base: Some(base_bytes),
            base_sha,
            runtime_info: installed_runtime_info(&bytes, report),
            current: bytes.clone(),
            card,
            base_analysis: base_analysis.clone(),
            current_analysis: Some(new.clone()),
        });
        self.install(runtime, error);
        self.emit("session.changed", json!({"reason": "firmware.load"}));
        // DSP words that differ from the base.
        if let (Some(base), Some(new_dsp)) = (base_analysis.and_then(|b| b.dsp), new.dsp)
            && base != new_dsp
        {
            let diff = firmware::dsp_diff(&base, &new_dsp)
                .map_err(|e| RpcError::new(code::FIRMWARE_REJECTED, e))?;
            report["dsp"] = self.inject_diff(diff)?;
        }
        Ok(false)
    }

    /// MAIN is the same: no restart; hot-inject the DSP words that changed.
    fn load_hot(
        &mut self,
        bytes: Vec<u8>,
        new: Analysis,
        running: Analysis,
        report: &mut Value,
    ) -> Result<bool, RpcError> {
        let dsp_changed = running
            .changed_sections(&new)
            .iter()
            .any(|id| Some(*id) == new.roles.dsp);
        report["start_used"] = "none".into();
        if dsp_changed {
            let has_audio = self.runtime.as_ref().is_some_and(Runtime::has_audio);
            report["audio"] = has_audio.into();
            match (has_audio, &running.dsp, &new.dsp) {
                (true, Some(old), Some(new_dsp)) => {
                    let diff = firmware::dsp_diff(old, new_dsp)
                        .map_err(|e| RpcError::new(code::FIRMWARE_REJECTED, e))?;
                    report["dsp"] = self.inject_diff(diff)?;
                    report["start_used"] = "hot-dsp".into();
                }
                (false, ..) => {
                    report["dsp"] = json!({"applied": false, "reason": "no DSP audio session"});
                }
                _ => {
                    return Err(RpcError::new(
                        code::FIRMWARE_REJECTED,
                        "the firmware has no DSP section to diff",
                    ));
                }
            }
        } else {
            report["audio"] = self.runtime.as_ref().is_some_and(Runtime::has_audio).into();
        }
        if let Some(loaded) = self.loaded.as_mut() {
            if loaded.current != bytes {
                self.flash_boot = None;
            }
            loaded.runtime_info = installed_runtime_info(&bytes, report);
            loaded.current = bytes;
            loaded.current_analysis = Some(new);
        }
        Ok(false)
    }

    fn inject_diff(&mut self, diff: firmware::DspDiff) -> Result<Value, RpcError> {
        let (changed, dropped, ranges) = (diff.changed_bytes, diff.dropped_bytes, diff.ranges);
        let injected = if diff.patch.ops.is_empty() {
            json!({"ops": 0})
        } else {
            self.runtime
                .as_mut()
                .ok_or_else(RpcError::no_firmware)?
                .inject_dsp_patch(diff.patch)
                .map_err(|e| RpcError::new(code::AUDIO_UNAVAILABLE, e))?
        };
        Ok(json!({
            "applied": true, "changed_bytes": changed, "ranges": ranges,
            "dropped_bytes": dropped, "injected": injected,
        }))
    }

    /// A MAIN the profile does not know: boot the patched build of
    /// `base_sha` (ColdFire only), from the snapshot cache when there is one
    /// and otherwise cold, saving the cache once it is ready.
    #[allow(clippy::too_many_arguments)]
    fn load_patched(
        &mut self,
        bytes: Vec<u8>,
        card: Option<PathBuf>,
        new: Analysis,
        base_sha: String,
        base_bytes: Option<Vec<u8>>,
        report: &mut Value,
        start: &str,
        initial_buttons: Option<&[(u8, bool)]>,
        reply: &RpcReply,
    ) -> Result<bool, RpcError> {
        if self.reset_overlay.is_none() && self.reset_ram.is_none() {
            self.boot_resets = 0;
        }
        let rejected = |m: String| RpcError::new(code::FIRMWARE_REJECTED, m);
        let main_sha = new
            .main_sha256()
            .ok_or_else(|| rejected("the firmware has no MAIN section".into()))?
            .to_string();
        // The ColdFire-only ready state holds the runtime's picture of the card (its store header and table), so it belongs to
        // the card it booted on: a state restored onto another card would write that picture back.
        let card_key = card_snapshot_key(
            card.as_deref(),
            std::env::var_os("DIGI_COLD_RELAX_FS").is_some(),
        );
        let zero = self.audio.as_ref().is_some_and(|audio| audio.zero);
        let mode = if zero { "-zero" } else { "" };
        let cache = self
            .snapshot_root()
            .join(format!("{main_sha}{card_key}{mode}.snap"));
        // With coupled audio inputs for the base: boot the ColdFire and the
        // DSP together (or restore the cached pair).
        match self.load_patched_coupled(
            &bytes,
            &card,
            &new,
            &base_sha,
            &base_bytes,
            report,
            start,
            initial_buttons,
            reply,
        )? {
            #[cfg(feature = "sharc")]
            CoupledLoad::Done => return Ok(false),
            #[cfg(feature = "sharc")]
            CoupledLoad::Started => return Ok(true),
            CoupledLoad::Unavailable(why) => {
                if initial_buttons.is_some() {
                    return Err(rejected(format!(
                        "initial_buttons needs coupled cold boot: {why}"
                    )));
                }
                report["coupled_note"] = why.into();
            }
        }
        // A soft reset's private card/RAM state must neither restore nor replace the
        // initial-load cache for this MAIN. Keep it until installation succeeds.
        let resetting = self.reset_overlay.is_some() || self.reset_ram.is_some();
        let cache = (!resetting).then_some(cache);
        let (mut card_obj, error) = card_for(card.clone()).map_err(&rejected)?;
        if let Some(sectors) = &self.reset_overlay {
            apply_overlay_sectors(card_obj.get_or_insert_with(Card::default), sectors)
                .map_err(&rejected)?;
        }
        let used_card = saved_overlay_applied(card_obj.as_ref(), self.card_synced(card.as_deref()));
        let playback = self
            .audio
            .as_ref()
            .map_or(self.host_playback, |audio| audio.playback);
        let mut runtime =
            Runtime::new_patched(&bytes, card_obj, &base_sha, playback).map_err(&rejected)?;
        if zero {
            runtime.enable_zero_dsp_timing().map_err(&rejected)?;
        }
        if resetting || used_card || std::env::var_os("DIGI_COLD_RELAX_FS").is_some() {
            // A used card may skip the boot-time filesystem check, as on the coupled reset path.
            runtime.relax_fs_check();
        }
        if let Some(ram) = &self.reset_ram {
            let registry = plusdrive_format::device_profile::Registry::load()
                .map_err(|e| rejected(e.to_string()))?;
            let (device, _) = registry
                .identify(&base_sha)
                .map_err(|e| rejected(e.to_string()))?;
            let (base, size) = device
                .keep_ram
                .ok_or_else(|| rejected("soft reset RAM has no device keep range".into()))?;
            if ram.len() != size as usize || ram.len() % 4 != 0 {
                return Err(rejected(
                    "soft reset RAM does not match the device keep range".into(),
                ));
            }
            runtime.poke_ram(base, ram).map_err(&rejected)?;
        }
        // A ready snapshot holds no running peer CPU, and its key (MAIN, card) does not name the peer mode: one saved in
        // the responder mode, or by an earlier build, would restore a MAIN that already handed its peer program over, and the
        // peer would never start (0.00x for ever). A running peer boots cold; the responder (DSP off) keeps the cache.
        let cache = cache.filter(|_| boot_cache_applies(self.dsp, runtime.has_peer_cpu()));
        let cache_hit = start != "cold" && cache.as_ref().is_some_and(|p| p.is_file());
        if cache_hit && let Some(path) = &cache {
            SnapshotStore::used(path);
        }
        if let Some(path) = &cache {
            report["cache_dir"] = path.display().to_string().into();
        }
        report["audio"] = false.into();
        report["dsp"] = json!({
            "applied": false,
            "reason": "a patched MAIN boots the ColdFire side only; DSP state cannot be rebuilt",
        });
        let mut boot_job = false;
        if cache_hit {
            match std::fs::read(cache.as_ref().expect("cache hit"))
                .map_err(|e| e.to_string())
                .and_then(|data| runtime.restore_state(&data))
            {
                Ok(()) => {
                    report["start_used"] = "snapshot-cache".into();
                    report["cache_hit"] = true.into();
                    report["snapshot_ok"] = true.into();
                }
                Err(e) => {
                    if start == "snapshot" {
                        return Err(rejected(format!("cached snapshot unusable: {e}")));
                    }
                    // A fresh emulator for the cold start: a failed restore
                    // may have changed the state.
                    let (card_obj, new_error) = card_for(card.clone()).map_err(&rejected)?;
                    runtime = Runtime::new_patched(&bytes, card_obj, &base_sha, playback)
                        .map_err(&rejected)?;
                    if zero {
                        runtime.enable_zero_dsp_timing().map_err(&rejected)?;
                    }
                    report["cache_note"] = format!("cached snapshot unusable: {e}").into();
                    boot_job = true;
                    let _ = new_error;
                }
            }
        } else if start == "snapshot" {
            return Err(rejected(format!(
                "no cached snapshot for this MAIN ({}); start snapshot never boots cold",
                cache
                    .as_ref()
                    .map_or_else(|| "soft reset".into(), |p| p.display().to_string())
            )));
        } else {
            boot_job = true;
        }
        if boot_job {
            report["start_used"] = "cold".into();
        }
        self.loaded = Some(Loaded {
            base: base_bytes,
            base_sha,
            runtime_info: installed_runtime_info(&bytes, report),
            current: bytes,
            card,
            base_analysis: None,
            current_analysis: Some(new),
        });
        self.install(runtime, error);
        self.reset_overlay = None;
        self.reset_ram = None;
        self.session = self.session.max(1);
        self.emit("session.changed", json!({"reason": "firmware.load"}));
        if boot_job {
            let partial = report.clone();
            self.start_job(
                JobKind::Boot {
                    cache,
                    limit: BOOT_LIMIT,
                },
                reply,
                None,
                partial,
                "firmware.load",
            )?;
            return Ok(true);
        }
        Ok(false)
    }
}

/// Bytes from a hex string (no separators; an even number of digits).
fn decode_hex(text: &str) -> Result<Vec<u8>, String> {
    if !text.len().is_multiple_of(2) || !text.is_ascii() {
        return Err("hex is an even number of hex digits".into());
    }
    (0..text.len())
        .step_by(2)
        .map(|i| {
            u8::from_str_radix(&text[i..i + 2], 16).map_err(|_| format!("hex: bad digits at {i}"))
        })
        .collect()
}

// ----- patched MAIN with DSP audio: the coupled cold boot ---------------------

/// What `load_patched_coupled` did.
enum CoupledLoad {
    /// Installed now (a cached ready pair).
    #[cfg(feature = "sharc")]
    Done,
    /// A worker is cold booting; the reply comes when it is ready.
    #[cfg(feature = "sharc")]
    Started,
    /// No coupled inputs for this base; the ColdFire-only path takes over.
    Unavailable(String),
}

/// Everything `install_patched_audio` needs once the ready pair exists.
struct PatchInstall {
    initial_buttons: Option<InitialButtons>,
    bytes: Vec<u8>,
    card: Option<PathBuf>,
    new: Analysis,
    base_sha: String,
    base_bytes: Option<Vec<u8>>,
    /// The launch options with the snapshot and DSP state of this MAIN.
    audio: AudioOptions,
    report: Value,
    /// The cold boot ran with the DSP patch already applied: the saved DSP state has it.
    dsp_in_boot: bool,
}

/// What a finished coupled cold boot reports.
struct PatchBooted {
    icount: u64,
    frames: usize,
    wall_seconds: f64,
    dsp_start_seconds: f64,
}

const PHASE_DSP: u8 = 0;
const PHASE_COLDFIRE: u8 = 1;
#[cfg(feature = "sharc")]
const PHASE_STARTING: u8 = 2;

struct PatchJob {
    done: mpsc::Receiver<Result<PatchBooted, String>>,
    cancel: Arc<AtomicBool>,
    reply: RpcReply,
    started: Instant,
    /// Instruction count of the running boot, stored by the worker's progress callback.
    /// It restarts at 0 when a soft reset reboots the job, so a client counts any change as progress.
    progress: Arc<AtomicU64>,
    /// Estimated boot fraction 0..1 (`f64` bits), stored with `progress`.
    fraction: Arc<AtomicU64>,
    /// The boot phase: `PHASE_DSP`, `PHASE_COLDFIRE`, or `PHASE_STARTING` before the first callback.
    phase: Arc<AtomicU8>,
    install: PatchInstall,
    flash_boot: Option<FlashBoot>,
    /// The card writes of a boot that ended in a soft reset (see `digi_coupled::cold::SOFT_RESET`).
    reset_out: Arc<Mutex<Option<Vec<emmc_card::CardOverlaySector>>>>,
    /// The kept RAM range of a boot that ended in a soft reset (see `digi_coupled::cold::KeepRam`).
    keep_out: Arc<Mutex<Option<Vec<u8>>>>,
}

/// The identity of a card for snapshot keys: its content id, its length and the SHA-256 of its saved overlay (`overlay.bin`, "-"
/// without one). `None` when the card file's metadata cannot be read.
/// The content id is the text of `card.key` next to the image. The card builder writes it (`tests/regression/runtime/card-cache.ts`):
/// it is derived from the inputs that make the card, so the same card in two worktrees gives the same key without hashing its bytes.
/// A card without `card.key` (a desktop card, a custom image) falls back to its path and mtime with a `p:` prefix. Such an entry
/// never matches in another worktree: it can miss, never restore a wrong state.
fn card_identity(card: &Path) -> Option<String> {
    use sha2::{Digest, Sha256};
    let meta = std::fs::metadata(card).ok()?;
    let overlay = std::fs::read(overlay_path(card))
        .map_or_else(|_| "-".to_string(), |b| format!("{:x}", Sha256::digest(&b)));
    let content = match std::fs::read_to_string(card.with_file_name("card.key")) {
        Ok(id) if !id.trim().is_empty() => format!("k:{}", id.trim()),
        _ => {
            let modified = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map_or(0, |d| d.as_secs());
            format!("p:{}:{modified}", card.display())
        }
    };
    let private = cards::private_card(card).map_or("", |used| {
        if used {
            ":session-used"
        } else {
            ":session-fresh"
        }
    });
    Some(format!("{content}:{}:{overlay}{private}", meta.len()))
}

/// A staging dir name inside the snapshot root for the cold boot of `stem`: unique per process and call.
#[cfg_attr(not(feature = "sharc"), allow(dead_code))]
fn pair_staging_name(stem: &str) -> String {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos());
    format!(
        ".tmp-{stem}-{}-{nanos:x}-{}",
        std::process::id(),
        SEQ.fetch_add(1, Ordering::Relaxed)
    )
}

/// Publish the staged ready pair `tmp` as `pair` with one directory rename, so a reader never sees a `.dsp` of one boot with a
/// `.snap` of another. When `pair` already holds a snapshot, the first writer wins: `tmp` is removed and this gives `Ok(false)`.
/// A `pair` dir without a snapshot is an incomplete leftover: it is removed and the rename is tried once more.
/// On an error `tmp` is removed too.
#[cfg_attr(not(feature = "sharc"), allow(dead_code))]
fn publish_pair(tmp: &Path, pair: &Path) -> std::io::Result<bool> {
    let mut retried = false;
    loop {
        match std::fs::rename(tmp, pair) {
            Ok(()) => return Ok(true),
            Err(_) if pair.join("digi-audio-m5.snap").is_file() => {
                let _ = std::fs::remove_dir_all(tmp);
                return Ok(false);
            }
            Err(e) if retried => {
                let _ = std::fs::remove_dir_all(tmp);
                return Err(e);
            }
            Err(_) => {
                retried = true;
                let _ = std::fs::remove_dir_all(pair);
            }
        }
    }
}

/// The file name suffix of a ColdFire-only ready state for `card` (empty without a card): the card file's identity and its saved
/// overlay, and the readiness contract the boot ran with.
fn card_snapshot_key(card: Option<&Path>, relax_fs: bool) -> String {
    use sha2::{Digest, Sha256};
    let Some(card) = card else {
        return String::new();
    };
    let mut hash = Sha256::new();
    if let Some(identity) = card_identity(card) {
        hash.update(format!("{identity}:{relax_fs}").as_bytes());
    }
    format!("-{:x}", hash.finalize())[..17].to_string()
}

/// The file name stem of the ready pair of a (MAIN, DSP inputs, card): the
/// SHA-256 of the MAIN digest, of the DSP image and selected startup state, and
/// of the card file's identity and its saved overlay.
#[cfg(feature = "sharc")]
fn patched_pair_key(
    main_sha: &str,
    image: &Path,
    cold_state: &Path,
    card: Option<&Path>,
    extra: &[u8],
    deliver_exceptions: bool,
    initial_buttons: &[(u8, bool)],
) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    let mut hash = Sha256::new();
    hash.update(main_sha.as_bytes());
    // what else the cold boot started from: the DSP section it ran with, the card writes of a soft reset
    hash.update(extra);
    // False retains the existing key. A guest-handler boot must not reuse a fatal-exception boot's pair.
    if deliver_exceptions {
        hash.update(b"deliver-exceptions:");
    }
    if !initial_buttons.is_empty() {
        hash.update(b"initial-buttons:");
        hash.update((initial_buttons.len() as u32).to_be_bytes());
        for &(code, down) in initial_buttons {
            hash.update([code, u8::from(down)]);
        }
    }
    for path in [image, cold_state] {
        let data = std::fs::read(path).map_err(|e| format!("{}: {e}", path.display()))?;
        hash.update(Sha256::digest(&data));
    }
    if let Some(card) = card {
        let identity = card_identity(card)
            .ok_or_else(|| format!("{}: cannot read card metadata", card.display()))?;
        hash.update(identity.as_bytes());
    }
    let key = format!("{:x}", hash.finalize());
    Ok(format!(
        "{}-{}",
        &main_sha[..16.min(main_sha.len())],
        &key[..16]
    ))
}

impl Actor {
    /// A patched MAIN with DSP audio. The ColdFire boots from the patched
    /// bytes with its DSP initialized before ColdFire startup. The ready pair
    /// is cached under `<snapshot root>/<MAIN>-<key>/`.
    #[cfg(feature = "sharc")]
    #[allow(clippy::too_many_arguments)]
    fn load_patched_coupled(
        &mut self,
        bytes: &[u8],
        card: &Option<PathBuf>,
        new: &Analysis,
        base_sha: &str,
        base_bytes: &Option<Vec<u8>>,
        report: &mut Value,
        start: &str,
        initial_buttons: Option<&[(u8, bool)]>,
        reply: &RpcReply,
    ) -> Result<CoupledLoad, RpcError> {
        let rejected = |m: String| RpcError::new(code::FIRMWARE_REJECTED, m);
        let Some(mut audio) = self.audio_for_base(base_sha).or_else(|| self.audio.clone()) else {
            return Ok(CoupledLoad::Unavailable("no coupled audio inputs".into()));
        };
        let unavailable = |why: String| Ok(CoupledLoad::Unavailable(why));
        let image = match std::fs::canonicalize(&audio.image) {
            Ok(image) => image,
            Err(e) => return unavailable(format!("DSP image {}: {e}", audio.image.display())),
        };
        let dir = image.parent().unwrap_or(Path::new(".")).to_path_buf();
        let cold_idle = dir.join("cold-idle.dsp");
        // The ready inputs must be the base's: SOURCE.json names their .syx.
        if let Some(source) = std::fs::read_to_string(dir.join("SOURCE.json"))
            .ok()
            .and_then(|t| serde_json::from_str::<Value>(&t).ok())
            .and_then(|v| v["syx_sha256"].as_str().map(str::to_string))
            && source != base_sha
        {
            return unavailable(format!(
                "the ready inputs in {} belong to another firmware ({})",
                dir.display(),
                &source[..12.min(source.len())]
            ));
        }
        let main_sha = new
            .main_sha256()
            .ok_or_else(|| rejected("the firmware has no MAIN section".into()))?;
        // A changed DSP starts from raw reset state with the diff applied once,
        // reaches idle, then attaches to the ColdFire. Unchanged DSP restores idle.
        let mut boot_patch = None;
        if let (Some(base), Some(new_dsp)) = (
            base_bytes
                .as_ref()
                .and_then(|b| Analysis::of(b).ok())
                .and_then(|a| a.dsp),
            new.dsp.as_ref(),
        ) && base != *new_dsp
        {
            boot_patch = Some(firmware::dsp_diff(&base, new_dsp).map_err(&rejected)?.patch);
        }
        let cold_state = boot_patch.as_ref().map(|_| dir.join("cold.state"));
        let startup_state = cold_state.as_deref().unwrap_or(&cold_idle);
        if !startup_state.is_file() {
            if cold_state.is_none() {
                return unavailable(format!(
                    "{} not found (run `mise run emu:ready -- <device>`)",
                    cold_idle.display()
                ));
            }
            return Err(rejected(format!(
                "{} not found; regenerate ready inputs with `mise run emu:ready -- <device> --force`",
                startup_state.display()
            )));
        }
        let reset_out = Arc::new(Mutex::new(None));
        let mut extra_key = Vec::new();
        // DIGI_COLD_RELAX_FS=1: a cold boot on a card an earlier run used (a saved project) never runs the DT2 filesystem check
        // the readiness contract waits for: ready at the main panel, as after a soft reset
        let relax_fs = std::env::var_os("DIGI_COLD_RELAX_FS").is_some();
        if relax_fs {
            extra_key.extend_from_slice(b"relax-fs:");
        }
        if let (Some(_), Some(dsp)) = (&boot_patch, new.dsp.as_deref()) {
            use sha2::{Digest, Sha256};
            extra_key.extend_from_slice(b"dsp-raw-init-v1:");
            extra_key.extend_from_slice(&Sha256::digest(dsp));
        }
        let reset_overlay = self.reset_overlay.take();
        if let Some(o) = &reset_overlay {
            extra_key.extend_from_slice(b"soft-reset:");
            extra_key.extend_from_slice(&overlay_digest(o));
        }
        // the RAM the model keeps across a soft reset (the guest's crash record): written before the first instruction, so the boot and its
        // cached ready pair depend on it
        let reset_ram = self.reset_ram.take().filter(|r| r.iter().any(|b| *b != 0));
        let keep_out = Arc::new(Mutex::new(None));
        let keep_range = plusdrive_format::device_profile::Registry::load()
            .ok()
            .and_then(|reg| {
                reg.identify(base_sha)
                    .ok()
                    .and_then(|(device, _)| device.keep_ram)
            });
        let keep_ram = match (keep_range, &reset_ram) {
            (Some((base, size)), r) => {
                if let Some(r) = r {
                    use sha2::{Digest, Sha256};
                    extra_key.extend_from_slice(b"keep-ram:");
                    extra_key.extend_from_slice(&Sha256::digest(r));
                }
                Some(digi_coupled::cold::KeepRam {
                    base,
                    bytes: size,
                    input: r.clone().unwrap_or_default(),
                    out: keep_out.clone(),
                })
            }
            _ => None,
        };
        let stem = patched_pair_key(
            main_sha,
            &image,
            startup_state,
            card.as_deref(),
            &extra_key,
            self.deliver_exceptions,
            initial_buttons.unwrap_or_default(),
        )
        .map_err(&rejected)?;
        let pair = self.snapshot_root().join(stem);
        let (snapshot, dsp_state) = (
            pair.join("digi-audio-m5.snap"),
            pair.join("digi-audio-m5.snap.dsp"),
        );
        audio.image = image.clone();
        audio.snapshot = snapshot.clone();
        audio.state = dsp_state;
        audio.dsp_patch = None;
        audio.automatic = false;
        audio.expected_syx = None;
        let mut install = PatchInstall {
            initial_buttons: initial_buttons.map(<[_]>::to_vec),
            bytes: bytes.to_vec(),
            card: card.clone(),
            new: new.clone(),
            base_sha: base_sha.to_string(),
            base_bytes: base_bytes.clone(),
            audio,
            report: report.clone(),
            dsp_in_boot: boot_patch.is_some(),
        };
        let cache_hit = start != "cold" && snapshot.is_file();
        if cache_hit {
            SnapshotStore::used(&pair);
            install.report["start_used"] = "snapshot-cache".into();
            install.report["cache_hit"] = true.into();
            install.report["snapshot_ok"] = true.into();
            install.report["cache_dir"] = pair.display().to_string().into();
            match self.install_patched_audio(install) {
                Ok(done) => {
                    *report = done;
                    return Ok(CoupledLoad::Done);
                }
                Err(e) if start != "snapshot" => {
                    // A bad cache: drop it and boot cold.
                    report["cache_note"] = format!("cached pair unusable: {}", e.message).into();
                    // Rename the pair aside first, then remove it: another lane may have republished
                    // meanwhile, and a rename never leaves a mixed pair. A missing entry is fine.
                    let nanos = std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .map_or(0, |d| d.as_nanos());
                    let aside = pair.with_file_name(format!(
                        "{}.bad-{}-{nanos}",
                        pair.file_name()
                            .map_or_else(String::new, |n| n.to_string_lossy().into_owned()),
                        std::process::id()
                    ));
                    if std::fs::rename(&pair, &aside).is_ok() {
                        let _ = std::fs::remove_dir_all(&aside);
                    }
                    return self.load_patched_coupled(
                        bytes,
                        card,
                        new,
                        base_sha,
                        base_bytes,
                        report,
                        "cold",
                        initial_buttons,
                        reply,
                    );
                }
                Err(e) => return Err(e),
            }
        }
        if start == "snapshot" {
            return Err(rejected(format!(
                "no cached pair for this MAIN ({}); start snapshot never boots cold",
                pair.display()
            )));
        }
        // A cold start publishes through staging; an existing pair stays (first writer wins).
        install.report["start_used"] = "cold".into();
        install.report["cache_dir"] = pair.display().to_string().into();
        let cancel = Arc::new(AtomicBool::new(false));
        let progress = Arc::new(AtomicU64::new(0));
        let worker_progress = progress.clone();
        let fraction = Arc::new(AtomicU64::new(0f64.to_bits()));
        let worker_fraction = fraction.clone();
        let phase = Arc::new(AtomicU8::new(PHASE_STARTING));
        let worker_phase = phase.clone();
        let (done_tx, done) = mpsc::channel();
        let (worker_cancel, worker_bytes, worker_card, worker_base) = (
            cancel.clone(),
            bytes.to_vec(),
            card.clone(),
            base_sha.to_string(),
        );
        // The cold boot writes into a staging dir; one rename publishes the pair (see `publish_pair`).
        let pair_stem = pair
            .file_name()
            .map_or_else(String::new, |n| n.to_string_lossy().into_owned());
        let pair_tmp = self.snapshot_root().join(pair_staging_name(&pair_stem));
        let (worker_pair, worker_tmp) = (pair.clone(), pair_tmp);
        let synced = self.card_synced(card.as_deref());
        let mut inputs = digi_coupled::cold::ColdInputs {
            initial_buttons: initial_buttons.unwrap_or_default().to_vec(),
            deliver_exceptions: self.deliver_exceptions,
            image,
            cold_idle,
            cold_state,
            dsp_patch: boot_patch,
            relax_fs_check: reset_overlay.is_some() || relax_fs,
            reset_out: Some(reset_out.clone()),
            keep_ram,
        };
        thread::Builder::new()
            .name("digi-patched-boot".into())
            .spawn(move || {
                let result = card_for(worker_card).and_then(|(mut card_obj, _)| {
                    // A card with saved writes was used before: the firmware skips its filesystem check (see `saved_overlay_applied`).
                    inputs.relax_fs_check |= saved_overlay_applied(card_obj.as_ref(), synced);
                    if let Some(sectors) = &reset_overlay {
                        // A guest with no card file still writes to the default blank card: lay its writes over a new one,
                        // or a soft reset loses them (an upload then a RESTART booted on an empty store).
                        let card = card_obj.get_or_insert_with(Card::default);
                        apply_overlay_sectors(card, sectors)?;
                    }
                    let booted = digi_coupled::cold::boot_patched_to_ready(
                        &worker_bytes,
                        card_obj,
                        &worker_base,
                        &inputs,
                        &worker_tmp,
                        &worker_cancel,
                        |p| {
                            worker_progress.store(p.icount, Ordering::Relaxed);
                            worker_fraction.store(p.fraction.to_bits(), Ordering::Relaxed);
                            let phase = match p.phase {
                                digi_coupled::cold::ColdPhase::Dsp => PHASE_DSP,
                                digi_coupled::cold::ColdPhase::ColdFire => PHASE_COLDFIRE,
                            };
                            worker_phase.store(phase, Ordering::Relaxed);
                        },
                    );
                    match booted {
                        // The boot's own result is reported even when another boot published the same pair first.
                        Ok(report) => publish_pair(&worker_tmp, &worker_pair)
                            .map(|_| {
                                if let Some(root) = worker_pair.parent() {
                                    SnapshotStore::from_env(root).evict_except(&worker_pair);
                                }
                                report
                            })
                            .map_err(|e| format!("publish {}: {e}", worker_pair.display())),
                        Err(e) => {
                            let _ = std::fs::remove_dir_all(&worker_tmp);
                            Err(e)
                        }
                    }
                });
                let _ = done_tx.send(result.map(|r| PatchBooted {
                    icount: r.icount,
                    frames: r.frames,
                    wall_seconds: r.wall_seconds,
                    dsp_start_seconds: r.dsp_start_seconds,
                }));
            })
            .map_err(|e| RpcError::io(format!("boot thread: {e}")))?;
        self.patch_job = Some(PatchJob {
            done,
            cancel,
            reply: reply.clone(),
            started: Instant::now(),
            progress,
            fraction,
            phase,
            install,
            flash_boot: None,
            reset_out,
            keep_out,
        });
        Ok(CoupledLoad::Started)
    }

    #[cfg(not(feature = "sharc"))]
    #[allow(clippy::too_many_arguments)]
    fn load_patched_coupled(
        &mut self,
        _bytes: &[u8],
        _card: &Option<PathBuf>,
        _new: &Analysis,
        _base_sha: &str,
        _base_bytes: &Option<Vec<u8>>,
        _report: &mut Value,
        _start: &str,
        _initial_buttons: Option<&[(u8, bool)]>,
        _reply: &RpcReply,
    ) -> Result<CoupledLoad, RpcError> {
        Ok(CoupledLoad::Unavailable(
            "this build has no coupled audio".into(),
        ))
    }

    /// Build the runtime from a ready pair, make it the running one and apply
    /// the DSP difference to the base. Leaves the controller untouched on error.
    fn install_patched_audio(&mut self, install: PatchInstall) -> Result<Value, RpcError> {
        let rejected = |m: String| RpcError::new(code::FIRMWARE_REJECTED, m);
        let PatchInstall {
            bytes,
            card,
            new,
            base_sha,
            base_bytes,
            audio,
            mut report,
            dsp_in_boot,
            initial_buttons: _,
        } = install;
        let (card_obj, error) = card_for(card.clone()).map_err(&rejected)?;
        let used_card = saved_overlay_applied(card_obj.as_ref(), self.card_synced(card.as_deref()));
        let mut runtime =
            Runtime::new_patched_audio(&bytes, card_obj, &base_sha, &audio).map_err(&rejected)?;
        if used_card {
            // The ready pair was booted under the relaxed contract (see `saved_overlay_applied`).
            runtime.relax_fs_check();
        }
        report["audio"] = runtime.has_audio().into();
        let base_analysis = match &base_bytes {
            Some(base) => Some(Analysis::of(base).map_err(&rejected)?),
            None => None,
        };
        if card
            .as_deref()
            .is_some_and(|image| cards::private_card(image).is_some())
        {
            self.adopt_card_folder(card.as_ref());
        }
        self.loaded = Some(Loaded {
            base: base_bytes,
            base_sha,
            runtime_info: installed_runtime_info(&bytes, &report),
            current: bytes,
            card,
            base_analysis: base_analysis.clone(),
            current_analysis: Some(new.clone()),
        });
        self.install(runtime, error);
        self.session = self.session.max(1);
        self.emit("session.changed", json!({"reason": "firmware.load"}));
        report["dsp"] = match (base_analysis.and_then(|b| b.dsp), new.dsp) {
            (Some(base), Some(new_dsp)) if base != new_dsp && dsp_in_boot => {
                json!({"applied": true, "at": "cold boot", "reason": "the boot ran with the DSP patch"})
            }
            (Some(base), Some(new_dsp)) if base != new_dsp => {
                let diff = firmware::dsp_diff(&base, &new_dsp).map_err(&rejected)?;
                self.inject_diff(diff)?
            }
            (Some(_), Some(_)) => {
                json!({"applied": false, "reason": "the DSP section is the base's"})
            }
            _ => json!({
                "applied": false,
                "reason": "the base .syx is not known, so the DSP difference cannot be computed",
            }),
        };
        Ok(report)
    }

    /// Install the finished coupled cold boot, or report why not.
    fn poll_patch(&mut self) {
        let Some(job) = self.patch_job.as_ref() else {
            return;
        };
        let outcome = match job.done.try_recv() {
            Ok(outcome) => outcome,
            Err(mpsc::TryRecvError::Empty) => return,
            Err(mpsc::TryRecvError::Disconnected) => Err("boot worker stopped".into()),
        };
        let job = self.patch_job.take().expect("patch job");
        // The guest reset the machine before it was ready (a module that resets in `init`, the firmware's exception path): boot
        // again on the card as the guest left it. A boot loop is bounded.
        if matches!(&outcome, Err(e) if e == "soft reset") {
            let overlay = job.reset_out.lock().expect("reset overlay").take();
            self.reset_ram = job.keep_out.lock().expect("kept ram").take();
            self.boot_resets += 1;
            if let (Some(overlay), true) = (overlay, self.boot_resets <= 8) {
                self.emit(
                    "cpu.reset",
                    json!({"during_boot": true, "count": self.boot_resets}),
                );
                let PatchInstall {
                    initial_buttons,
                    bytes,
                    card,
                    new,
                    base_sha,
                    base_bytes,
                    report,
                    ..
                } = job.install;
                self.reset_overlay = Some(overlay);
                let mut report = report;
                let reply = job.reply.clone();
                match self.load_patched_coupled(
                    &bytes,
                    &card,
                    &new,
                    &base_sha,
                    &base_bytes,
                    &mut report,
                    "cold",
                    initial_buttons.as_deref(),
                    &reply,
                ) {
                    #[cfg(feature = "sharc")]
                    Ok(CoupledLoad::Started) => {
                        self.patch_job.as_mut().expect("started").flash_boot = job.flash_boot;
                        return;
                    }
                    _ => {
                        let _ = reply.send(Err(RpcError::new(
                            code::GUEST_FAULT,
                            "boot loop: the restart failed",
                        )));
                        return;
                    }
                }
            }
        }
        let seconds = job.started.elapsed().as_secs_f64();
        let result = match outcome {
            Err(e) if e == "cancelled" => Err(RpcError::new(code::CANCELLED, "cancelled")),
            Err(e) => Err(RpcError::new(code::GUEST_FAULT, e)),
            Ok(booted) => {
                self.boot_resets = 0;
                let mut install = job.install;
                install.report["boot"] = json!({
                    "icount": booted.icount, "frames": booted.frames,
                    "wall_seconds": booted.wall_seconds,
                    "dsp_start_seconds": booted.dsp_start_seconds,
                });
                self.install_patched_audio(install)
            }
        };
        let installed = result.is_ok();
        if installed {
            self.install_flash_boot(job.flash_boot);
        }
        let cancelled = matches!(&result, Err(e) if e.code == code::CANCELLED);
        self.emit(
            "firmware.loaded",
            json!({"ok": result.is_ok(), "seconds": seconds, "cancelled": cancelled,
                   "error": result.as_ref().err().map(|e| e.message.clone())}),
        );
        let _ = job.reply.send(result.map(|mut report| {
            report["seconds"] = seconds.into();
            self.envelope(report)
        }));
        // The old runtime kept stepping while the boot ran on its worker. A step or run-until job in flight has its target counted
        // on that runtime (`icount + n`): left alone, it would run the new runtime up to that count, a number of instructions that
        // depends on how far the old runtime had got when the boot finished (host timing). End it at the install instead, so every
        // run starts the new runtime at the same instruction.
        if installed
            && matches!(
                self.job.as_ref().map(|j| &j.kind),
                Some(JobKind::Steps { .. } | JobKind::Until(_))
            )
        {
            self.finish_job(Ok(json!({"runtime_replaced": true})));
        }
    }
}

// ----- cards: a folder of WAV files to a running DT2 -------------------------

/// What a finished card job hands to the controller.
struct CardReady {
    paths: CardPaths,
    samples: usize,
    /// The ready snapshot and DSP state, when the app has coupled audio.
    ready: Option<(PathBuf, PathBuf)>,
    card_cached: bool,
    ready_cached: bool,
    build_seconds: f64,
    boot_seconds: f64,
}

/// Where the loaded card came from and whether a quit writes the firmware's changes back to it.
struct CardFolder {
    image: PathBuf,
    dir: PathBuf,
    sync: bool,
    /// Where exports and backups go (`card.load {export_out}`); default `$DIGI_PLUSDRIVE_OUT` or `out/plusdrive`.
    out: Option<PathBuf>,
}

struct CardJob {
    status: Arc<Mutex<Value>>,
    done: mpsc::Receiver<Result<CardReady, String>>,
    cancel: Arc<AtomicBool>,
    reply: Option<RpcReply>,
    started: Instant,
    syx: Vec<u8>,
    /// What the UI calls the card (the chosen folder's name).
    name: String,
    /// The folder the card is built from, and `sync`: write the firmware's changes back to it on quit.
    dir: PathBuf,
    sync: bool,
    export_out: Option<PathBuf>,
}

/// A path as shown in a log line: relative to the working directory when it is below it.
fn display_path(path: &Path) -> String {
    std::env::current_dir()
        .ok()
        .and_then(|cwd| path.strip_prefix(cwd).ok().map(|p| p.display().to_string()))
        .unwrap_or_else(|| path.display().to_string())
}

fn set_status(status: &Mutex<Value>, value: Value) {
    if let Ok(mut slot) = status.lock() {
        *slot = value;
    }
}

/// Build the card of `dir` and its ready state; runs on a worker thread.
fn run_card_job(
    syx: Vec<u8>,
    dir: PathBuf,
    run_dir: PathBuf,
    audio: Option<AudioOptions>,
    status: &Mutex<Value>,
    cancel: &AtomicBool,
) -> Result<CardReady, String> {
    let started = Instant::now();
    set_status(
        status,
        json!({"state": "working", "phase": "scanning", "message": "Reading the +Drive folder", "fraction": 0.0}),
    );
    let files = cards::list_files(&dir)?;
    let (paths, card_cached, total) =
        cards::ensure_card("dt2", &run_dir, &syx, &dir, &files, |done, total| {
            set_status(
                status,
                json!({
                    "state": "working", "phase": "building",
                    "message": format!("Building the card ({done}/{total} files)"),
                    "fraction": 0.1 * done as f64 / total.max(1) as f64,
                    "done": done, "total": total,
                }),
            );
        })?;
    let build_seconds = started.elapsed().as_secs_f64();
    if cancel.load(Ordering::Relaxed) {
        return Err("cancelled".into());
    }
    let ready_cached = paths.ready_cached();
    #[allow(unused_mut)] // assigned only with the sharc feature
    let mut boot_seconds = 0.0;
    let mut ready = None;
    // Zero DSP has no DSP image and no card ready pair: the runtime restores
    // the base snapshot and attaches the card on the ColdFire side only.
    if let Some(audio) = audio.as_ref().filter(|a| !a.zero) {
        if ready_cached {
            set_status(
                status,
                json!({"state": "working", "phase": "restoring", "message": "Restoring the cached ready state", "fraction": 0.95}),
            );
        } else {
            #[cfg(feature = "sharc")]
            {
                let image = std::fs::canonicalize(&audio.image)
                    .map_err(|e| format!("DSP image {}: {e}", audio.image.display()))?;
                let cold_idle = image
                    .parent()
                    .map(|parent| parent.join("cold-idle.dsp"))
                    .filter(|path| path.is_file())
                    .ok_or("cold-idle.dsp not found next to the DSP image (run `mise run emu:ready -- dt2` once)")?;
                let card = elektron_native_boot::card_file::card_from_image(&paths.image)?;
                let boot_started = Instant::now();
                digi_coupled::cold::boot_to_ready(
                    &syx,
                    card,
                    &digi_coupled::cold::ColdInputs {
                        initial_buttons: Vec::new(),
                        deliver_exceptions: false,
                        image,
                        cold_idle,
                        cold_state: None,
                        dsp_patch: None,
                        relax_fs_check: false,
                        reset_out: None,
                        keep_ram: None,
                    },
                    &paths.ready,
                    cancel,
                    |progress| {
                        set_status(
                            status,
                            json!({
                                "state": "working", "phase": "booting",
                                "message": format!(
                                    "Booting the Digitakt II with the card ({:.0}%)",
                                    100.0 * (0.1 + 0.85 * progress.fraction)
                                ),
                                "fraction": 0.1 + 0.85 * progress.fraction,
                                "icount": progress.icount, "wall_seconds": progress.wall_seconds,
                            }),
                        );
                    },
                )?;
                boot_seconds = boot_started.elapsed().as_secs_f64();
            }
            #[cfg(not(feature = "sharc"))]
            {
                let _ = audio;
                return Err("this build has no coupled audio to boot the card with".into());
            }
        }
        ready = Some((paths.snapshot(), paths.dsp_state()));
    }
    Ok(CardReady {
        paths,
        samples: total,
        ready,
        card_cached,
        ready_cached,
        build_seconds,
        boot_seconds,
    })
}

impl Actor {
    fn card_status(&self) -> Value {
        match &self.card_job {
            Some(job) => {
                let mut status = job.status.lock().map(|s| s.clone()).unwrap_or(Value::Null);
                status["wall_seconds"] = job.started.elapsed().as_secs_f64().into();
                status
            }
            None => self.card_last.clone(),
        }
    }

    /// Stop a running card job; whether there was one.
    fn cancel_card(&mut self) -> bool {
        let Some(job) = self.card_job.take() else {
            return false;
        };
        job.cancel.store(true, Ordering::Relaxed);
        if let Some(reply) = job.reply {
            let _ = reply.send(Err(RpcError::new(code::CANCELLED, "card load cancelled")));
        }
        self.card_last = json!({"state": "idle", "message": "Card load cancelled"});
        true
    }

    /// Cancel the long job that runs (`job.cancel`): a cold boot (its worker stops at the next chunk and the load answers
    /// CANCELLED), a card load, or a stepping job. Returns the kind cancelled, or None.
    fn cancel_job(&mut self) -> Option<&'static str> {
        if let Some(j) = &self.patch_job {
            // The job stays until `poll_patch` takes the worker's result.
            j.cancel.store(true, Ordering::Relaxed);
            return Some("boot");
        }
        if self.card_job.is_some() {
            self.cancel_card();
            return Some("card");
        }
        if let Some(j) = &self.job {
            let label = j.label;
            self.finish_job(Err(RpcError::new(code::CANCELLED, "cancelled")));
            return Some(label);
        }
        None
    }

    fn rpc_card_load(&mut self, p: &Params, reply: &RpcReply) -> Result<Option<Value>, RpcError> {
        if self
            .loaded
            .as_ref()
            .and_then(|l| l.card.as_deref())
            .is_some_and(|image| cards::private_card(image).is_some())
        {
            return Err(RpcError::bad_params(
                "this session has a private card; close it before loading another card",
            ));
        }
        let dir = PathBuf::from(p.str("dir")?);
        let name = p
            .opt_str("name")?
            .filter(|n| !n.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| {
                dir.file_name()
                    .map_or_else(|| dir.display().to_string(), |n| n.to_string_lossy().into())
            });
        let wait = p.opt_bool("wait")?.unwrap_or(true);
        let auto_no = p.opt_bool("auto_no")?.unwrap_or(true);
        let sync = p.opt_bool("sync")?.unwrap_or(false);
        let export_out = p.opt_str("export_out")?.map(PathBuf::from);
        if self.job.is_some() || self.card_job.is_some() || self.patch_job.is_some() {
            return Err(RpcError::new(code::BUSY, "another job is running"));
        }
        let loaded = self.loaded.as_ref().ok_or_else(RpcError::no_firmware)?;
        let syx = loaded
            .base
            .clone()
            .unwrap_or_else(|| loaded.current.clone());
        plusdrive_format::Dt2Seed::from_syx(&syx).map_err(|e| {
            RpcError::new(
                code::FIRMWARE_REJECTED,
                format!("not a DT2 1.16 firmware: {e}"),
            )
        })?;
        let status = Arc::new(Mutex::new(
            json!({"state": "working", "phase": "scanning", "fraction": 0.0}),
        ));
        let cancel = Arc::new(AtomicBool::new(false));
        let (done_tx, done) = mpsc::channel();
        let (worker_status, worker_cancel) = (status.clone(), cancel.clone());
        let (worker_syx, run_dir, audio) = (syx.clone(), self.run_dir.clone(), self.audio.clone());
        let source_dir = dir.clone();
        thread::Builder::new()
            .name("digi-card".into())
            .spawn(move || {
                let result = run_card_job(
                    worker_syx,
                    dir,
                    run_dir,
                    audio,
                    &worker_status,
                    &worker_cancel,
                );
                let _ = done_tx.send(result);
            })
            .map_err(|e| RpcError::io(format!("card thread: {e}")))?;
        self.auto_no = auto_no;
        self.card_job = Some(CardJob {
            status,
            done,
            cancel,
            reply: wait.then(|| reply.clone()),
            started: Instant::now(),
            syx,
            name,
            dir: source_dir,
            sync,
            export_out,
        });
        self.emit("card.started", json!({}));
        if wait {
            Ok(None)
        } else {
            Ok(Some(json!({"started": true})))
        }
    }

    /// Install the finished card's runtime, or report why not.
    fn poll_card(&mut self) {
        let Some(job) = self.card_job.as_ref() else {
            return;
        };
        let outcome = match job.done.try_recv() {
            Ok(outcome) => outcome,
            Err(mpsc::TryRecvError::Empty) => return,
            Err(mpsc::TryRecvError::Disconnected) => Err("card worker stopped".into()),
        };
        let job = self.card_job.take().expect("card job");
        let seconds = job.started.elapsed().as_secs_f64();
        let result = outcome
            .and_then(|ready| self.install_card(&job.syx, &job.name, ready, seconds, job.sync));
        match &result {
            Ok(report) => {
                self.auto_card = None;
                self.card_folder = report["card"].as_str().map(|image| CardFolder {
                    image: PathBuf::from(image),
                    dir: job.dir.clone(),
                    sync: job.sync,
                    out: job.export_out.clone(),
                });
                self.card_last = report.clone();
                self.emit("card.ready", report.clone());
            }
            Err(error) => {
                self.auto_no = false;
                self.card_last = json!({"state": "error", "message": error, "fraction": 0.0});
                self.emit("card.error", json!({"message": error}));
            }
        }
        if let Some(reply) = job.reply {
            let _ = reply.send(match result {
                Ok(report) => Ok(self.envelope(report)),
                Err(error) => Err(RpcError::io(error)),
            });
        }
    }

    fn install_card(
        &mut self,
        syx: &[u8],
        name: &str,
        ready: CardReady,
        seconds: f64,
        sync: bool,
    ) -> Result<Value, String> {
        let mut audio = self.audio.clone();
        if let (Some(audio), Some((snapshot, dsp))) = (audio.as_mut(), ready.ready.as_ref()) {
            audio.snapshot = snapshot.clone();
            audio.state = dsp.clone();
        }
        let (runtime, error) = runtime_from(
            syx,
            Some(ready.paths.image.clone()),
            audio.as_ref(),
            self.host_playback,
            sync,
        )?;
        let has_audio = runtime.has_audio();
        if let Some(loaded) = self.loaded.as_mut() {
            loaded.card = Some(ready.paths.image.clone());
        }
        self.audio = audio;
        self.install(runtime, error);
        // The webview's pump never sees the restore; hand it the first frame.
        if let Some(runtime) = self.runtime.as_mut() {
            let first = runtime.snapshot();
            self.held_frame = first.frame;
            self.held_leds = first.leds.map(|leds| (leds, first.rgb));
        }
        self.emit("session.changed", json!({"reason": "card"}));
        if self.remember_card {
            let last = cards::LastCard {
                key: ready.paths.key.clone(),
                name: name.to_string(),
                samples: ready.samples,
                firmware_sha256: cards::sha256_hex(syx),
            };
            // Not fatal: the card works, it just is not mounted next time.
            if let Err(error) = cards::write_last(&self.run_dir, &last) {
                eprintln!("card: could not remember the card: {error}");
            }
        }
        Ok(json!({
            "state": "ready", "phase": "ready", "message": "Card ready", "fraction": 1.0,
            "key": ready.paths.key, "name": name, "card": ready.paths.image.display().to_string(),
            "samples": ready.samples, "audio": has_audio,
            "card_cached": ready.card_cached, "ready_cached": ready.ready_cached,
            "build_seconds": ready.build_seconds, "boot_seconds": ready.boot_seconds,
            "seconds": seconds,
        }))
    }
}

/// `newer` laid over the writes of an older `overlay.bin` (byte by byte, by mask).
fn merge_overlay(
    older: Option<Vec<u8>>,
    newer: Vec<emmc_card::CardOverlaySector>,
) -> Vec<emmc_card::CardOverlaySector> {
    let mut sectors: std::collections::BTreeMap<u64, emmc_card::CardOverlaySector> = older
        .and_then(|bytes| plusdrive_format::parse_overlay(&bytes).ok())
        .unwrap_or_default()
        .into_iter()
        .map(|s| (s.sector, s))
        .collect();
    for new in newer {
        match sectors.get_mut(&new.sector) {
            Some(old) => {
                for i in 0..512 {
                    if new.written[i / 8] & (1 << (i % 8)) != 0 {
                        old.written[i / 8] |= 1 << (i % 8);
                        old.data[i] = new.data[i];
                    }
                }
            }
            None => {
                sectors.insert(new.sector, new);
            }
        }
    }
    sectors.into_values().collect()
}

/// Whether the ready-state snapshot cache of a patched MAIN applies: not to a device whose second CPU will run (the DSP choice
/// is on and the runtime has a peer CPU), because a snapshot does not carry that CPU.
fn boot_cache_applies(dsp: bool, has_peer_cpu: bool) -> bool {
    !(dsp && has_peer_cpu)
}

/// Save a ready runtime's ColdFire snapshot; the path on success.
fn save_cache(runtime: &mut Runtime, path: &Path) -> Result<Option<String>, RpcError> {
    let data = runtime
        .save_state()
        .map_err(|e| RpcError::new(code::GUEST_FAULT, format!("snapshot: {e}")))?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| RpcError::io(format!("{parent:?}: {e}")))?;
    }
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos());
    let partial = path.with_extension(format!("snap.{}.{nanos}.part", std::process::id()));
    std::fs::write(&partial, data).map_err(|e| RpcError::io(format!("{partial:?}: {e}")))?;
    std::fs::rename(&partial, path).map_err(|e| RpcError::io(format!("{path:?}: {e}")))?;
    Ok(Some(path.display().to_string()))
}

/// One poll of the CPU meters (`status.load`): null until the first window has closed.
fn poll_load(
    meter: &mut load::Meter,
    status: &elektron_native_boot::Status,
    audio: &Value,
) -> Value {
    let Some(factors) = load::Factors::for_device(&status.device) else {
        return Value::Null;
    };
    let tiers = &audio["dsp_tiers"];
    let counters = load::Counters {
        cf_busy: status.interpreted_instructions,
        cf_total: status.interpreted_instructions
            + status.idle_fast_forwarded_instructions
            + status.ram_clear_fast_forwarded_instructions,
        dsp: tiers["audio_s"].as_f64().map(|audio_s| load::DspCounters {
            audio_s,
            instructions: tiers["instructions"].as_u64().unwrap_or(0),
            idle_skip: tiers["idle_skip"].as_u64().unwrap_or(0),
        }),
    };
    meter
        .poll(&factors, counters)
        .map_or(Value::Null, |l| l.to_json())
}

/// The few audio fields a status poll wants (never syncs the DSP).
fn summarize_audio(runtime: &mut Runtime) -> Value {
    let Some(report) = runtime.audio_status() else {
        return Value::Null;
    };
    json!({
        "frames": report["frames"], "missing_blocks": report["missing_blocks"],
        "halted": report["halted"], "sink_connected": report["sink_connected"],
        "source_audio_seconds": report["source_audio_seconds"],
        "dsp_tiers": report["dsp_tiers"], "dsp_core": report["dsp_core"],
        "continuity": report["continuity"],
    })
}

/// What the device of a firmware image offers the caller: the preferences of a load (`runtime`, `dsp`) apply only where it does.
/// An image that cannot be identified offers everything: the load then fails or proceeds on its own checks, as it always did.
struct LoadOffers {
    /// `[digikit]` is in the device file: the digikit runtime can be patched in.
    runtime: bool,
    /// The device has a DSP (`[capabilities] dsp = "sharc"`) or a peer CPU (`[emulator] peer`): there is something to switch.
    dsp_choice: bool,
    /// The device registry did not parse: the offers fall back to everything, and the load report carries this error.
    registry_error: Option<String>,
}

impl LoadOffers {
    fn of(syx: &[u8]) -> Self {
        let all = Self {
            runtime: true,
            dsp_choice: true,
            registry_error: None,
        };
        let Ok(fw) = patchkit::firmware::Firmware::parse(syx) else {
            return all;
        };
        let short = fw.device.short();
        let Some(id) = patchkit::devdata::identities()
            .iter()
            .find(|i| i.short == short)
        else {
            return all;
        };
        let registry = match plusdrive_format::device_profile::Registry::load() {
            Ok(registry) => registry,
            Err(error) => {
                return Self {
                    registry_error: Some(format!("device registry: {error}")),
                    ..all
                };
            }
        };
        let peer = registry
            .devices()
            .iter()
            .any(|d| d.short == short && d.peer.is_some());
        Self::from_device(id.runtime_target, &id.capabilities.dsp, peer)
    }

    fn from_device(runtime_target: bool, dsp: &str, peer: bool) -> Self {
        Self {
            runtime: runtime_target,
            dsp_choice: dsp == "sharc" || peer,
            registry_error: None,
        }
    }
}

#[cfg(test)]
mod load_offers_tests {
    use super::*;

    #[test]
    fn a_device_offers_the_runtime_and_the_dsp_choice_by_its_data() {
        let full = LoadOffers::from_device(true, "sharc", false);
        assert!((full.runtime, full.dsp_choice) == (true, true));
        // a peer CPU is a choice too; without a DSP or a peer there is none, and without [digikit] there is no runtime
        let peer = LoadOffers::from_device(false, "none", true);
        assert!((peer.runtime, peer.dsp_choice) == (false, true));
        let plain = LoadOffers::from_device(false, "none", false);
        assert!((plain.runtime, plain.dsp_choice) == (false, false));
    }

    /// Every firmware in `firmware/` is judged by its own device file: the runtime offer follows `[digikit]`, the DSP choice follows
    /// the DSP or the peer CPU; an image that is no firmware offers everything.
    #[test]
    fn real_images_are_judged_by_their_device_file() {
        let registry = plusdrive_format::device_profile::Registry::load().unwrap();
        let mut judged = 0;
        for device in registry.devices() {
            let id = patchkit::devdata::identities()
                .iter()
                .find(|i| i.short == device.short)
                .unwrap();
            for file in device.firmwares.iter().filter_map(|f| f.filename.as_ref()) {
                let Ok(syx) = std::fs::read(format!("../../../firmware/{file}")) else {
                    continue;
                };
                let offers = LoadOffers::of(&syx);
                assert_eq!(offers.runtime, id.runtime_target, "{file}");
                assert_eq!(
                    offers.dsp_choice,
                    id.capabilities.dsp == "sharc" || device.peer.is_some(),
                    "{file}"
                );
                judged += 1;
            }
        }
        eprintln!("{judged} images judged");
        let garbage = LoadOffers::of(b"not firmware");
        assert!(garbage.runtime && garbage.dsp_choice);
    }
}

#[cfg(test)]
mod first_coupled_base_tests {
    use super::*;

    #[test]
    fn first_coupled_base_accepts_only_matching_readable_explicit_stock() {
        let dir =
            std::env::temp_dir().join(format!("digi-first-coupled-base-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("stock.syx");
        let bytes = b"owned stock fixture bytes";
        std::fs::write(&path, bytes).unwrap();
        let mut audio = AudioOptions {
            automatic: true,
            expected_syx: Some(path.clone()),
            ..Default::default()
        };
        let sha = firmware::sha256_hex(bytes);
        assert_eq!(
            first_coupled_stock_base(Some(&audio), &sha).unwrap(),
            Some(bytes.to_vec())
        );
        assert!(
            first_coupled_stock_base(Some(&audio), "wrong base")
                .unwrap_err()
                .contains("does not match")
        );
        std::fs::remove_file(&path).unwrap();
        assert!(
            first_coupled_stock_base(Some(&audio), &sha)
                .unwrap_err()
                .contains("cannot read")
        );
        audio.expected_syx = None;
        assert!(
            first_coupled_stock_base(Some(&audio), &sha)
                .unwrap_err()
                .contains("explicit stock profile")
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn first_coupled_base_leaves_nonautomatic_and_absent_audio_unchanged() {
        assert_eq!(first_coupled_stock_base(None, "base").unwrap(), None);
        let audio = AudioOptions {
            automatic: false,
            expected_syx: Some("not-read.syx".into()),
            ..Default::default()
        };
        assert_eq!(
            first_coupled_stock_base(Some(&audio), "base").unwrap(),
            None
        );
    }
}

#[cfg(test)]
mod card_key_tests {
    use super::{card_snapshot_key, overlay_path};

    #[test]
    fn the_card_snapshot_key_follows_the_saved_overlay() {
        let dir = std::env::temp_dir().join(format!("digi-card-key-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let card = dir.join("card");
        std::fs::write(&card, vec![0u8; 512]).unwrap();
        let _ = std::fs::remove_file(overlay_path(&card));
        let key = || card_snapshot_key(Some(&card), false);
        let none = key();
        assert_eq!(none, key(), "stable");
        std::fs::write(overlay_path(&card), b"overlay one").unwrap();
        let one = key();
        assert_ne!(none, one, "overlay created");
        assert_eq!(one, key(), "same content");
        std::fs::write(overlay_path(&card), b"overlay two").unwrap();
        assert_ne!(one, key(), "overlay content changed");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn setting_the_overlay_aside_keeps_it_and_returns_the_key_to_a_card_without_one() {
        let dir = std::env::temp_dir().join(format!("digi-card-aside-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let card = dir.join("card");
        std::fs::write(&card, vec![0u8; 512]).unwrap();
        let _ = std::fs::remove_file(overlay_path(&card));
        assert_eq!(super::set_aside_overlay(&card).unwrap(), None);
        let none = card_snapshot_key(Some(&card), false);
        std::fs::write(overlay_path(&card), b"old overlay").unwrap();
        assert_ne!(none, card_snapshot_key(Some(&card), false));
        let aside = super::set_aside_overlay(&card).unwrap().unwrap();
        assert!(!overlay_path(&card).exists());
        assert_eq!(std::fs::read(&aside).unwrap(), b"old overlay");
        assert!(
            aside
                .file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("overlay.bin.set-aside-")
        );
        assert_eq!(none, card_snapshot_key(Some(&card), false));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A card file of `len` zero bytes in a new dir under `root`, with `card.key` text `key` when given.
    fn card_in(root: &std::path::Path, name: &str, key: Option<&str>) -> std::path::PathBuf {
        let dir = root.join(name);
        std::fs::create_dir_all(&dir).unwrap();
        let card = dir.join("card.img");
        std::fs::write(&card, vec![0u8; 512]).unwrap();
        if let Some(key) = key {
            std::fs::write(dir.join("card.key"), key).unwrap();
        }
        card
    }

    #[test]
    fn a_card_with_a_content_id_gives_the_same_key_in_every_worktree() {
        let root = std::env::temp_dir().join(format!("digi-card-id-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let a = card_in(&root, "lane-a", Some("abc"));
        let b = card_in(&root, "lane-b", Some("abc\n"));
        let later = std::time::SystemTime::now() + std::time::Duration::from_secs(3600);
        std::fs::File::options()
            .write(true)
            .open(&b)
            .unwrap()
            .set_modified(later)
            .unwrap();
        let key = |card: &std::path::Path| card_snapshot_key(Some(card), false);
        assert_eq!(key(&a), key(&b), "same content id, other path and mtime");
        let other = card_in(&root, "lane-c", Some("abd"));
        assert_ne!(key(&a), key(&other), "other content id");
        std::fs::write(overlay_path(&b), b"saved writes").unwrap();
        assert_ne!(key(&a), key(&b), "other overlay");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_card_without_a_content_id_never_matches_at_another_path() {
        let root = std::env::temp_dir().join(format!("digi-card-noid-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let a = card_in(&root, "lane-a", None);
        let b = card_in(&root, "lane-b", None);
        let key = |card: &std::path::Path| card_snapshot_key(Some(card), false);
        assert_ne!(key(&a), key(&b));
        assert_eq!(key(&a), key(&a));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn two_boots_of_one_pair_publish_one_complete_pair() {
        let root = std::env::temp_dir().join(format!("digi-publish-pair-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let pair = root.join("stem");
        let staged: Vec<_> = ["one", "two"]
            .iter()
            .map(|content| {
                let tmp = root.join(super::pair_staging_name("stem"));
                std::fs::create_dir_all(&tmp).unwrap();
                std::fs::write(tmp.join("digi-audio-m5.snap.dsp"), content).unwrap();
                std::fs::write(tmp.join("digi-audio-m5.snap"), content).unwrap();
                tmp
            })
            .collect();
        assert_ne!(staged[0], staged[1]);
        let wins: Vec<bool> = std::thread::scope(|s| {
            let handles: Vec<_> = staged
                .iter()
                .map(|tmp| {
                    let pair = &pair;
                    s.spawn(move || super::publish_pair(tmp, pair).unwrap())
                })
                .collect();
            handles.into_iter().map(|h| h.join().unwrap()).collect()
        });
        assert_eq!(wins.iter().filter(|w| **w).count(), 1, "first writer wins");
        let snap = std::fs::read(pair.join("digi-audio-m5.snap")).unwrap();
        assert_eq!(
            snap,
            std::fs::read(pair.join("digi-audio-m5.snap.dsp")).unwrap()
        );
        let names: Vec<_> = std::fs::read_dir(&root)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, ["stem"], "no staging dir is left");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn an_incomplete_pair_dir_is_replaced_by_a_published_one() {
        let root = std::env::temp_dir().join(format!("digi-publish-stale-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let pair = root.join("stem");
        std::fs::create_dir_all(&pair).unwrap();
        std::fs::write(pair.join("digi-audio-m5.snap.dsp"), "old").unwrap();
        let tmp = root.join(super::pair_staging_name("stem"));
        std::fs::create_dir_all(&tmp).unwrap();
        std::fs::write(tmp.join("digi-audio-m5.snap.dsp"), "new").unwrap();
        std::fs::write(tmp.join("digi-audio-m5.snap"), "new").unwrap();
        assert!(super::publish_pair(&tmp, &pair).unwrap());
        assert_eq!(
            std::fs::read(pair.join("digi-audio-m5.snap")).unwrap(),
            b"new"
        );
        assert!(!tmp.exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(feature = "sharc")]
    #[test]
    fn the_ready_pair_key_follows_the_saved_overlay() {
        let dir = std::env::temp_dir().join(format!("digi-card-pair-key-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let (image, cold, card) = (dir.join("image"), dir.join("cold"), dir.join("card"));
        std::fs::write(&image, b"image").unwrap();
        std::fs::write(&cold, b"cold").unwrap();
        std::fs::write(&card, vec![0u8; 512]).unwrap();
        let _ = std::fs::remove_file(overlay_path(&card));
        let main = "ab".repeat(32);
        let key =
            || super::patched_pair_key(&main, &image, &cold, Some(&card), b"", false, &[]).unwrap();
        let none = key();
        assert_eq!(none, key(), "stable");
        std::fs::write(overlay_path(&card), b"overlay one").unwrap();
        let one = key();
        assert_ne!(none, one, "overlay created");
        assert_eq!(one, key(), "same content");
        std::fs::write(overlay_path(&card), b"overlay two").unwrap();
        assert_ne!(one, key(), "overlay content changed");
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod pace_tests {
    use super::pace_ahead;

    #[test]
    fn pacing_waits_when_ahead_steps_when_on_time_and_restarts_when_lagging() {
        let ips = 189_928_000;
        let seconds = |s: f64| Some((s * ips as f64) as u64);
        assert_eq!(pace_ahead(1.0, seconds(1.5), ips), Some(true));
        assert_eq!(pace_ahead(1.0, seconds(1.0), ips), Some(false));
        assert_eq!(pace_ahead(1.0, seconds(0.97), ips), Some(false));
        assert_eq!(pace_ahead(1.0, seconds(0.5), ips), None);
        assert_eq!(pace_ahead(1.0, None, ips), None);
    }
}

#[cfg(all(test, feature = "sharc"))]
mod tests {
    use super::{
        Actor, AudioOptions, AudioResolver, CfCore, Config, boot_cache_applies, patched_pair_key,
        require_peer,
    };

    #[test]
    fn a_running_peer_cpu_boots_cold_and_the_responder_keeps_the_cache() {
        assert!(
            !boot_cache_applies(true, true),
            "peer CPU with the DSP choice on"
        );
        assert!(boot_cache_applies(false, true), "responder");
        assert!(boot_cache_applies(true, false), "no peer CPU");
        assert!(boot_cache_applies(false, false));
    }

    #[test]
    fn a_running_job_is_published_as_working() {
        let (_commands, rx) = mpsc::channel();
        let mut actor = Actor::new(rx, Config::new(None));
        actor.publish_working();
        assert!(!actor.working.load(Ordering::Relaxed));
        let (reply, _result) = mpsc::channel();
        actor.job = Some(Job {
            kind: JobKind::Steps { end: 1 },
            flash_boot: None,
            reply,
            started: Instant::now(),
            wall_limit: None,
            partial: json!({}),
            label: "step",
        });
        actor.publish_working();
        assert!(actor.working.load(Ordering::Relaxed));
        actor.job = None;
        actor.publish_working();
        assert!(!actor.working.load(Ordering::Relaxed));
    }

    #[test]
    fn cf_profile_core_defaults_to_main_and_refuses_unknown_and_missing_peer() {
        assert_eq!(CfCore::parse(None).unwrap(), CfCore::Main);
        assert_eq!(CfCore::parse(Some("main")).unwrap(), CfCore::Main);
        assert_eq!(CfCore::parse(Some("peer")).unwrap(), CfCore::Peer);
        assert!(CfCore::parse(Some("sharc")).is_err());
        require_peer(true).unwrap();
        let e = require_peer(false).unwrap_err();
        assert!(e.to_string().contains("no peer CPU"), "{e}");
    }

    fn options(name: &str) -> AudioOptions {
        AudioOptions {
            image: name.into(),
            ..AudioOptions::default()
        }
    }

    fn actor(config: Config) -> Actor {
        Actor::new(std::sync::mpsc::channel().1, config)
    }

    #[test]
    fn the_audio_resolver_replaces_the_launch_audio_and_its_absence_keeps_it() {
        let sha = "ab".repeat(32);
        let resolver: AudioResolver = std::sync::Arc::new(|_| Ok(options("resolved")));
        let mut config = Config::new(Some(options("default")));
        config.audio_resolver = Some(resolver);
        let image = actor(config).audio_for_base(&sha).map(|a| a.image);
        assert_eq!(image, Some("resolved".into()));
        let plain = actor(Config::new(Some(options("default"))));
        assert_eq!(
            plain.audio_for_base(&sha).map(|a| a.image),
            Some("default".into())
        );
        let failing: AudioResolver = std::sync::Arc::new(|_| Err("no".into()));
        let mut config = Config::new(Some(options("default")));
        config.audio_resolver = Some(failing);
        assert!(actor(config).audio_for_base(&sha).is_none());
    }

    #[test]
    fn the_ready_pair_key_follows_main_dsp_inputs_and_card() {
        let dir = std::env::temp_dir().join(format!("digi-pair-key-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let (image, idle, card) = (dir.join("image"), dir.join("idle"), dir.join("card"));
        std::fs::write(&image, b"image one").unwrap();
        std::fs::write(&idle, b"idle one").unwrap();
        std::fs::write(&card, vec![0u8; 512]).unwrap();
        let main = "ab".repeat(32);
        let key = |main: &str, card: Option<&std::path::Path>| {
            patched_pair_key(main, &image, &idle, card, b"", false, &[]).unwrap()
        };
        let base = key(&main, None);
        assert_eq!(base, key(&main, None), "stable");
        let delivered = patched_pair_key(&main, &image, &idle, None, b"", true, &[]).unwrap();
        assert_ne!(
            base, delivered,
            "guest exception delivery changes the production cold pair identity"
        );
        assert_eq!(
            delivered,
            patched_pair_key(&main, &image, &idle, None, b"", true, &[]).unwrap()
        );
        let input_key = |buttons: &[(u8, bool)]| {
            patched_pair_key(&main, &image, &idle, None, b"", false, buttons).unwrap()
        };
        let pressed = input_key(&[(21, true)]);
        assert_ne!(base, pressed, "queued panel input changes the cold pair");
        assert_eq!(
            pressed,
            input_key(&[(21, true)]),
            "same ordered input is stable"
        );
        assert_ne!(
            pressed,
            input_key(&[(21, true), (21, false)]),
            "release changes the cold state"
        );
        assert_ne!(
            input_key(&[(19, true), (21, true)]),
            input_key(&[(21, true), (19, true)]),
            "packet order matters"
        );
        assert!(base.starts_with("abababababababab-"));
        assert_ne!(base, key(&"cd".repeat(32), None), "another MAIN");
        assert_ne!(base, key(&main, Some(&card)), "a card");
        assert_ne!(
            base,
            patched_pair_key(&main, &image, &idle, None, b"keep-ram:x", false, &[]).unwrap(),
            "another cold boot input"
        );
        std::fs::write(&idle, b"idle two").unwrap();
        assert_ne!(base, key(&main, None), "another DSP cold state");
        std::fs::write(&idle, b"idle one").unwrap();
        std::fs::write(&image, b"image two").unwrap();
        assert_ne!(base, key(&main, None), "another DSP image");
        let raw = dir.join("cold.state");
        std::fs::write(&raw, b"raw reset one").unwrap();
        let changed =
            patched_pair_key(&main, &image, &raw, None, b"dsp-raw-init-v1:", false, &[]).unwrap();
        std::fs::write(&raw, b"raw reset two").unwrap();
        assert_ne!(
            changed,
            patched_pair_key(&main, &image, &raw, None, b"dsp-raw-init-v1:", false, &[]).unwrap(),
            "changed DSP follows raw reset bytes"
        );
        std::fs::remove_file(&idle).unwrap();
        assert!(
            patched_pair_key(&main, &image, &raw, None, b"dsp-raw-init-v1:", false, &[]).is_ok(),
            "changed DSP does not use initialized idle state"
        );
        std::fs::write(&idle, b"idle one").unwrap();
        std::fs::remove_file(&raw).unwrap();
        assert!(
            key(&main, None).starts_with("abababababababab-"),
            "unchanged DSP does not require raw reset state"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod initial_button_tests {
    use super::*;

    #[test]
    fn initial_button_params_are_bounded_and_typed() {
        assert_eq!(parse_initial_buttons(None).unwrap(), None);
        assert_eq!(
            parse_initial_buttons(Some(&json!([]))).unwrap(),
            Some(vec![])
        );
        let input = json!([{"code":21,"down":true},{"code":21,"down":false}]);
        assert_eq!(
            parse_initial_buttons(Some(&input)).unwrap(),
            Some(vec![(21, true), (21, false)])
        );
        for input in [
            json!({}),
            json!([{"code":256,"down":true}]),
            json!([{"code":21,"down":1}]),
            json!([{"code":21}]),
        ] {
            assert!(parse_initial_buttons(Some(&input)).is_err());
        }
        let max = json!(
            (0..32)
                .map(|i| json!({"code":21,"down":i%2==0}))
                .collect::<Vec<_>>()
        );
        assert_eq!(
            parse_initial_buttons(Some(&max)).unwrap().unwrap().len(),
            32
        );
        let too_many = json!(
            (0..33)
                .map(|i| json!({"code":21,"down":i%2==0}))
                .collect::<Vec<_>>()
        );
        assert!(parse_initial_buttons(Some(&too_many)).is_err());
    }

    #[test]
    fn initial_button_transitions_follow_real_panel_profiles_and_start_released() {
        let registry = plusdrive_format::device_profile::Registry::load().unwrap();
        for short in ["dt2", "dn2"] {
            let panel = registry
                .devices()
                .iter()
                .find(|d| d.short == short)
                .unwrap()
                .panel
                .as_ref()
                .unwrap();
            assert!(validate_initial_buttons(panel, &[(21, true), (21, false)]).is_ok());
            assert!(validate_initial_buttons(panel, &[(19, true)]).is_ok());
            assert!(validate_initial_buttons(panel, &[(19, true), (19, false)]).is_ok());
            for input in [
                &[(19, false)][..],
                &[(21, true), (21, true)][..],
                &[(0, true)][..],
                &[(255, true)][..],
            ] {
                assert!(validate_initial_buttons(panel, input).is_err());
            }
        }
    }
}

#[cfg(test)]
mod reset_tests {
    use super::*;

    #[test]
    #[ignore = "requires DT2 1.17 and DN2 1.12 firmware"]
    fn guest_flash_receipt_identifies_the_sealed_container_and_its_boot_image() {
        let firmware_dir = std::env::var_os("DIGI_FIRMWARE_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../firmware"));
        for filename in ["Digitakt_II_OS1.17.syx", "Digitone_II_OS1.12.syx"] {
            let stock = std::fs::read(firmware_dir.join(filename)).unwrap();
            let mut flash = patchkit::flash::container_of(&stock).unwrap();
            let container_sha256 = firmware::sha256_hex(&flash);
            flash.extend(std::iter::repeat_n(0xff, 0x10000));
            let (image, boot) = FlashBoot::read(&flash, &stock, 13).unwrap();
            assert_eq!(image, stock);
            assert_eq!(
                boot.receipt(),
                json!({
                    "from_epoch": 13,
                    "container_sha256": container_sha256,
                    "syx_sha256": firmware::sha256_hex(&stock),
                })
            );
            flash[0x400] ^= 1;
            assert!(FlashBoot::read(&flash, &stock, 14).is_err());
        }
    }

    #[test]
    fn a_same_image_restart_keeps_its_runtime_report() {
        let built =
            json!({"patched": true, "set": "emulator", "image_id": "ab", "has_runtime": true});
        let prepatched = json!({"patched": false, "reason": "the input has a patch record"});
        let skipped = json!({"patched": false, "skipped": "device has no digikit runtime"});
        // first load: the report of the load itself, or none for an image without a record
        assert_eq!(
            load_runtime_report(Some(built.clone()), None),
            Some(built.clone())
        );
        assert_eq!(
            load_runtime_report(Some(prepatched.clone()), None),
            Some(prepatched.clone())
        );
        assert_eq!(load_runtime_report(None, None), None);
        // restart of the installed image with `runtime: true`: the kept report stays
        assert_eq!(
            load_runtime_report(Some(prepatched.clone()), Some(built.clone())),
            Some(built.clone())
        );
        assert_eq!(
            load_runtime_report(None, Some(built.clone())),
            Some(built.clone())
        );
        // a report this load built wins over a kept one (another image has no kept report, so this is a fresh patch of the same bytes)
        let rebuilt = json!({"patched": true, "set": "emulator", "image_id": "cd"});
        assert_eq!(
            load_runtime_report(Some(rebuilt.clone()), Some(built)),
            Some(rebuilt)
        );
        // a load that is not a restart passes no kept report: nothing stale carries over
        assert_eq!(
            load_runtime_report(Some(skipped.clone()), None),
            Some(skipped)
        );
    }

    #[test]
    fn a_patch_record_without_a_build_report_does_not_name_a_recipe() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..");
        // the first stock image in firmware/ that the `device` recipe patches (any device shows the record)
        let mut files: Vec<PathBuf> = std::fs::read_dir(root.join("firmware"))
            .map(|d| d.flatten().map(|e| e.path()).collect())
            .unwrap_or_default();
        files.sort();
        let patched = files.iter().find_map(|path| {
            let stock = std::fs::read(path)
                .ok()
                .filter(|_| path.extension().is_some_and(|e| e == "syx"))?;
            let flash = patchkit::flash::prepare_in_repo(&root, &stock, false, "device").ok()?;
            flash.ok().then_some((stock, flash))
        });
        let Some((stock, flash)) = patched else {
            eprintln!("SKIP: no stock firmware in firmware/ takes the device recipe");
            return;
        };
        assert_eq!(flash.summary_json()["recipe"], "device");

        let bypassed = json!({"runtime": {"patched": false, "set": "emulator"}});
        let patched = installed_runtime_info(&flash.image, &bypassed).unwrap();
        assert_eq!(patched["patched"], false);
        assert_eq!(patched["has_runtime"], true);
        assert!(patched.get("set").is_none());
        assert!(installed_runtime_info(&stock, &bypassed).is_none());
    }

    #[test]
    fn cold_fire_publishes_a_guest_flash_receipt_only_after_a_successful_boot() {
        let (_commands, rx) = mpsc::channel();
        let mut controller = Actor::new(rx, Config::new(None));
        let (reply, _result) = mpsc::channel();
        let flashed = b"flashed image";
        for (image, result, publishes) in [
            (
                flashed.as_slice(),
                Err(RpcError::new(code::GUEST_FAULT, "boot failed")),
                false,
            ),
            (b"replacement image", Ok(json!({"booted": true})), false),
            (flashed, Ok(json!({"booted": true})), true),
        ] {
            controller.loaded = Some(Loaded::stock(image.to_vec(), None));
            controller
                .start_job(
                    JobKind::Boot {
                        cache: None,
                        limit: BOOT_LIMIT,
                    },
                    &reply,
                    None,
                    json!({}),
                    "firmware.load",
                )
                .unwrap();
            controller.job.as_mut().unwrap().flash_boot = Some(FlashBoot {
                from_epoch: 7,
                container_sha256: "a".repeat(64),
                syx_sha256: firmware::sha256_hex(flashed),
            });
            assert!(controller.flash_boot.is_none());
            controller.finish_job(result);
            assert_eq!(controller.flash_boot.is_some(), publishes);
        }
    }

    #[test]
    fn usb_midi_with_an_epoch_requires_the_same_idle_runtime() {
        let (_commands, rx) = mpsc::channel();
        let mut controller = Actor::new(rx, Config::new(None));
        controller.epoch = 4;
        let current = json!({"epoch": 4, "bytes": "f0f7"});
        let stale = json!({"epoch": 3, "bytes": "f0f7"});
        let unscoped = json!({"bytes": "f0f7"});
        let (reply, _result) = mpsc::channel();
        controller
            .start_job(JobKind::Steps { end: 1 }, &reply, None, json!({}), "step")
            .unwrap();

        for (method, params, expected) in [
            ("midi.usb.in", &stale, code::STALE_SESSION),
            ("midi.usb.in", &current, code::BUSY),
            ("midi.usb.in", &unscoped, code::NO_FIRMWARE),
            ("midi.in", &stale, code::NO_FIRMWARE),
        ] {
            let error = controller.rpc_midi_in(method, &Params(params)).unwrap_err();
            assert_eq!(error.code, expected);
        }
        controller.job = None;
        let error = controller
            .rpc_midi_in("midi.usb.in", &Params(&current))
            .unwrap_err();
        assert_eq!(error.code, code::NO_FIRMWARE);
    }

    #[test]
    fn job_cancel_ends_a_stepping_job_with_cancelled() {
        let (_commands, rx) = mpsc::channel();
        let mut controller = Actor::new(rx, Config::new(None));
        let (reply, result) = mpsc::channel();
        controller
            .start_job(JobKind::Steps { end: 100 }, &reply, None, json!({}), "step")
            .unwrap();
        assert_eq!(controller.cancel_job(), Some("step"));
        assert!(controller.job.is_none());
        let error = result.try_recv().unwrap().unwrap_err();
        assert_eq!(error.code, code::CANCELLED);
    }

    #[test]
    #[ignore = "requires DT2 1.17 and DN2 1.12 firmware"]
    fn cf_reset_restores_card_and_kept_ram_before_boot_without_using_the_main_cache() {
        // These controller transitions do not execute guest instructions.
        let (_commands, rx) = mpsc::channel();
        let mut controller = Actor::new(rx, Config::new(None));
        let (reply, result) = mpsc::channel();
        controller
            .start_job(JobKind::Steps { end: 100 }, &reply, None, json!({}), "step")
            .unwrap();
        controller.reset_pending = true;
        controller.handle_reset();
        assert_eq!(
            result.try_recv().unwrap().unwrap()["runtime_replaced"],
            true
        );
        assert!(controller.job.is_none() && controller.reset_pending);
        controller
            .start_job(
                JobKind::Boot {
                    cache: None,
                    limit: BOOT_LIMIT,
                },
                &reply,
                None,
                json!({}),
                "firmware.load",
            )
            .unwrap();
        controller.boot_resets = 8;
        controller.mode = Mode::Free;
        controller.handle_reset();
        assert_eq!(controller.boot_resets, 9);
        assert!(
            controller.mode == Mode::Paused
                && controller.job.is_none()
                && !controller.reset_pending
        );
        assert_eq!(
            result.try_recv().unwrap().unwrap_err().code,
            code::GUEST_FAULT
        );
        let root = Path::new(env!("CARGO_MANIFEST_DIR"))
            .ancestors()
            .nth(3)
            .unwrap();
        for (env, file) in [
            ("DT2_SYX", "Digitakt_II_OS1.17.syx"),
            ("DN2_SYX", "Digitone_II_OS1.12.syx"),
        ] {
            let path = std::env::var_os(env)
                .map(PathBuf::from)
                .unwrap_or_else(|| root.join("firmware").join(file));
            assert!(
                path.is_file(),
                "required firmware missing: {}",
                path.display()
            );
            let bytes = std::fs::read(path).unwrap();
            let new = Analysis::of(&bytes).unwrap();
            let base_sha = firmware::sha256_hex(&bytes);
            let registry = plusdrive_format::device_profile::Registry::load().unwrap();
            let (device, _) = registry.identify(&base_sha).unwrap();
            let (base, size) = device.keep_ram.unwrap();
            let ram: Vec<u8> = (0..size).map(|i| (i % 251) as u8).collect();
            let mut sector = emmc_card::CardOverlaySector {
                sector: 17,
                written: [0; 64],
                data: [0; 512],
            };
            sector.written[0] = 3;
            sector.data[0] = 0xa5; // Includes an explicitly written zero at byte 1.
            let overlay = vec![sector];
            let dir =
                std::env::temp_dir().join(format!("digi-cf-reset-{}-{env}", std::process::id()));
            let mut config = Config::new(None);
            config.run_dir = dir.clone();
            let (_tx, rx) = mpsc::channel();
            let mut actor = Actor::new(rx, config);
            let cache = dir
                .join("patched")
                .join(format!("{}.snap", new.main_sha256().unwrap()));
            std::fs::create_dir_all(cache.parent().unwrap()).unwrap();
            std::fs::write(&cache, b"initial cache must remain untouched").unwrap();
            actor.reset_overlay = Some(overlay.clone());
            actor.reset_ram = Some(ram.clone());
            let (reply, result) = mpsc::channel();
            let mut report = json!({});
            actor.reset_ram = Some(vec![0; 3]);
            assert!(
                actor
                    .load_patched(
                        bytes.clone(),
                        None,
                        new.clone(),
                        base_sha.clone(),
                        Some(bytes.clone()),
                        &mut report,
                        "cold",
                        None,
                        &reply
                    )
                    .is_err()
            );
            assert_eq!(
                actor.reset_overlay.as_ref(),
                Some(&overlay),
                "failed construction keeps captured card state"
            );
            assert_eq!(
                actor.reset_ram.as_deref(),
                Some(&[0; 3][..]),
                "failed construction keeps captured RAM"
            );
            actor.reset_ram = Some(ram.clone());
            assert!(
                actor
                    .load_patched(
                        bytes.clone(),
                        None,
                        new.clone(),
                        base_sha.clone(),
                        Some(bytes.clone()),
                        &mut report,
                        "auto",
                        None,
                        &reply
                    )
                    .unwrap()
            );
            let runtime = actor.runtime.as_mut().unwrap();
            assert_eq!(
                runtime.elapsed_instructions(),
                0,
                "retained state precedes boot"
            );
            assert_eq!(runtime.peek_ram(base, size), ram);
            assert_eq!(
                runtime.card_overlay(),
                overlay,
                "blank-card writes survive reset"
            );
            assert!(
                report.get("cache_note").is_none(),
                "reset must not read the cache"
            );
            assert!(
                matches!(
                    actor.job.as_ref().unwrap().kind,
                    JobKind::Boot { cache: None, .. }
                ),
                "reset must not write the cache when ready"
            );
            assert!(actor.reset_overlay.is_none() && actor.reset_ram.is_none());
            assert_eq!(
                std::fs::read(&cache).unwrap(),
                b"initial cache must remain untouched"
            );
            actor.job = None;
            actor.mode = Mode::Paused;
            actor.soft_reset();
            assert!(
                actor.mode == Mode::Free,
                "guest reset resumes free running after the boot job"
            );
            let runtime = actor.runtime.as_mut().unwrap();
            assert_eq!(runtime.elapsed_instructions(), 0);
            assert_eq!(runtime.peek_ram(base, size), ram);
            assert_eq!(runtime.card_overlay(), overlay);
            assert!(matches!(
                actor.job.as_ref().unwrap().kind,
                JobKind::Boot { cache: None, .. }
            ));
            actor.boot_resets = 7;
            actor.reset_pending = true;
            actor.handle_reset();
            assert_eq!(actor.boot_resets, 8, "the eighth reset still starts a boot");
            assert!(actor.job.is_some() && !actor.reset_pending);
            assert_eq!(actor.runtime.as_ref().unwrap().elapsed_instructions(), 0);
            actor.job.as_mut().unwrap().reply = reply.clone();
            actor.loaded.as_mut().unwrap().card = Some(dir.join("missing-card.img"));
            actor.soft_reset();
            assert!(
                result.try_recv().unwrap().is_err(),
                "terminal reset failure replies to the original boot caller"
            );
            assert!(
                actor.reset_overlay.is_none() && actor.reset_ram.is_none(),
                "terminal reset state cannot leak into a new load"
            );
            actor.job = None;
            actor
                .load_patched(
                    bytes,
                    None,
                    new,
                    base_sha,
                    None,
                    &mut json!({}),
                    "cold",
                    None,
                    &reply,
                )
                .unwrap();
            assert!(
                matches!(&actor.job.as_ref().unwrap().kind, JobKind::Boot { cache: Some(path), .. } if path == &cache),
                "ordinary initial cold boots still save the MAIN cache"
            );
            assert_eq!(
                actor.boot_resets, 0,
                "independent loads start a fresh reset sequence"
            );
            let runtime = actor.runtime.as_mut().unwrap();
            assert!(
                runtime.card_overlay().is_empty(),
                "fresh default card has none of the failed reset's writes"
            );
            assert_ne!(
                runtime.peek_ram(base, size),
                ram,
                "failed reset RAM is not reused"
            );
            std::fs::remove_dir_all(dir).unwrap();
        }
    }
}

#[cfg(test)]
mod mem_write_tests {
    use super::decode_hex;

    #[test]
    fn hex_decodes_bytes_and_refuses_bad_text() {
        assert_eq!(decode_hex("").unwrap(), Vec::<u8>::new());
        assert_eq!(decode_hex("00ff7A10").unwrap(), [0, 0xff, 0x7a, 0x10]);
        assert!(decode_hex("abc").is_err(), "odd length");
        assert!(decode_hex("zz").is_err(), "not hex");
        assert!(decode_hex("é1").is_err(), "not ASCII");
    }
}

#[cfg(test)]
mod framebuffer_tests {
    use super::*;

    #[test]
    fn a_rejected_load_keeps_the_dsp_choice() {
        let (_commands, rx) = mpsc::channel();
        let mut actor = Actor::new(rx, Config::new(None));
        let (reply, _answers) = mpsc::channel();
        let before = actor.dsp;
        let params = json!({"replace": true, "dsp": !before});
        let e = actor
            .firmware_load(&Params(&params), b"not firmware".to_vec(), &reply)
            .unwrap_err();
        assert_eq!(e.code, code::FIRMWARE_REJECTED);
        assert_eq!(actor.dsp, before);
    }

    #[test]
    fn source_is_validated_before_runtime_access_with_current_as_default() {
        let (_commands, rx) = mpsc::channel();
        let mut actor = Actor::new(rx, Config::new(None));
        for params in [json!({"source":"history"}), json!({"source":true})] {
            assert_eq!(
                actor.rpc_framebuffer(&Params(&params)).unwrap_err().code,
                code::BAD_PARAMS
            );
        }
        for params in [
            json!({}),
            json!({"source":"current"}),
            json!({"source":"intro"}),
        ] {
            assert_ne!(
                actor.rpc_framebuffer(&Params(&params)).unwrap_err().code,
                code::BAD_PARAMS
            );
        }
    }
}

#[cfg(test)]
mod ddr_monitor_tests {
    use super::*;

    #[test]
    fn ddr_monitor_bad_params_are_rejected_before_runtime_access() {
        let (_commands, rx) = mpsc::channel();
        let mut actor = Actor::new(rx, Config::new(None));
        for params in [
            json!({"action":"unknown"}),
            json!({"action":3}),
            json!({"action":"arm"}),
            json!({"action":"arm","start":0x80000000u64,"end":0x100000000u64}),
            json!({"action":"arm","start":0x7fffffffu64,"end":0x80000004u64}),
            json!({"action":"arm","start":0x80000000u64,"end":0x80000000u64}),
            json!({"action":"arm","start":0x80000000u64,"end":0xa0000001u64}),
        ] {
            assert_eq!(
                actor
                    .rpc_dsp_ddr_monitor(&Params(&params))
                    .unwrap_err()
                    .code,
                code::BAD_PARAMS
            );
        }
        // Omitted action is status, and valid commands reach the ordinary
        // no-firmware error rather than being rejected as malformed.
        for params in [
            json!({}),
            json!({"action":"clear"}),
            json!({"action":"disarm"}),
            json!({"action":"arm","start":0x80000000u64,"end":0xa0000000u64}),
        ] {
            assert_ne!(
                actor
                    .rpc_dsp_ddr_monitor(&Params(&params))
                    .unwrap_err()
                    .code,
                code::BAD_PARAMS
            );
        }
    }
}

/// The `bytes` (hex string or array of numbers) or `file` of the input methods.
fn bytes_param(p: &Params) -> Result<Vec<u8>, RpcError> {
    let data = match (p.get("bytes"), p.opt_str("file")?) {
        (Some(Value::String(hex)), None) => {
            let digits: Vec<u8> = hex.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
            if digits.len() % 2 != 0 || !digits.iter().all(u8::is_ascii_hexdigit) {
                return Err(RpcError::bad_params(
                    "bytes is an even number of hex digits",
                ));
            }
            digits
                .chunks(2)
                .map(|c| u8::from_str_radix(std::str::from_utf8(c).unwrap_or("0"), 16).unwrap_or(0))
                .collect::<Vec<u8>>()
        }
        (Some(Value::Array(items)), None) => items
            .iter()
            .map(|v| v.as_u64().and_then(|n| u8::try_from(n).ok()))
            .collect::<Option<Vec<u8>>>()
            .ok_or_else(|| RpcError::bad_params("bytes holds numbers 0..255"))?,
        (None, Some(path)) => {
            std::fs::read(path).map_err(|e| RpcError::io(format!("{path}: {e}")))?
        }
        _ => {
            return Err(RpcError::bad_params(
                "give bytes (hex string or array) or file",
            ));
        }
    };
    Ok(data)
}
