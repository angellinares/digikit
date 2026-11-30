use std::collections::{BTreeMap, BTreeSet, VecDeque};

use coldfire::{Bus, Cpu, InterruptPolicy};
use dt2_firmware_loader::{decode_syx, parse};
use emmc_card::{Card, CardIdentity};
use machine::{Board, CompletionEvent, CompletionPolicy, Time, TimerPolicy};
use plusdrive_format::build_sample_image;
use serde::Serialize;

use crate::capture::Dspi2Capture;
use crate::common::*;
use crate::dspi1_status::DSPI1_SR;
use crate::flash_hle::*;
use crate::fs_check::*;
use crate::guard::{GuardHit, GuardRange, GuardReport};
use crate::peer_service::*;
use crate::ram_clear::RamClear;
use crate::softfloat::{ExecutionPolicy, SoftfloatAbi, SoftfloatCounts};
#[cfg(feature = "diagnostic-events")]
use crate::telemetry::EventKind;
use crate::telemetry::{DiagnosticReport, Mark, Position, Recorder};
use coldfire::fused::Loop;

mod call;
pub use call::{CallResult, CallSpec};

/// `Emulator::peer_report`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct PeerReport {
    pub stream_bytes: u64,
    /// Each image the peer was sent: length and SHA-256.
    pub images: Vec<(usize, String)>,
    pub doorbell_edges: u64,
    pub irq4_delivered: u64,
    /// Audio frame interrupts MAIN took (peer CPU mode).
    pub frames_delivered: u64,
    /// Times the frame deadline was moved to now because it lagged by a period or more (a restore or a long masked stretch).
    pub frame_resyncs: u64,
    /// Frame deadlines that passed (`frames_delivered + frames_merged + frames_dropped`, plus one while a frame waits).
    pub frames_due: u64,
    /// Frames lost because MAIN had not taken the previous one.
    pub frames_merged: u64,
    /// Frames a resync skipped.
    pub frames_dropped: u64,
    /// Blocks captured (`captured_frames / frame_samples`; 0 without `[emulator.peer_audio]`).
    pub blocks_captured: u64,
    /// Doorbell edges the capture ignored as less than half a frame after the last read.
    pub edges_skipped: u64,
    /// Doorbell edges whose block could not be read (the audio channel was not set up, or a ring word was unmapped).
    pub blocks_failed: u64,
    /// The peer CPU (`[emulator] peer = "coldfire"`), once started.
    pub cpu: Option<PeerCpuReport>,
}

/// What the peer CPU did (`Emulator::peer_report`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct PeerCpuReport {
    pub icount: u64,
    pub pc: u32,
    pub frames_raised: u64,
    pub frames_taken: u64,
    /// Instructions the frame interrupt handler ran, summed and the largest single run.
    pub isr_instructions: u64,
    pub isr_max: u64,
    /// Peer GPIO pin changes MAIN saw as IRQ4.
    pub pin_edges: u64,
    /// Bytes the peer's eDMA moved.
    pub dma_bytes: u64,
    /// Accesses to addresses the peer map does not have.
    pub faults: usize,
    /// Host wall time spent running the peer core, in nanoseconds (0 in the browser build).
    pub wall_ns: u64,
    /// Native kernel runs, the instructions in them (the peer's `icount` counts them too), and the instructions a `DIGI_CF_NATIVE=check` run
    /// compared with the interpreter.
    pub native_runs: u64,
    pub native_insns: u64,
    pub native_checked_insns: u64,
    /// The first accesses outside the peer's map: "pc address size R/W".
    pub first_faults: Vec<String>,
    /// With `DIGI_PEER_PROFILE=1`: the busiest 64-byte code buckets of the frame handler, "address count".
    pub isr_profile: Vec<String>,
}

/// Captured PCM kept for a consumer that is late (about ten seconds), in stereo frames.
const PCM_QUEUE_FRAMES: usize = 480_000;

/// MAIN ticks between two peer slices: the two CPUs run in lock step at this granularity (deterministic).
const PEER_SLICE: u64 = 2048;

/// ENDPTCTRL2 of the USB controller (the RX enable bit is 0x80).
const USB_ENDPTCTRL2: u32 = 0xfc0b_01c8;

/// The guest address of byte `at` of a transfer whose dTD has this page array (page 0 pointer with the start offset in its low 12 bits, then four pages).
fn dtd_addr(pages: &[u32; 5], at: usize) -> u32 {
    let abs = at as u32 + (pages[0] & 0xfff);
    let page = ((abs / 4096) as usize).min(4);
    (pages[page] & !0xfff).wrapping_add(abs % 4096)
}

/// Whether the USB bus master reaches `addr` through the crossbar (MCF5441x memory map): DDR at 0x4000_0000 with its uncached alias
/// at +0x0800_0000, and the internal SRAM backdoor at 0x8000_0000. Other addresses give a bus error to the DMA.
fn usb_dma_reachable(addr: u32) -> bool {
    matches!(addr, 0x4000_0000..=0x4fff_ffff | 0x8000_0000..=0x8bff_ffff)
}

/// Doorbell edges the capture did not turn into a block.
#[derive(Default)]
struct CaptureLoss {
    /// Edges with no new delivered frame since the last read.
    skipped: u64,
    /// Edges whose block could not be read.
    failed: u64,
}

/// Reads one audio frame of MAIN's output (finding 136 "Audio"): the half of the converter ring that the engine tick filled for the frame
/// that just ended, named by the TCD of the audio channel (`[emulator.peer_audio]`). It runs at the peer's doorbell edge, which MAIN's
/// frame handler makes once per frame before the next tick starts. One block is read per delivered frame: an edge in a frame that was
/// already read (a handler that preempted a tick) is not read twice.
fn capture_peer_audio(
    board: &mut Board,
    audio: Option<&device_profile::PeerAudio>,
    last_frame: &mut u64,
    pcm: &mut std::collections::VecDeque<f32>,
    frames: &mut u64,
    loss: &mut CaptureLoss,
) {
    let Some(audio) = audio else {
        return;
    };
    let delivered = board.peer().map_or(0, |peer| peer.frames_delivered);
    if delivered <= *last_frame {
        loss.skipped += 1;
        return;
    }
    *last_frame = delivered;
    let tcd = periph::edma::tcd_offset(usize::from(audio.dma_channel));
    let regs = &board.dma.edma_regs;
    let (ring, words, count) = (
        regs.u32_at(tcd + periph::edma::SADDR),
        regs.u32_at(tcd + periph::edma::NBYTES) / 4,
        u32::from(regs.u16_at(tcd + periph::edma::BITER) & 0x1ff),
    );
    if words == 0 || count < 2 {
        loss.failed += 1;
        return;
    }
    let half = count / 2;
    let base = ring.wrapping_add(half * words * 4);
    let scale = 1.0 / (1u64 << (audio.bits - 1)) as f32;
    for frame in 0..half {
        for slot in audio.slots {
            let at = base.wrapping_add((frame * words + u32::from(slot)) * 4);
            let Some(word) = board.peer_ram_word(at) else {
                loss.failed += 1;
                return;
            };
            // Right-aligned signed `bits` bits in a 32-bit word.
            let shift = 32 - u32::from(audio.bits);
            let value = ((word << shift) as i32) >> shift;
            pcm.push_back(value as f32 * scale);
        }
        if pcm.len() > PCM_QUEUE_FRAMES * 2 {
            pcm.pop_front();
            pcm.pop_front();
        }
    }
    *frames += u64::from(half);
}

/// The rules the controller applies when a dTD is primed (manual 24-49, 24-54, 24-71): the dTD is 32-byte aligned and its 28 bytes stay in one
/// 4 KiB page, page pointer 0 is reachable, the total bytes fit the five pages from the start offset, and an OUT transfer is a multiple of the
/// bulk max packet (512). `None` when the dTD is fine, else the rule and the values.
fn dtd_prime_fault(dtd: u32, token: u32, pages: &[u32; 5], out: bool) -> Option<String> {
    let total = (token >> 16) & 0x7fff;
    if dtd & 0x1f != 0 || (dtd & 0xfff) + 28 > 0x1000 {
        return Some(format!(
            "dTD {dtd:#010x} is not 32-byte aligned or crosses a 4 KiB page"
        ));
    }
    if !usb_dma_reachable(pages[0]) {
        return Some(format!(
            "dTD {dtd:#010x} page pointer 0 = {:#010x}: not reachable by the USB bus master",
            pages[0]
        ));
    }
    let room = 0x5000 - (pages[0] & 0xfff);
    if total > room {
        return Some(format!(
            "dTD {dtd:#010x} total bytes {total:#x} exceed {room:#x}, the room of five pages from offset {:#x}",
            pages[0] & 0xfff
        ));
    }
    if out && total % 512 != 0 {
        return Some(format!(
            "dTD {dtd:#010x} OUT total bytes {total:#x} is not a multiple of 512"
        ));
    }
    None
}

/// The fault of an EP2 IN transfer of `len` bytes cut into packets of `max_packet`: a packet after the first longer than 64 bytes. The rule is
/// measured on hardware (1024 = 512 + 512 wedged the controller; 513 = 512 + 1 worked) and kept conservative. `None` when the transfer is fine.
fn in_packet_fault(max_packet: usize, len: usize) -> Option<String> {
    let max_packet = max_packet.max(1);
    let mut start = max_packet;
    let mut k = 1;
    while start < len {
        let n = (len - start).min(max_packet);
        if n > 64 {
            return Some(format!(
                "packet {k} of {n} bytes after a full one: the 64-byte TX buffer cannot stream back-to-back packets (measured on the DN2)"
            ));
        }
        start += max_packet;
        k += 1;
    }
    None
}

/// The page pointers a packet of `len` bytes at byte `start` of a transfer uses. Inferred from a hardware observation (a 4096-byte EP2 IN transfer
/// with page pointers 1 to 4 = 0 wedged the controller; 1, 511, 512 and 513 bytes worked), not stated by the manual: every packet, a zero-length
/// one too, is moved through the pointer of the 4 KiB page its start position falls in, and a data packet that crosses a page boundary also uses
/// the next pointer. A pointer in use must be reachable by the USB bus master. `None` when all are, else a message.
fn dtd_packet_fault(pages: &[u32; 5], start: usize, len: usize) -> Option<String> {
    let offset = (pages[0] & 0xfff) as usize;
    let first = (start + offset) / 4096;
    let last = (start + offset + len.max(1) - 1) / 4096;
    for k in first..=last {
        let pointer = if k > 4 {
            return Some(format!(
                "packet at byte {start} uses page pointer {k}: a dTD has five"
            ));
        } else if k == 0 {
            pages[0]
        } else {
            pages[k] & !0xfff
        };
        if !usb_dma_reachable(pointer) {
            return Some(format!(
                "packet at byte {start} uses page pointer {k} = {pointer:#010x}: not reachable by the USB bus master"
            ));
        }
    }
    None
}

/// `data` stored at byte `at` of the transfer: one write per page it touches.
fn dtd_segments(pages: &[u32; 5], at: usize, data: &[u8]) -> Vec<(u32, Vec<u8>)> {
    let mut out = vec![];
    let mut done = 0;
    while done < data.len() {
        let addr = dtd_addr(pages, at + done);
        let room = 4096 - (addr & 0xfff) as usize;
        let n = room.min(data.len() - done);
        out.push((addr, data[done..done + n].to_vec()));
        done += n;
    }
    out
}

/// Instructions between two deliveries of the vendor bulk endpoint: one 16 KiB high-speed transfer (32 packets in three microframes of 16,500).
const BULK_PERIOD: u64 = 49_500;

/// The next queued item is the second half of a completion (a callback call): it follows at once.
fn follow_is_due(queue: &std::collections::VecDeque<crate::midi::UsbItem>) -> bool {
    matches!(queue.front(), Some(crate::midi::UsbItem::Call(..)))
}

/// The interrupt level at which USB MIDI input is handed to the firmware (`service_usb`), and so the mask that holds it back.
const USB_LEVEL: u8 = 5;
const CHUNK_MAX: u32 = 250_000;
const CAPTURE_BUS_TRACE: bool = false;
const ACCELERATE_RAM_CLEAR: bool = true;
const SET_PIXEL_SIG: &str = "2f032f02206f000c222f0010202f00144a816d4c4a806d48b2a800046c42b0a800086c3c43e8000c761f4c1118002400ea82c680202f001820680010d282e589";
const TCD34_BASE: u32 = 0xfc04_5440;
const TCD34_DADDR: u32 = TCD34_BASE + 0x10;
const RX_VECTOR: u8 = 154;
/// Board RAM window the core may fetch from outside MAIN: SDRAM (DDR, ACR0) and internal SRAM.
const RAM_EXEC_START: u32 = 0x4000_0000;
const RAM_EXEC_END: u32 = 0x8c00_0000;

#[derive(Clone, Debug, Serialize)]
pub struct Status {
    pub device: String,
    pub version: String,
    pub icount: u64,
    pub pc: u32,
    pub ready: bool,
    pub phase: String,
    pub error: Option<String>,
    pub frame_revision: u64,
    pub frame_source: Option<String>,
    /// Front-panel LED revision (see `panel_leds`); `Snapshot::leds` follows it.
    pub led_revision: u32,
    pub main_ui_reached: bool,
    pub filesystem_verified: Option<bool>,
    pub input_ready: bool,
    pub input_pending: usize,
    pub input_irqs: u64,
    /// Passes through the resolved main-loop PC since boot: the guest's heartbeat.
    pub mainloop_hits: u64,
    /// The resolved main-loop PC (the address counted by `mainloop_hits`).
    pub mainloop_pc: u32,
    /// `running`, `stopped` (waiting in STOP for an interrupt) or `halted`.
    pub cpu_state: &'static str,
    /// Actual CPU steps, excluding analytic idle and reset-clear batches.
    pub interpreted_instructions: u64,
    pub idle_fast_forwarded_instructions: u64,
    pub ram_clear_fast_forwarded_instructions: u64,
    /// Write-guard hits so far (`set_write_guards`); 0 when no guards are armed.
    pub guard_hits: u64,
    pub flash_hle_calls: u64,
    pub softfloat_hle_calls: u64,
    pub softfloat: SoftfloatCounts,
    pub softfloat_available: bool,
    pub softfloat_reason: Option<String>,
    pub oracle_ticks: u64,
    pub execution_policy: ExecutionPolicy,
    pub clock_description: String,
    /// The guest wrote SOFTRST to RCM.RCR: a restart of the boot is due (the controller does it for a patched build).
    pub soft_reset: bool,
}

#[derive(Clone, Debug, Serialize)]
pub struct Snapshot {
    pub status: Status,
    pub frame: Option<Vec<u8>>,
    /// The 64 panel LED values as 128 hex digits, only when `status.led_revision` changed since the
    /// last snapshot that carried them.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub leds: Option<String>,
    /// The 64 RGB LED values (r, g, b each) as 384 hex digits, sent with `leds` once any is set.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rgb: Option<String>,
    /// Set when `emu_step` only reported because something else steps the
    /// guest (free running, paused, a job); the webview then polls once per
    /// display frame instead of at once.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub polled: bool,
}

/// The registers at one execution of a PC `record_regs_at` names.
#[derive(Clone, Copy, Debug, Serialize)]
pub struct RegHit {
    pub pc: u32,
    pub icount: u64,
    pub d: [u32; 8],
    pub a: [u32; 8],
    /// The four longwords at A7: on a function's first instruction, the
    /// first is the return address, so it names the caller.
    pub stack: [u32; 4],
}

/// How many executions `record_regs_at` keeps; later ones are counted only.
pub const REG_LOG_MAX: usize = 4096;

/// A routine the host asks the guest to run: when the guest itself next reaches
/// `at`, the registers are saved, each `data` block is written, `args` are pushed
/// (C order, the first nearest the return address) with `at` as the return
/// address, and the CPU jumps to `func`. When it returns to `at` with the stack
/// back where the call left it, every register is restored and the guest carries
/// on as if nothing ran. Choose `at` in the task whose context the routine needs
/// (`call_function` runs a routine from the host's own stack instead).
///
/// A data block at `GuestCall::STACK` goes on the guest's own stack, below the
/// arguments, which is mapped wherever the guest runs; any argument equal to
/// `STACK` is then replaced by the block's address.
#[derive(Clone, Debug)]
pub struct GuestCall {
    pub at: u32,
    pub func: u32,
    pub args: Vec<u32>,
    pub data: Vec<(u32, Vec<u8>)>,
}

impl GuestCall {
    pub const STACK: u32 = 0xFFFF_FFF0;
}

/// The bytes a guest routine was handed, captured on its first instruction: the
/// first four stack arguments, and `len` bytes from the pointer in argument `buf`.
#[derive(Clone, Debug, Serialize)]
pub struct Capture {
    pub pc: u32,
    pub icount: u64,
    pub args: [u32; 4],
    pub bytes: Vec<u8>,
}

/// The most bytes one capture copies; a longer length is cut.
pub const CAPTURE_MAX: usize = 1 << 16;

struct ActiveCall {
    at: u32,
    sp_after: u32,
    d: [u32; 8],
    a: [u32; 8],
}

/// Persistent, bounded Oracle diagnostic state. It has no host I/O and does
/// not claim a hardware or interrupt-device model.
pub struct Emulator {
    /// Guest instructions per emulated second, resolved once at creation (`clock::resolve_ips`).
    ips: u64,
    main: Vec<u8>,
    cpu: Cpu,
    bus: LoggingBus<CAPTURE_BUS_TRACE>,
    telemetry: Recorder,
    #[cfg(feature = "diagnostic-events")]
    dspi_frames_observed: u64,
    device: String,
    version: String,
    contract: device_profile::ReadinessContract,
    task_create: u32,
    mainloop: u32,
    job_pump: u32,
    panel_diff: u32,
    fb_front: u32,
    flash_read: u32,
    /// MAIN OS's sector erase and page program (`None` where the signature is not found): the OS upgrade's writes go to `flash`.
    flash_erase: Option<u32>,
    flash_program: Option<u32>,
    flash_writes: FlashWrites,
    flash: Vec<u8>,
    fs_worker: Option<(u32, u32, u32, u32)>,
    /// RAM words (mounted, state, checked) that tell whether the filesystem check is needed; resolved with `fs_worker`.
    fs_flags: Option<(u32, u32, u32)>,
    intro_done: u32,
    intro_callback_return: u32,
    display_start: u32,
    set_pixel: u32,
    uart_wait: u32,
    uart_handler: u32,
    current_tcb_addr: u32,
    idle_spins: BTreeSet<u32>,
    /// Counting idle loops found in the running guest: `addq.l #1,(counter).l`
    /// then `bra.s` back to it (`52 b9 <counter> 60 f8`), keyed by the `addq`
    /// address, with the counter address. Learned from the PC at chunk starts
    /// (the code may be placed at run time), never from a fixed address.
    count_spins: BTreeMap<u32, u32>,
    /// Over-approximate bitset (one bit per halfword of the main image) of
    /// every PC the per-instruction observers compare against; a miss lets
    /// `step_once` skip all of those exact comparisons.
    watch: Vec<u64>,
    idle_passes: u64,
    task_create_hits: u64,
    mainloop_hits: u64,
    job_pump_hits: u64,
    intro_done_hits: u64,
    display_start_hits: u64,
    mainloop_tcb: u32,
    fs_starts: u64,
    fs_completions: u64,
    fs_last_complete: Option<u64>,
    fs_success_result: Option<bool>,
    fs_clear_pending: Option<(u32, u32, u32)>,
    fs_active: bool,
    frames: FrameTracker,
    intro_frames: IntroFrameTracker,
    main_frame_latched: bool,
    current_frame: Option<Vec<u8>>,
    frame_source: Option<String>,
    frame_revision: u64,
    emitted_revision: Option<u64>,
    panel_leds: crate::panel_leds::PanelLeds,
    emitted_led_revision: u32,
    // A restore has a new host observer. This is intentionally not saved:
    // serializing it would change a load/save state digest.
    replay_restored_frame: bool,
    delivery_counts: [u64; 256],
    deliveries: Vec<(u16, u8)>,
    delivery_dropped: u64,
    completion_events: u64,
    completion_kind_counts: [u64; 3],
    dma_ranges: u64,
    dma_bytes: u64,
    uart_bytes: u64,
    error: Option<String>,
    panel: device_profile::PanelProfile,
    held_masks: [u8; 16],
    input_packets: VecDeque<u8>,
    input_irqs: u64,
    rx_pending: bool,
    uart_ring_ptr: u32,
    uart_consume: u32,
    uart_callback: u32,
    uart_rx_isr: u32,
    input_ready: bool,
    input_attempted_in_chunk: bool,
    midi: crate::midi::MidiPort,
    policy: ExecutionPolicy,
    softfloat: SoftfloatAbi,
    ram_clear: Option<RamClear>,
    /// Heads of the loops `Cpu::run_fused` runs, with their code bytes
    /// (watched: `run_fast` stops there and tries a fused batch).
    fused_loops: Vec<(u32, Loop, Vec<u8>)>,
    /// Per fused loop: no observed PC inside its body (set by `rebuild_watch`,
    /// the only place `observed_pcs` changes).
    fused_clean: Vec<bool>,
    /// The watched PCs other than fused-loop heads, sorted.
    observed_pcs: Vec<u32>,
    /// Whether `observed_pcs` holds a PC outside the MAIN image (RAM code).
    observed_outside_main: bool,
    /// Where the PC may run outside MAIN. `None`: the board's RAM window.
    /// `Some`: only these `[start, end)` ranges, from the DNFW area of an
    /// image that has no digikit patch record (`dnfw_code_ranges`).
    exec_ranges: Option<Vec<(u32, u32)>>,
    /// Host-requested PC hit counters (`probe_pcs`), for headless diagnosis.
    probe_hits: BTreeMap<u32, u64>,
    /// Host-requested instruction spans between two PCs (`add_span`).
    spans: crate::spans::Spans,
    /// Host-requested PC probe (`set_pc_probe`). See `pcprobe.rs`.
    pc_probe: crate::pcprobe::PcProbe,
    /// Late frame sends (`set_late_send`, off by default).
    late_send: Option<crate::late_send::LateSend>,
    /// The DSPI1 peer's IRQ1 (EPORT, INTC0 source 1) after a transfer; not saved.
    irq1_pending: bool,
    /// A CPU exception runs the guest's handler instead of stopping the run with an error (the digikit runtime's crash capture,
    /// docs/findings/46-digikit-debug.md). Off by default: an exception in the firmware is a bug the harness must see.
    deliver_exceptions: bool,
    /// (probed pc, word at the stack top = return address for a `jsr`) -> (hits, last icount)
    probe_rets: BTreeMap<(u32, u32, u32), (u64, u64)>,
    /// PCs whose registers a host asked to record (`record_regs_at`), and the
    /// record: every execution, up to `REG_LOG_MAX`, then the count only.
    reg_watch: Vec<u32>,
    reg_log: Vec<RegHit>,
    reg_log_dropped: u64,
    /// Host calls not yet started, oldest first, the one running, and how many returned.
    calls: VecDeque<GuestCall>,
    call_active: Option<ActiveCall>,
    calls_done: u64,
    /// (pc, argument holding the buffer, argument holding the length).
    capture_at: Vec<(u32, usize, usize)>,
    captures: Vec<Capture>,
    interpreted_instructions: u64,
    idle_fast_forwarded_instructions: u64,
    ram_clear_fast_forwarded_instructions: u64,
    flash_hle_calls: u64,
    dspi2_capture: Option<Dspi2Capture>,
    /// The peer CPU (`[emulator] peer = "coldfire"`) and the MAIN tick it has run up to. It starts at the first doorbell edge after its
    /// program arrived.
    peer_cpu: Option<Box<machine::peer_cpu::PeerCpu>>,
    peer_started: bool,
    peer_clock: u64,
    peer_pin_edges: u64,
    peer_wall_ns: u64,
    /// `[emulator.peer_audio]`: where MAIN's own mixed output of the peer's voices is read (`capture_peer_audio`).
    peer_audio: Option<device_profile::PeerAudio>,
    /// Stereo frames (interleaved, -1..1) captured and not yet taken by `take_pcm`; bounded at `PCM_QUEUE_FRAMES`.
    pcm: std::collections::VecDeque<f32>,
    pcm_frames: u64,
    /// The delivered-frame number of the last capture (0 before the first).
    pcm_last_frame: u64,
    pcm_loss: CaptureLoss,
    #[cfg(feature = "cf-profile")]
    prof: crate::cfprof::CfProf,
    /// Run-time switch of `prof` (off by default). The recording sites test
    /// it once per `step_chunk`/`run_fast` call, never per instruction.
    #[cfg(feature = "cf-profile")]
    prof_on: bool,
}

impl Emulator {
    pub fn new(syx: &[u8], card: Option<Card>) -> Result<Self, String> {
        Self::new_with_policy(syx, card, ExecutionPolicy::Reference)
    }

    /// Opt-in bounded diagnostic source for the recovered SSI/eDMA chain.
    /// It is intentionally not enabled by normal frontend construction.
    /// Record every ColdFire->DSP DSPI2 frame (replies stay zeros). Call
    /// before stepping; `dspi2_capture_bytes` returns the `.dt2cap` file.
    pub fn record_dspi2(&mut self, source_sha256: &str) {
        let capture = Dspi2Capture::new(&self.device, source_sha256);
        capture.set_icount(self.cpu.icount);
        self.bus.board.dma.peer = capture.peer();
        self.dspi2_capture = Some(capture);
    }

    /// Install the DSP side of the DSPI2 link (opt-in coupling, e.g.
    /// `sharc_peer::SharcPeer`). Replaces any recorder.
    pub fn set_dspi2_peer(&mut self, peer: Box<dyn periph::dspi::Peer>) {
        self.bus.board.dma.peer = peer;
    }

    pub fn dspi2_capture_bytes(&self) -> Option<Vec<u8>> {
        self.dspi2_capture.as_ref().map(Dspi2Capture::bytes)
    }

    /// Guest instructions per emulated second of this emulator.
    pub fn cf_ips(&self) -> u64 {
        self.ips
    }

    pub fn enable_ssi_diagnostic(&mut self, request_hz: u64) -> Result<(), String> {
        if request_hz == 0 || request_hz > 132_000_000 {
            return Err("SSI request clock must be between 1 and 132000000 Hz".into());
        }
        if self.oracle_ticks()? != 0 {
            return Err("SSI diagnostic must be enabled before guest execution".into());
        }
        self.bus
            .board
            .enable_ssi_diagnostic(request_hz, self.ips)
            .then_some(())
            .ok_or_else(|| "SSI diagnostic is already enabled".into())
    }

    fn service_ssi(&mut self, done: u64) -> Result<bool, String> {
        if self.bus.board.dma.ssi.is_none() {
            return Ok(false);
        }
        let delivered = service_ssi(&mut self.bus, &mut self.cpu, done)?;
        if let Some(delivery) = delivered {
            record_deliveries(
                &[delivery],
                &mut self.deliveries,
                &mut self.delivery_counts,
                &mut self.delivery_dropped,
            );
        }
        Ok(delivered.is_some())
    }

    /// `(requests, rx_major_loops, tx_major_loops, rejected_requests)` for
    /// the opt-in SSI diagnostic lane; `None` means it was not enabled.
    pub fn ssi_diagnostic_counters(&self) -> Option<(u64, u64, u64, u64)> {
        let dma = self.bus.board.dma.ssi.as_ref()?;
        Some((
            dma.requests,
            dma.major_loops_rx,
            dma.major_loops_tx,
            dma.rejected_requests,
        ))
    }

    pub fn new_with_policy(
        syx: &[u8],
        card: Option<Card>,
        policy: ExecutionPolicy,
    ) -> Result<Self, String> {
        Self::build(syx, card, policy, None)
    }

    /// Boot a patched build of a known firmware. `base_sha256` names the
    /// unpatched .syx whose profile (device, version, readiness contract,
    /// panel) applies; neither the whole-file digest nor the MAIN digest is
    /// checked, so any MAIN bytes boot if every signature lookup still
    /// resolves (each one fails loudly otherwise).
    /// Ready when the main panel is up, without the filesystem check the firmware runs on a fresh card (a card that an earlier
    /// boot already used can skip it, as after a soft reset).
    pub fn relax_fs_check(&mut self) {
        self.contract = device_profile::ReadinessContract::MainPanelV1;
    }

    pub fn new_patched(syx: &[u8], card: Option<Card>, base_sha256: &str) -> Result<Self, String> {
        Self::build(syx, card, ExecutionPolicy::Reference, Some(base_sha256))
    }

    fn build(
        syx: &[u8],
        card: Option<Card>,
        policy: ExecutionPolicy,
        base_sha256: Option<&str>,
    ) -> Result<Self, String> {
        let firmware = parse(syx).map_err(|e| format!("parse SYX/ELE3: {e}"))?;
        let decoded = decode_syx(syx).map_err(|e| format!("decode SYX transport: {e}"))?;
        let container_start = decoded
            .windows(4)
            .position(|bytes| bytes == b"ELE3")
            .ok_or("ELE3 container missing")?;
        if container_start != firmware.container_offset {
            return Err("loader container offset mismatch".into());
        }
        let container = &decoded[container_start..];
        let mains: Vec<_> = firmware
            .sections
            .iter()
            .filter(|section| section.id == 3)
            .collect();
        if mains.len() != 1 || mains[0].destination != MAIN_LOAD {
            return Err("require exactly one MAIN_OS section 3 at 0x40000400".into());
        }
        let main = mains[0].bytes.clone();
        let entry_offset = usize::try_from(ENTRY - MAIN_LOAD).map_err(|_| "entry below MAIN")?;
        if main.get(entry_offset..entry_offset + 6) != Some(&[0x41, 0xef, 0, 4, 0x23, 0xd0]) {
            return Err("entry prefix verification failed".into());
        }
        let registry = device_profile::Registry::load().map_err(|e| e.to_string())?;
        let (device, profile, _) = match base_sha256 {
            Some(base) => registry.boot_for_base(base),
            None => registry
                .boot_for_main(&digest(syx), &main)
                // A .syx of a known MAIN with another DSP stream has no known file digest.
                .or_else(|e| registry.boot_by_main(&main).ok_or(e))
                // A digikit-patched image names its stock base in its patch record.
                .or_else(|e| match patchkit::verify::patch_record(syx) {
                    Ok(Some(record)) => registry.boot_for_base(&record.base_sha256),
                    _ => Err(e),
                })
                // Another modified build keeps its release's build stamp, section 5 (meta).
                .or_else(|e| {
                    firmware
                        .sections
                        .iter()
                        .find(|section| section.id == 5)
                        .and_then(|meta| {
                            registry.boot_for_stamp(&String::from_utf8_lossy(&meta.bytes))
                        })
                        .unwrap_or(Err(e))
                }),
        }
        .map_err(|e| match e {
            device_profile::RegistryError::UnknownFirmware { sha256 } => format!(
                "this file is not a supported firmware: use a stock {}, a digikit patch of one, or a build of one that keeps its build stamp (SHA-256 {sha256})",
                supported_firmware(&registry)
            ),
            device_profile::RegistryError::UnsupportedBoot { version, .. } => format!(
                "OS {version} does not run in the emulator: use {}",
                supported_firmware(&registry)
            ),
            e => e.to_string(),
        })?;
        let contract = profile
            .readiness_contract
            .ok_or("firmware has no readiness contract")?;
        let panel = device
            .panel
            .clone()
            .ok_or("known firmware has no panel profile")?;
        let task_create = verified_task_create(&main)?;
        let mainloop = unique_signature_data(&main, MAINLOOP_SIG, Some(15))
            .ok_or("mainloop signature ambiguous")?;
        let panel_diff = unique(&main, PANEL_DIFF_SIG, &data_mask(PANEL_DIFF_SIG, None))?;
        let (fb_front, _) = operand_pair(&main, panel_diff)?;
        let job_pump =
            unique_signature(&main, JOB_PUMP_SIG, None).ok_or("job_pump signature ambiguous")?;
        let flash_read = unique(&main, FLASH_READ_SIG, &vec![false; FLASH_READ_SIG.len()])?;
        let flash_erase = unique(&main, FLASH_ERASE_SIG, &data_mask(FLASH_ERASE_SIG, None)).ok();
        let flash_program = unique(
            &main,
            FLASH_PROGRAM_SIG,
            &data_mask(FLASH_PROGRAM_SIG, None),
        )
        .ok();
        let fs_flags = match contract {
            device_profile::ReadinessContract::MainPanelFsCheckV1 => {
                Some(resolve_fs_check_flags(&main)?)
            }
            device_profile::ReadinessContract::MainPanelV1 => None,
        };
        let fs_worker = match contract {
            device_profile::ReadinessContract::MainPanelFsCheckV1 => {
                Some(resolve_fs_worker(&main)?)
            }
            device_profile::ReadinessContract::MainPanelV1 => None,
        };
        let (_, semaphores) = resolve_sd_semaphores(&main)?;
        let (intro_done, _) = resolve_intro_marks(&main)?;
        let intro_callback_return = resolve_intro_callback_return(&main)?;
        let display_start = unique(
            &main,
            &hex("701041f9fc08c000245f13c1fc050050722313c0fc05001d"),
            &data_mask(
                &hex("701041f9fc08c000245f13c1fc050050722313c0fc05001d"),
                None,
            ),
        )?;
        let (uart_wait, uart_handler, uart_ring_ptr, uart_consume, uart_callback, uart_rx_isr) =
            resolve_uart(&main)?;
        let set_pixel = unique(
            &main,
            &hex(SET_PIXEL_SIG),
            &vec![false; SET_PIXEL_SIG.len() / 2],
        )?;
        let (current_tcb_addr, _) = resolve_context_switch(&main)?;

        let card = match card {
            Some(card) => card,
            None => {
                let image = build_sample_image(Vec::new())
                    .map_err(|e| format!("build empty +Drive image: {e:?}"))?
                    .image;
                Card::with_backing(CardIdentity::from_env()?, Some(Box::new(image)))
                    .map_err(|e| format!("empty +Drive card identity: {e:?}"))?
            }
        };
        // This emulator's instruction rate: `DIGI_CF_IPS`, else the device's, else the base.
        let ips = periph::clock::resolve_ips(device.instructions_per_second);
        let mut board = Board::new(card, semaphores, CompletionPolicy::Oracle);
        board.set_cf_ips(ips);
        // The DMA timer counters that run at the bus clock (`Board::enable_dtcn_channels`): the device's
        // `[emulator] free_running_dtcn`, or every channel of `DIGI_DTCN0` (`bus` / `off`) for channel 0.
        let dtcn_mask = dtcn_mask(
            device.free_running_dtcn_mask(),
            std::env::var("DIGI_DTCN0").ok().as_deref(),
        )?;
        board.enable_dtcn_channels(dtcn_mask);
        board
            .enable_sd_gate(false)
            .map_err(|e| format!("SdGateEnable({e:?})"))?;
        board.attach_time(Time::with_dtims(
            TimerPolicy::Oracle,
            vec![3, 2, 0],
            vec![3, 1],
            ips as f64,
        ));
        for base in [0xfc04_8000, 0xfc04_c000, 0xfc05_0000] {
            board
                .write32(base + 0x08, 0)
                .expect("zero Oracle INTC IMRH");
            board
                .write32(base + 0x0c, 0)
                .expect("zero Oracle INTC IMRL");
        }
        let mut forced = BTreeMap::new();
        forced.insert(UART8_USR, 0x0d00_0000);
        forced.insert(DSPI0_SR, 0x1000_00f0);
        forced.insert(DSPI2_SR, 0x9000_0000);
        // Peer CPU board: the engine tick MAIN runs every audio frame pushes words to DSPI1 (0xFC03C000, a serial link to the board's
        // converter logic) and polls SR for the end of the queue (`FUN_4010222a`, bit 28). The transfer is not modelled: it is complete.
        if device.peer == Some(device_profile::PeerModel::Coldfire) {
            forced.insert(DSPI1_SR, 0x9000_0000);
        }
        // `[emulator] board_revision`: the PCB revision byte at FlexBus CS1 address 0.
        if let Some(revision) = device.board_revision {
            forced.insert(0, u32::from(revision) << 24);
        }
        // USB ENDPTFLUSH: the controller clears the flush bits at once; the firmware's disconnect callback polls them without a bound (`FUN_4000436e`).
        forced.insert(0xfc0b_01b4, 0);
        // USB ENDPTPRIME: the controller clears a prime bit as soon as it has read the queue head and set ENDPTSTAT. Priming takes no time in this model
        // (the USB service reads the lists directly), so a prime bit is never pending. ENDPTSTAT is derived from the queue lists (`Board::usb_ep2_status`).
        forced.insert(0xfc0b_01b0, 0);
        board
            .install_forced_mmio(forced)
            .expect("install forced status hooks");
        // TCF and EOQF are a master's flags: EOQF does not function in slave mode (RM p.1189), so a DSPI2 that the guest runs as a
        // slave (MCR MSTR = 0) shows its own register. DSPI1 is not gated: MAIN's earliest boot code polls its EOQF before any MCR write,
        // with the MCR state the board's boot stage leaves, which this model does not have.
        board.install_forced_master_only(&[DSPI2_SR]);
        board.enable_oracle_sdram_faults();
        // `[emulator] peer`: the second CPU's mailbox (window, image stream, doorbell, IRQ4).
        if let Some(model) = device.peer {
            board
                .enable_peer(model == device_profile::PeerModel::Coldfire)
                .map_err(|e| format!("peer window: {e:?}"))?;
            // The audio frame is the half-way interrupt of the audio channel: INTC1, vector 120 + channel.
            if let (Some(audio), Some(peer)) = (&device.peer_audio, board.peer_mut()) {
                peer.frame_vector = 120 + u16::from(audio.dma_channel);
                peer.set_frame_ticks(periph::clock::frame_ticks(
                    ips,
                    audio.sample_rate,
                    audio.frame_samples,
                ));
            }
        }
        map_image(&mut board, &main);
        board
            .map_zeroed_ram_page(STACK & !((PAGE as u32) - 1))
            .expect("map stack RAM");
        let flash = flash_image(
            &main,
            flash_read,
            container,
            device.calibration_record.is_some(),
        )?;
        let idle_spins = main
            .windows(2)
            .enumerate()
            .filter(|(offset, bytes)| offset % 2 == 0 && *bytes == [0x60, 0xfe])
            .map(|(offset, _)| MAIN_LOAD + offset as u32)
            .collect();
        let supported_softfloat = profile.softfloat_abi;
        let softfloat = match policy {
            ExecutionPolicy::Reference => SoftfloatAbi::disabled("reference policy"),
            ExecutionPolicy::SoftfloatAbiV1 => {
                SoftfloatAbi::resolve(&main, supported_softfloat, &board)
            }
        };
        let bus = LoggingBus::new(board, true, true, 160, ENTRY);
        let ram_clear = RamClear::resolve(&main);
        // An image with a DNFW area declares its RAM code; one with a digikit patch
        // record also runs digikit's code from RAM, so it keeps the whole window.
        let exec_ranges = match patchkit::verify::patch_record(syx) {
            Ok(Some(_)) => None,
            _ => dnfw_code_ranges(&main),
        };
        let fused_loops = resolve_fused_loops(&main);
        let mut cpu = Cpu::new();
        cpu.pc = ENTRY;
        cpu.sr = 0x2700;
        cpu.a[7] = STACK;
        let mut emulator = Self {
            ips,
            main,
            cpu,
            bus,
            telemetry: Recorder::default(),
            #[cfg(feature = "diagnostic-events")]
            dspi_frames_observed: 0,
            device: device.short.clone(),
            version: profile.version.clone(),
            contract,
            task_create,
            mainloop,
            job_pump,
            panel_diff,
            fb_front,
            flash_read,
            flash_erase,
            flash_program,
            flash_writes: FlashWrites::default(),
            flash,
            fs_worker,
            fs_flags,
            intro_done,
            intro_callback_return,
            display_start,
            set_pixel,
            uart_wait,
            uart_handler,
            current_tcb_addr,
            idle_spins,
            count_spins: BTreeMap::new(),
            watch: Vec::new(),
            idle_passes: 0,
            task_create_hits: 0,
            mainloop_hits: 0,
            job_pump_hits: 0,
            intro_done_hits: 0,
            display_start_hits: 0,
            mainloop_tcb: 0,
            fs_starts: 0,
            fs_completions: 0,
            fs_last_complete: None,
            fs_success_result: None,
            fs_clear_pending: None,
            fs_active: false,
            frames: FrameTracker::default(),
            intro_frames: IntroFrameTracker::default(),
            main_frame_latched: false,
            current_frame: None,
            frame_source: None,
            frame_revision: 0,
            emitted_revision: None,
            panel_leds: crate::panel_leds::PanelLeds::new(device.led_protocol),
            emitted_led_revision: 0,
            replay_restored_frame: false,
            delivery_counts: [0; 256],
            deliveries: Vec::new(),
            delivery_dropped: 0,
            completion_events: 0,
            completion_kind_counts: [0; 3],
            dma_ranges: 0,
            dma_bytes: 0,
            uart_bytes: 0,
            error: None,
            panel,
            held_masks: [0; 16],
            input_packets: VecDeque::new(),
            input_irqs: 0,
            rx_pending: false,
            uart_ring_ptr,
            uart_consume,
            uart_callback,
            uart_rx_isr,
            input_ready: false,
            input_attempted_in_chunk: false,
            midi: Default::default(),
            policy,
            softfloat,
            ram_clear,
            fused_loops,
            fused_clean: Vec::new(),
            observed_pcs: Vec::new(),
            observed_outside_main: false,
            exec_ranges,
            probe_hits: BTreeMap::new(),
            spans: crate::spans::Spans::default(),
            pc_probe: crate::pcprobe::PcProbe::default(),
            late_send: None,
            irq1_pending: false,
            deliver_exceptions: false,
            probe_rets: BTreeMap::new(),
            reg_watch: Vec::new(),
            reg_log: Vec::new(),
            reg_log_dropped: 0,
            calls: VecDeque::new(),
            call_active: None,
            calls_done: 0,
            capture_at: Vec::new(),
            captures: Vec::new(),
            interpreted_instructions: 0,
            idle_fast_forwarded_instructions: 0,
            ram_clear_fast_forwarded_instructions: 0,
            flash_hle_calls: 0,
            dspi2_capture: None,
            peer_cpu: (device.peer == Some(device_profile::PeerModel::Coldfire))
                .then(|| Box::new(machine::peer_cpu::PeerCpu::new())),
            peer_started: false,
            peer_clock: 0,
            peer_pin_edges: 0,
            peer_wall_ns: 0,
            peer_audio: device.peer_audio,
            pcm: Default::default(),
            pcm_frames: 0,
            pcm_last_frame: 0,
            pcm_loss: CaptureLoss::default(),
            #[cfg(feature = "cf-profile")]
            prof: Default::default(),
            #[cfg(feature = "cf-profile")]
            prof_on: false,
        };
        emulator.rebuild_watch();
        // DIGI_WRITE_WATCH / DIGI_FLUSH_CHECK: off unless set (see watch.rs).
        match crate::watch::WatchConfig::from_env() {
            Ok(cfg) => emulator.set_write_watch(cfg),
            Err(e) => eprintln!("write-watch: {e}; not armed"),
        }
        emulator.mark(Mark::Entry, "before_instruction");
        Ok(emulator)
    }

    pub fn step_chunk(&mut self, budget: u32) -> Snapshot {
        let budget = budget.min(CHUNK_MAX);
        self.input_attempted_in_chunk = false;
        self.learn_count_spin();
        let mut iterations = 0;
        #[cfg(feature = "cf-profile")]
        let prof_on = self.prof_on;
        while iterations < budget && self.error.is_none() {
            if self.peer_cpu.is_some() {
                self.run_peer();
            }
            if ACCELERATE_RAM_CLEAR
                && self
                    .ram_clear
                    .as_ref()
                    .is_some_and(|clear| self.cpu.pc == clear.loop_pc)
            {
                #[cfg(feature = "cf-profile")]
                let t = if prof_on {
                    crate::cputime::thread_cpu_ns()
                } else {
                    0
                };
                let ram_clear_budget = if self.peer_cpu.is_some() {
                    (budget - iterations).min(self.peer_slice_limit())
                } else {
                    budget - iterations
                };
                let count = self.advance_ram_clear(ram_clear_budget);
                #[cfg(feature = "cf-profile")]
                if prof_on && count != 0 {
                    self.prof
                        .add(0, crate::cputime::thread_cpu_ns() - t, u64::from(count));
                }
                if count != 0 {
                    iterations += count;
                    continue;
                }
            }
            #[cfg(feature = "cf-profile")]
            let t0 = if prof_on {
                crate::cputime::thread_cpu_ns()
            } else {
                0
            };
            let fast = self.run_fast(if self.peer_cpu.is_some() {
                (budget - iterations).min(self.peer_slice_limit())
            } else {
                budget - iterations
            });
            if fast != 0 {
                #[cfg(feature = "cf-profile")]
                if prof_on {
                    self.prof
                        .add(1, crate::cputime::thread_cpu_ns() - t0, u64::from(fast));
                }
                iterations += fast;
                continue;
            }
            let previous_pc = self.cpu.pc;
            #[cfg(feature = "cf-profile")]
            let t1 = if prof_on {
                crate::cputime::thread_cpu_ns()
            } else {
                0
            };
            self.step_once();
            #[cfg(feature = "cf-profile")]
            if prof_on {
                self.prof.add(2, crate::cputime::thread_cpu_ns() - t1, 1);
                self.prof.sample(previous_pc, 1);
            }
            iterations += 1;
            #[cfg(feature = "cf-profile")]
            let t2 = if prof_on {
                crate::cputime::thread_cpu_ns()
            } else {
                0
            };
            let idle = self.advance_idle(previous_pc, budget - iterations);
            #[cfg(feature = "cf-profile")]
            if prof_on && idle != 0 {
                self.prof
                    .add(3, crate::cputime::thread_cpu_ns() - t2, u64::from(idle));
                self.prof.sample_idle(previous_pc, u64::from(idle));
            }
            iterations += idle;
        }
        if budget != 0 {
            self.refresh_frame();
        }
        if self.bus.board.dma.dspi2.frames != 0 {
            self.mark(Mark::DspiExchange, "chunk_end");
        }
        #[cfg(feature = "diagnostic-events")]
        {
            let frames = self.bus.board.dma.dspi2.frames;
            if frames != self.dspi_frames_observed {
                self.event(EventKind::DspiExchange, frames - self.dspi_frames_observed);
                self.dspi_frames_observed = frames;
            }
        }
        self.snapshot()
    }

    pub fn snapshot(&mut self) -> Snapshot {
        let status = self.status();
        let frame = (self.replay_restored_frame
            || self.emitted_revision != Some(self.frame_revision))
        .then(|| self.current_frame.clone())
        .flatten();
        if frame.is_some() {
            self.emitted_revision = Some(self.frame_revision);
            self.replay_restored_frame = false;
        }
        let led_changed = self.emitted_led_revision != self.panel_leds.revision;
        if led_changed {
            self.emitted_led_revision = self.panel_leds.revision;
        }
        Snapshot {
            status,
            frame,
            leds: led_changed.then(|| self.panel_leds.leds_hex()),
            rgb: led_changed.then(|| self.panel_leds.rgb_hex()).flatten(),
            polled: false,
        }
    }

    /// The latest OLED frame and its revision, without consuming it: unlike
    /// `snapshot`, this does not mark the frame as delivered, so a control
    /// client can read it without taking it from the UI.
    pub fn current_frame(&self) -> Option<(u64, &[u8])> {
        self.current_frame
            .as_deref()
            .map(|frame| (self.frame_revision, frame))
    }

    /// Latest completed intro drawing callback, retained after main UI starts.
    /// Revision is the global display revision, not an intro-specific sequence.
    pub fn intro_frame(&self) -> Option<(u64, &[u8])> {
        self.intro_frames
            .latest
            .as_deref()
            .map(|frame| (self.frame_revision, frame))
    }

    /// The panel LED revision and values (`Snapshot::leds` and `rgb` hex),
    /// without marking them as delivered, like `current_frame`.
    pub fn current_leds(&self) -> (u32, String, Option<String>) {
        (
            self.panel_leds.revision,
            self.panel_leds.leds_hex(),
            self.panel_leds.rgb_hex(),
        )
    }

    /// What the mailbox peer received and did: bytes taken from the image stream, the images (length and SHA-256), doorbell edges and
    /// IRQ4 delivered. `None` on a board without a peer.
    pub fn peer_report(&self) -> Option<PeerReport> {
        let peer = self.bus.board.peer()?;
        Some(PeerReport {
            stream_bytes: peer.stream_bytes,
            images: peer
                .images
                .iter()
                .map(|image| (image.len(), digest(image)))
                .collect(),
            doorbell_edges: peer.doorbell_edges,
            irq4_delivered: peer.irq4_delivered,
            frames_delivered: peer.frames_delivered,
            frame_resyncs: peer.frame_resyncs,
            frames_due: peer.frames_due,
            frames_merged: peer.frames_merged,
            frames_dropped: peer.frames_dropped,
            blocks_captured: self
                .peer_audio
                .as_ref()
                .map_or(0, |a| self.pcm_frames / u64::from(a.frame_samples.max(1))),
            edges_skipped: self.pcm_loss.skipped,
            blocks_failed: self.pcm_loss.failed,
            cpu: self
                .peer_cpu
                .as_ref()
                .filter(|_| self.peer_started)
                .map(|p| PeerCpuReport {
                    icount: p.cpu.icount,
                    pc: p.cpu.pc,
                    frames_raised: p.frames_raised,
                    frames_taken: p.frames_taken,
                    isr_instructions: p.isr_instructions,
                    isr_max: p.isr_max,
                    pin_edges: self.peer_pin_edges,
                    dma_bytes: p.mem.dma_bytes,
                    faults: p.mem.faults.len(),
                    wall_ns: self.peer_wall_ns,
                    native_runs: p.native_report().0,
                    native_insns: p.native_report().1,
                    native_checked_insns: p.native_report().2,
                    isr_profile: p
                        .isr_profile
                        .as_ref()
                        .map(|h| {
                            let mut v: Vec<_> = h.iter().collect();
                            v.sort_by_key(|(_, n)| std::cmp::Reverse(**n));
                            v.iter()
                                .take(10)
                                .map(|(a, n)| format!("{a:#x} {n}"))
                                .collect()
                        })
                        .unwrap_or_default(),
                    first_faults: p
                        .mem
                        .faults
                        .iter()
                        .take(6)
                        .map(|f| {
                            format!(
                                "{:#x} {:#x}/{} {} {:#x}",
                                f.pc,
                                f.addr,
                                f.size,
                                if f.write { 'W' } else { 'R' },
                                f.value
                            )
                        })
                        .collect(),
                }),
        })
    }

    /// The peer CPU's private state, for tools (`panel_drive`'s `peerwin`).
    pub fn peer_cpu(&self) -> Option<&machine::peer_cpu::PeerCpu> {
        self.peer_cpu.as_deref().filter(|_| self.peer_started)
    }

    /// Whether this device has a second CPU that runs a program (`[emulator] peer = "coldfire"`) and no responder stands in for it yet.
    pub fn has_peer_cpu(&self) -> bool {
        self.peer_cpu.is_some()
    }

    /// Whether the mailbox responder stands in for the second CPU (`[emulator] peer = "mailbox-responder"`).
    pub fn has_peer_responder(&self) -> bool {
        self.peer_cpu.is_none() && self.bus.board.peer().is_some()
    }

    /// Replaces the peer CPU with the mailbox responder (`[emulator] peer = "mailbox-responder"`): no peer program, no peer audio,
    /// the fast path for the UI. Call on a fresh runtime, before it runs or restores a state.
    pub fn use_peer_responder(&mut self) {
        self.peer_cpu = None;
        self.peer_audio = None;
        self.peer_started = false;
        self.bus.board.use_peer_responder();
    }

    /// Whether this device's audio comes from its peer CPU (`[emulator.peer_audio]` with a running peer core).
    pub fn has_peer_audio(&self) -> bool {
        self.peer_audio.is_some() && self.peer_cpu.is_some()
    }

    /// Takes the audio captured since the last call: interleaved stereo, 48 kHz, -1..1. Empty on a device without `[emulator.peer_audio]`.
    pub fn take_pcm(&mut self) -> Vec<f32> {
        self.pcm.drain(..).collect()
    }

    /// Stereo frames captured so far (32 per audio frame).
    pub fn pcm_frames(&self) -> u64 {
        self.pcm_frames
    }

    /// Bytes of the peer CPU's private memory (SDRAM or SRAM), for tools.
    pub fn peer_private(&self, addr: u32, len: usize) -> Option<Vec<u8>> {
        let p = self.peer_cpu()?;
        if addr >= 0xEC00_0000 {
            return Some(p.mem.io_peek(addr, len));
        }
        let (base, mem) = if addr >= machine::peer_cpu::SRAM_BASE {
            (machine::peer_cpu::SRAM_BASE, p.mem.sram())
        } else {
            (machine::peer_cpu::SDRAM_BASE, p.mem.sdram())
        };
        let o = addr.checked_sub(base)? as usize;
        mem.get(o..o + len).map(<[u8]>::to_vec)
    }

    /// The window as the board holds it (bytes at `offset`).
    pub fn peer_window(&self, offset: u32, len: u32) -> Vec<u8> {
        (0..len)
            .map(|i| self.bus.board.peer_window_load(offset + i, 1).unwrap_or(0) as u8)
            .collect()
    }

    /// MAIN instructions to run before the next peer slice: `PEER_SLICE`, cut at the next frame or reply deadline, so the audio frame
    /// starts at its own tick and not up to a slice late.
    fn peer_slice_limit(&self) -> u32 {
        match (self.oracle_ticks(), self.bus.board.peer()) {
            (Ok(now), Some(m)) => peer_slice(now, m.next_deadline(now)),
            _ => PEER_SLICE as u32,
        }
    }

    /// The asserted converter IRQ is separate from the next converter deadline and the timer cache.
    fn pending_peer_frame_level(&self) -> u8 {
        self.bus
            .board
            .peer()
            .and_then(|peer| peer.pending_frame_vector())
            .and_then(|vector| self.bus.board.time()?.interrupt_level(vector))
            .unwrap_or(0)
    }

    /// Runs the peer CPU up to MAIN's current tick: first the doorbell edges MAIN made (the first one after the program arrived is what the
    /// stage-1 loader waits for; later ones are DTIM0 capture events, the frame tick), then the instructions MAIN ran since the last slice.
    /// The peer's output pin changes become IRQ4 for MAIN.
    fn run_peer(&mut self) {
        let Some(peer) = self.peer_cpu.as_mut() else {
            return;
        };
        let Ok(now) = self
            .cpu
            .icount
            .checked_add(self.softfloat.counts.calls())
            .ok_or(())
        else {
            return;
        };
        let board = &mut self.bus.board;
        if let Some(m) = board.peer_mut() {
            m.frame_source(now);
        }
        if !board.peer().is_some_and(|m| m.has_edges())
            && now.saturating_sub(self.peer_clock) < PEER_SLICE
        {
            return;
        }
        let edges = board.peer_mut().map_or(0, |m| m.take_edges());
        for _ in 0..edges {
            if self.peer_started {
                capture_peer_audio(
                    board,
                    self.peer_audio.as_ref(),
                    &mut self.pcm_last_frame,
                    &mut self.pcm,
                    &mut self.pcm_frames,
                    &mut self.pcm_loss,
                );
                peer.frame_tick(board);
            } else if let Some(program) = board.peer().and_then(|m| m.program()) {
                if let Err(error) = peer.start(program) {
                    self.set_error(format!("PeerCpuStart({error})"));
                    return;
                }
                self.peer_started = true;
                self.peer_clock = now;
                // MAIN's frame handler now forces vector 191 (the engine tick) and nothing else delivers it.
                if let Some(time) = board.time_mut() {
                    time.set_forced_191(true);
                }
            }
        }
        if !self.peer_started {
            self.peer_clock = now;
            return;
        }
        let n = now.saturating_sub(self.peer_clock);
        self.peer_clock = now;
        #[cfg(not(target_arch = "wasm32"))]
        let started = std::time::Instant::now();
        let ran = if n != 0 { peer.run(board, n) } else { Ok(()) };
        #[cfg(not(target_arch = "wasm32"))]
        {
            self.peer_wall_ns += started.elapsed().as_nanos() as u64;
        }
        if let Err(stop) = ran {
            let pc = peer.cpu.pc;
            self.set_error(format!("PeerCpuStopped({stop:?}, pc={pc:#x})"));
            return;
        }
        let edges = peer.mem.take_pin_edges();
        self.peer_pin_edges += u64::from(edges);
        for _ in 0..edges {
            if let Some(m) = board.peer_mut() {
                m.peer_pin_edge(self.bus.current_icount);
            }
        }
    }

    /// Export observations without stepping, reading guest memory, or consuming a frame.
    pub fn diagnostics(&self) -> DiagnosticReport {
        DiagnosticReport {
            schema_version: 1,
            device: self.device.clone(),
            version: self.version.clone(),
            execution_policy: self.policy,
            main_sha256: digest(&self.main),
            at: self.position(),
            milestones: self.telemetry.milestones(),
            interrupt_deliveries: self.delivery_counts.to_vec(),
            uart_tx_bytes: self.uart_bytes,
            dma_written_ranges: self.dma_ranges,
            dma_written_bytes: self.dma_bytes,
            storage_completions: self.completion_events,
            dspi_exchanges: self.bus.board.dma.dspi2.frames,
            dspi_tx_bytes: self.bus.board.dma.dspi2.tx_bytes,
            sharc_execution_connected: false,
            pcm_output_connected: false,
            bus_trace_enabled: CAPTURE_BUS_TRACE,
            ram_clear_acceleration_enabled: ACCELERATE_RAM_CLEAR && self.ram_clear.is_some(),
            fault: self.error.clone(),
            profile: self.telemetry.profile(),
            events: self.telemetry.events(),
        }
    }

    fn position(&self) -> Position {
        Position {
            icount: self.cpu.icount,
            oracle_ticks: self.oracle_ticks().ok(),
            interpreted_instructions: self.interpreted_instructions,
            idle_fast_forwarded_instructions: self.idle_fast_forwarded_instructions,
            ram_clear_fast_forwarded_instructions: self.ram_clear_fast_forwarded_instructions,
            pc: self.cpu.pc,
        }
    }
    fn mark(&mut self, kind: Mark, boundary: &'static str) {
        if !self.telemetry.has(kind) {
            self.telemetry.mark(kind, self.position(), boundary);
        }
    }
    #[cfg(feature = "diagnostic-events")]
    fn event(&mut self, kind: EventKind, value: u64) {
        self.telemetry.event(kind, value, self.position());
    }

    /// ColdFire instructions executed so far (the clock scenarios and
    /// recorded inputs are timed in).
    /// Count how often each of `pcs` is executed from now on (diagnostics;
    /// reads no guest state and changes no behaviour).
    pub fn probe_pcs(&mut self, pcs: &[u32]) {
        for &pc in pcs {
            self.probe_hits.entry(pc).or_insert(0);
        }
        self.rebuild_watch();
    }

    /// Record the instructions from `entry` to `exit` on each pass, and between two entries
    /// (diagnostics; reads no guest state and changes no behaviour). See `spans.rs`.
    pub fn add_span(&mut self, name: &str, entry: u32, exit: u32) {
        self.spans.add(name, entry, exit);
        self.rebuild_watch();
    }

    /// Set (or, with no probes, remove) the PC probe: for each hit of a named PC, the instruction count, SR, SP, the
    /// task word and chosen memory words (diagnostics; reads guest memory, changes no state). See `pcprobe.rs`.
    pub fn set_pc_probe(&mut self, spec: &crate::pcprobe::PcProbeSpec) {
        self.pc_probe.set(spec);
        self.rebuild_watch();
    }

    /// The PC probe's counts and first hits.
    pub fn pc_probe_report(&self) -> serde_json::Value {
        self.pc_probe.report()
    }

    /// Forget the PC probe's hits and keep the probe.
    pub fn clear_pc_probe(&mut self) {
        self.pc_probe.clear();
    }

    /// Forget the passes recorded so far.
    pub fn clear_spans(&mut self) {
        self.spans.clear();
    }

    /// Every recorded pass: (span name, instruction count at entry, length).
    pub fn span_passes(&self) -> Vec<(String, u64, u32)> {
        self.spans
            .passes()
            .map(|(name, at, len)| (name.to_owned(), at, len))
            .collect()
    }

    /// The spans' statistics; `period` is one handler period in instructions.
    pub fn spans_report(&self, period: u64, unit_scale: f64) -> serde_json::Value {
        self.spans.report(period, unit_scale)
    }

    /// Time each DSPI2 exchange (`late_send`): flag the frames whose gap from the previous
    /// exchange is `lo..=hi` instructions. With `drop` a flagged frame does not reach the DSP side:
    /// the DSP gets the previous frame again. Each exchange numbered in `drop_sends` (1 is the
    /// first after this call) is dropped too. Install the DSP peer first: this wraps it.
    pub fn set_late_send(&mut self, lo: u64, hi: u64, drop: bool, drop_sends: Vec<u64>) {
        let inner = std::mem::replace(
            &mut self.bus.board.dma.peer,
            Box::new(periph::dspi::ZeroPeer),
        );
        let (late, peer) = crate::late_send::LateSend::wrap(inner, lo, hi, drop, drop_sends);
        late.set_icount(self.cpu.icount);
        self.bus.board.dma.peer = peer;
        self.late_send = Some(late);
    }

    pub fn late_send_report(&self) -> Option<serde_json::Value> {
        self.late_send
            .as_ref()
            .map(crate::late_send::LateSend::report)
    }

    /// ((pc, word at the stack top), (hits, last icount)).
    pub fn probe_rets(&self) -> Vec<((u32, u32, u32), (u64, u64))> {
        self.probe_rets.iter().map(|(k, v)| (*k, *v)).collect()
    }

    /// Every RAM page the guest touched that nothing had mapped beforehand, with
    /// its first touch: (page base, PC, "read" or "write", address). A page is
    /// 1 MiB. What the image load and the flash reads mapped is not listed.
    pub fn touched_pages(&self) -> Vec<(u32, u32, &'static str, u32)> {
        self.bus
            .unknown_touches
            .iter()
            .map(|(page, touch)| (*page, touch.pc, touch.kind, touch.addr))
            .collect()
    }

    /// Reads `len` bytes of guest memory for a host tool, as a debugger's peek:
    /// straight from the board at any address (SRAM included), so no
    /// instruction runs and no bus trace, timer or peripheral observer sees it.
    /// A peripheral register's read side effects are the board's.
    pub fn peek(&mut self, addr: u32, len: usize) -> Result<Vec<u8>, String> {
        (0..len)
            .map(|i| {
                let at = addr.wrapping_add(i as u32);
                self.bus
                    .board
                    .read8(at)
                    .map_err(|e| format!("peek {at:#010x}: {e:?}"))
            })
            .collect()
    }

    /// Writes guest memory for a host tool, as a debugger's poke: straight to
    /// the board at any address, then drops any decoded instructions over the
    /// written bytes, so a poke over code runs as written.
    pub fn poke(&mut self, addr: u32, bytes: &[u8]) -> Result<(), String> {
        for (i, &value) in bytes.iter().enumerate() {
            let at = addr.wrapping_add(i as u32);
            self.bus
                .board
                .write8(at, value)
                .map_err(|e| format!("poke {at:#010x}: {e:?}"))?;
        }
        self.cpu.invalidate_external_write(addr, bytes.len());
        Ok(())
    }

    /// Records D0-D7 and A0-A7 each time one of PCS is about to execute (replacing
    /// any PCs asked for before, and the record): a debugger's breakpoint that
    /// logs and goes on. See `reg_log`.
    pub fn record_regs_at(&mut self, pcs: &[u32]) {
        self.reg_watch = pcs.to_vec();
        self.reg_log.clear();
        self.reg_log_dropped = 0;
        self.rebuild_watch();
    }

    /// What `record_regs_at` recorded, oldest first, and how many executions past
    /// `REG_LOG_MAX` were only counted.
    pub fn reg_log(&self) -> (&[RegHit], u64) {
        (&self.reg_log, self.reg_log_dropped)
    }

    /// Queues a routine for the guest to run from a PC it reaches itself. See
    /// `GuestCall`.
    pub fn queue_call(&mut self, call: GuestCall) {
        self.calls.push_back(call);
        self.rebuild_watch();
    }

    /// Calls queued and not yet returned (running included), and calls returned.
    pub fn calls_pending(&self) -> (usize, u64) {
        (
            self.calls.len() + usize::from(self.call_active.is_some()),
            self.calls_done,
        )
    }

    /// Captures bytes at the pointer in stack argument `buf` each time PC runs;
    /// `buf` and `len` count arguments from 0, and a `len` above 3 is itself the
    /// byte count. Replaces any asked for before.
    pub fn capture_at(&mut self, at: &[(u32, usize, usize)]) {
        self.capture_at = at.to_vec();
        self.captures.clear();
        self.rebuild_watch();
    }

    /// The captures so far, oldest first; taking them empties the list.
    pub fn take_captures(&mut self) -> Vec<Capture> {
        std::mem::take(&mut self.captures)
    }

    fn stack_long(&mut self, at: u32) -> u32 {
        (0..4).fold(0u32, |word, j| {
            let byte = self.bus.board.read8(at.wrapping_add(j)).unwrap_or(0);
            (word << 8) | u32::from(byte)
        })
    }

    /// The host's register log, captures and calls, on a watched PC before it
    /// executes: -> true when the PC was redirected, so this step executes nothing.
    fn host_observers(&mut self, pc: u32) -> bool {
        if self.reg_watch.contains(&pc) {
            if self.reg_log.len() < REG_LOG_MAX {
                let sp = self.cpu.a[7];
                let mut stack = [0u32; 4];
                for (i, word) in stack.iter_mut().enumerate() {
                    *word = self.stack_long(sp.wrapping_add(4 * i as u32));
                }
                self.reg_log.push(RegHit {
                    pc,
                    icount: self.cpu.icount,
                    d: self.cpu.d,
                    a: self.cpu.a,
                    stack,
                });
            } else {
                self.reg_log_dropped += 1;
            }
        }
        for k in 0..self.capture_at.len() {
            let (at, buf, len) = self.capture_at[k];
            if at != pc {
                continue;
            }
            let sp = self.cpu.a[7];
            let mut args = [0u32; 4];
            for (i, arg) in args.iter_mut().enumerate() {
                *arg = self.stack_long(sp.wrapping_add(4 + 4 * i as u32));
            }
            let (ptr, n) = (
                args.get(buf).copied().unwrap_or(0),
                args.get(len).map_or(len, |&n| n as usize),
            );
            let bytes = (0..n.min(CAPTURE_MAX))
                .map(|i| {
                    self.bus
                        .board
                        .read8(ptr.wrapping_add(i as u32))
                        .unwrap_or(0)
                })
                .collect();
            self.captures.push(Capture {
                pc,
                icount: self.cpu.icount,
                args,
                bytes,
            });
        }
        if let Some(active) = &self.call_active {
            if pc == active.at && self.cpu.a[7] == active.sp_after {
                self.cpu.d = active.d;
                self.cpu.a = active.a;
                self.cpu.pc = active.at;
                self.call_active = None;
                self.calls_done += 1;
                self.rebuild_watch();
                return true;
            }
            return false;
        }
        if self.calls.front().is_none_or(|c| c.at != pc) {
            return false;
        }
        let mut call = self.calls.pop_front().expect("checked");
        let mut sp0 = self.cpu.a[7];
        let saved_a = self.cpu.a;
        for block in &mut call.data {
            if block.0 == GuestCall::STACK {
                let at = (sp0.wrapping_sub(block.1.len() as u32 + 64)) & !3;
                block.0 = at;
                for arg in &mut call.args {
                    if *arg == GuestCall::STACK {
                        *arg = at;
                    }
                }
                sp0 = at;
            }
        }
        for (at, bytes) in &call.data {
            if let Err(e) = self.poke(*at, bytes) {
                self.set_error(format!("guest call data: {e}"));
                return true;
            }
        }
        let n = call.args.len() as u32;
        let sp = sp0.wrapping_sub(4 * (n + 1));
        let words: Vec<u8> = std::iter::once(pc)
            .chain(call.args.iter().copied())
            .flat_map(u32::to_be_bytes)
            .collect();
        if let Err(e) = self.poke(sp, &words) {
            self.set_error(format!("guest call stack: {e}"));
            return true;
        }
        self.call_active = Some(ActiveCall {
            at: pc,
            sp_after: sp0.wrapping_sub(4 * n),
            d: self.cpu.d,
            a: saved_a,
        });
        self.cpu.a[7] = sp;
        self.cpu.pc = call.func;
        self.rebuild_watch();
        true
    }

    /// How many write commands the guest has sent to the eMMC card since this runtime started.
    pub fn card_write_count(&self) -> u64 {
        self.bus.board.card_write_count()
    }

    /// The guest's writes to the eMMC card, per touched sector (for `card.overlay`).
    pub fn card_overlay(&self) -> Vec<emmc_card::CardOverlaySector> {
        self.bus.board.card_overlay_sectors()
    }

    /// (d0-d7, a0-a7, pc, sr): for headless diagnosis (a fault report).
    pub fn cpu_regs(&self) -> ([u32; 8], [u32; 8], u32, u16) {
        (self.cpu.d, self.cpu.a, self.cpu.pc, self.cpu.sr)
    }

    /// Last execution/bus PC recorded by the run loop, including accelerated
    /// paths. This is not a full instruction trace or necessarily the CPU's
    /// current PC; an unsupported-PC fault leaves the previous value intact.
    pub fn last_bus_pc(&self) -> u32 {
        self.bus.current_pc
    }

    /// What the guest wrote to the container area of the flash (the OS upgrade): erases, page programs and bytes. All zero until it does.
    pub fn flash_writes(&self) -> FlashWrites {
        self.flash_writes
    }

    /// `len` bytes of the model's flash from `offset` (the container is at 0x80000); `None` outside the 16 MiB.
    pub fn flash_bytes(&self, offset: usize, len: usize) -> Option<&[u8]> {
        self.flash.get(offset..offset.checked_add(len)?)
    }

    /// Read a guest longword without side effects (None when unmapped or
    /// device-owned). For headless diagnosis only.
    pub fn peek32(&mut self, addr: u32) -> Option<u32> {
        self.bus.board.read32(addr).ok()
    }

    /// Arm write-range guards: a ColdFire store overlapping a `protect` range
    /// while the PC is outside every `allow_pc` range `[lo, hi)` is recorded
    /// (see `guard_report`). An empty `protect` disarms them. Armed guards
    /// disable the fused-loop and reset-clear shortcuts so each store is
    /// seen with its own PC. Only CPU stores are checked, not DMA or
    /// host writes (`poke32`, `poke_bytes`).
    pub fn set_write_guards(&mut self, protect: Vec<GuardRange>, allow_pc: Vec<(u32, u32)>) {
        self.bus.guards.set(protect, allow_pc);
    }

    /// Arm (or, with `None`, disarm) the write-watch and flush check; the same
    /// as the `DIGI_WRITE_WATCH*` and `DIGI_FLUSH_CHECK` variables read at
    /// construction. The CACR the instruments assume is the CPU's current one.
    pub fn set_write_watch(&mut self, cfg: Option<crate::watch::WatchConfig>) {
        self.bus
            .board
            .set_card_trace(cfg.as_ref().is_some_and(|c| c.card_trace));
        self.bus.guards.set_watch(cfg);
        let cacr = self.cpu.ctrl.cacr;
        if let Some(w) = self.bus.guards.watch_mut() {
            w.set_cacr(cacr);
        }
    }

    /// Lines fetched while their last write was unflushed (flush check).
    pub fn flush_hits(&self) -> Vec<crate::watch::FlushHit> {
        self.bus.guards.flush_hits()
    }

    /// Reported write-watch events so far and, most frequent first, the PCs that made them.
    pub fn write_watch_totals(&mut self) -> (u64, Vec<(u32, u64)>) {
        self.bus
            .guards
            .watch_mut()
            .map_or((0, Vec::new()), |w| (w.totals().0, w.per_pc()))
    }

    /// Flush the write-watch log and write its summary (also done when the
    /// emulator is dropped).
    pub fn finish_write_watch(&mut self) {
        if let Some(w) = self.bus.guards.watch_mut() {
            w.finish();
        }
    }

    /// The first `GUARD_HIT_LIMIT` guard hits and the total count.
    pub fn guard_report(&self) -> GuardReport {
        self.bus.guards.report()
    }

    /// Forget recorded guard hits; the guards stay armed.
    pub fn clear_guard_hits(&mut self) {
        self.bus.guards.clear();
    }

    /// Hits that were the first for their protected range since the last call.
    pub fn take_guard_first_hits(&mut self) -> Vec<GuardHit> {
        self.bus.guards.take_first_hits()
    }

    /// Let a CPU exception run the guest's handler (true) or stop the run with an error (false, the default).
    pub fn set_deliver_exceptions(&mut self, deliver: bool) {
        self.deliver_exceptions = deliver;
    }

    /// `len` bytes of guest RAM from `addr` (a multiple of 4), read without side effects; unmapped words read 0.
    pub fn peek_ram(&mut self, addr: u32, len: u32) -> Vec<u8> {
        let mut out = Vec::with_capacity(len as usize);
        for a in (addr..addr + len).step_by(4) {
            out.extend_from_slice(&self.peek32(a).unwrap_or(0).to_be_bytes());
        }
        out
    }

    /// Write `bytes` (a multiple of 4 long) of guest RAM at `addr` without bus side effects.
    pub fn poke_ram(&mut self, addr: u32, bytes: &[u8]) -> Result<(), String> {
        for (i, w) in bytes.chunks_exact(4).enumerate() {
            self.poke32(
                addr + 4 * i as u32,
                u32::from_be_bytes([w[0], w[1], w[2], w[3]]),
            )?;
        }
        Ok(())
    }

    /// Write `bytes` at any byte address of SDRAM without bus side effects, as one range: the words around the ends keep their
    /// other bytes, unmapped pages are mapped zeroed, and the decode cache is invalidated once for the whole range, so code written
    /// here runs as new code.
    pub fn write_ram(&mut self, addr: u32, bytes: &[u8]) -> Result<(), String> {
        if bytes.is_empty() {
            return Ok(());
        }
        let end = addr
            .checked_add(
                u32::try_from(bytes.len()).map_err(|_| "write_ram: range too long".to_string())?,
            )
            .ok_or("write_ram: range wraps")?;
        if addr < 0x4000_0000 || end > 0x5000_0000 {
            return Err(format!(
                "write_ram {addr:#x}+{}: not in SDRAM or its +128 MiB alias",
                bytes.len()
            ));
        }
        let first = addr & !3;
        let last = (end + 3) & !3;
        for page in (first & !0xf_ffff..last).step_by(0x10_0000) {
            self.bus
                .board
                .map_zeroed_ram_page(page)
                .map_err(|e| format!("write_ram map {page:#x}: {e:?}"))?;
        }
        for word in (first..last).step_by(4) {
            let mut b = self.peek32(word).unwrap_or(0).to_be_bytes();
            for (i, byte) in b.iter_mut().enumerate() {
                let a = word + i as u32;
                if a >= addr && a < end {
                    *byte = bytes[(a - addr) as usize];
                }
            }
            self.bus
                .board
                .write_guest(word, 4, u32::from_be_bytes(b))
                .map_err(|e| format!("write_ram {word:#x}: {e:?}"))?;
        }
        self.cpu
            .invalidate_external_write(first, (last - first) as usize);
        Ok(())
    }

    /// Write a guest longword without bus side effects (headless diagnosis:
    /// canary fills). Unmapped SDRAM pages are mapped zeroed first.
    pub fn poke32(&mut self, addr: u32, value: u32) -> Result<(), String> {
        if addr & 3 != 0 || !(0x4000_0000..0x5000_0000).contains(&addr) {
            return Err(format!(
                "poke32 {addr:#x}: not an aligned word in SDRAM or its +128 MiB alias"
            ));
        }
        self.bus
            .board
            .map_zeroed_ram_page(addr & !0xf_ffff)
            .map_err(|e| format!("poke32 map {addr:#x}: {e:?}"))?;
        self.bus
            .board
            .write_guest(addr, 4, value)
            .map_err(|e| format!("poke32 {addr:#x}: {e:?}"))?;
        self.cpu.invalidate_external_write(addr, 4);
        Ok(())
    }

    /// Step (reset-clear batches included) until the program counter equals
    /// `target`; false when `max` instructions pass first or the run errors.
    pub fn run_until_pc(&mut self, target: u32, max: u64) -> bool {
        let start = self.cpu.icount;
        while self.error.is_none() && self.cpu.icount - start < max {
            if self.cpu.pc == target {
                return true;
            }
            if ACCELERATE_RAM_CLEAR
                && self
                    .ram_clear
                    .as_ref()
                    .is_some_and(|clear| self.cpu.pc == clear.loop_pc)
                && self.advance_ram_clear(250_000) != 0
            {
                continue;
            }
            self.step_once();
        }
        self.cpu.pc == target
    }

    pub fn probe_hits(&self) -> Vec<(u32, u64)> {
        self.probe_hits.iter().map(|(&pc, &n)| (pc, n)).collect()
    }

    /// Starts (`true`) or stops (`false`) the ColdFire profile and clears its
    /// counters (feature `cf-profile`).
    #[cfg(feature = "cf-profile")]
    pub fn set_cf_profile(&mut self, on: bool) {
        self.prof = Default::default();
        self.prof_on = on;
    }

    /// The cumulative ColdFire path/PC profile since the last
    /// `set_cf_profile` (feature `cf-profile`).
    #[cfg(feature = "cf-profile")]
    pub fn cf_profile(&self) -> serde_json::Value {
        self.prof.report()
    }

    /// Starts or stops the profile of the peer CPU (`cf.profile {core: "peer"}`) and clears it. `false` when this runtime has no peer core.
    #[cfg(feature = "cf-profile")]
    pub fn set_peer_profile(&mut self, on: bool) -> bool {
        match self.peer_cpu.as_mut() {
            Some(peer) => {
                peer.set_profile(on);
                true
            }
            None => false,
        }
    }

    /// The peer core's profile since `set_peer_profile(true)`; `None` without a peer core or while it is off.
    #[cfg(feature = "cf-profile")]
    pub fn peer_profile(&self) -> Option<serde_json::Value> {
        self.peer_cpu.as_ref()?.profile()
    }

    pub fn icount(&self) -> u64 {
        self.cpu.icount
    }

    pub fn button(&mut self, code: u8, down: bool) -> Result<(), String> {
        let (channel, bit) = self.panel.button(code).ok_or("unknown panel button code")?;
        let old = self.held_masks[channel as usize];
        let next = if down {
            old | (1 << bit)
        } else {
            old & !(1 << bit)
        };
        if next == old {
            return Ok(());
        }
        self.queue_packet(0x20 | channel, next)?;
        panel_tx_write(
            self.cpu.icount,
            &format!("@button {code} {}", if down { 'd' } else { 'u' }),
        );
        self.held_masks[channel as usize] = next;
        #[cfg(feature = "diagnostic-events")]
        self.event(EventKind::Input, (u64::from(code) << 1) | u64::from(down));
        Ok(())
    }

    pub fn turn(&mut self, encoder: u8, detents: i32) -> Result<(), String> {
        if encoder == 0 || encoder > self.panel.encoders {
            return Err("unknown panel encoder".into());
        }
        let packets = detents.unsigned_abs().div_ceil(128) as usize;
        if self
            .input_packets
            .len()
            .saturating_add(packets.saturating_mul(2))
            > 1024
        {
            return Err("panel input queue full".into());
        }
        #[cfg(feature = "diagnostic-events")]
        self.event(
            EventKind::Encoder,
            (u64::from(encoder) << 32) | u64::from(detents as u32),
        );
        let mut remaining = i64::from(detents);
        while remaining != 0 {
            let part = remaining.clamp(-128, 127) as i8;
            self.queue_packet(0x30 | (encoder - 1), part as u8)?;
            remaining -= i64::from(part);
        }
        Ok(())
    }

    /// The firmware's own predicate for starting the filesystem check is false: mounted, state 4 and checked set (a card whose
    /// +Drive superblock is verified). Read from guest RAM; false when the contract has no check or a word cannot be read.
    fn fs_check_not_needed(&self) -> bool {
        let Some((mounted, state, checked)) = self.fs_flags else {
            return false;
        };
        // `ram_peek` leaves no guest-access record, so a status poll does not change the guest state digest
        let word = |addr: u32| {
            let mut bytes = [0u8; 4];
            self.bus
                .board
                .ram_peek(addr, &mut bytes)
                .then(|| u32::from_be_bytes(bytes))
        };
        matches!(
            (word(mounted), word(state), word(checked)),
            (Some(m), Some(FS_STATE_DONE), Some(c)) if m != 0 && c != 0
        )
    }

    pub fn status(&mut self) -> Status {
        let fs_not_needed = self.fs_check_not_needed();
        let main_frame = self.frames.latest_for(self.mainloop_tcb);
        let main_ui_reached = is_ready(
            self.intro_done_hits,
            self.mainloop_hits,
            self.job_pump_hits,
            self.delivery_counts[99],
            self.mainloop_tcb,
            main_frame,
        );
        let ready = main_ui_reached
            && readiness_contract_ready(
                self.contract,
                self.fs_starts,
                self.fs_completions,
                self.fs_last_complete,
                main_frame,
                self.fs_success_result,
                fs_not_needed,
            );
        if ready {
            self.mark(Mark::Ready, "snapshot");
        }
        let phase = if self.error.is_some() {
            "fault"
        } else if ready {
            "ready"
        } else if main_ui_reached {
            "main-panel"
        } else {
            "booting"
        };
        Status {
            led_revision: self.panel_leds.revision,
            device: self.device.clone(),
            version: self.version.clone(),
            icount: self.cpu.icount,
            pc: self.cpu.pc,
            ready,
            phase: phase.into(),
            error: self.error.clone(),
            frame_revision: self.frame_revision,
            frame_source: self.frame_source.clone(),
            main_ui_reached,
            filesystem_verified: self.fs_worker.and_then(|_| {
                self.fs_success_result
                    .or((self.fs_starts == 0 && fs_not_needed).then_some(true))
            }),
            input_ready: self.input_ready,
            input_pending: self.input_packets.len() + usize::from(self.rx_pending),
            input_irqs: self.input_irqs,
            mainloop_hits: self.mainloop_hits,
            mainloop_pc: self.mainloop,
            cpu_state: match self.cpu.state {
                coldfire::RunState::Running => "running",
                coldfire::RunState::Stopped => "stopped",
                coldfire::RunState::Halted => "halted",
            },
            interpreted_instructions: self.interpreted_instructions,
            idle_fast_forwarded_instructions: self.idle_fast_forwarded_instructions,
            ram_clear_fast_forwarded_instructions: self.ram_clear_fast_forwarded_instructions,
            guard_hits: self.bus.guards.total(),
            flash_hle_calls: self.flash_hle_calls,
            softfloat_hle_calls: self.softfloat.counts.calls(),
            softfloat: self.softfloat.counts,
            softfloat_available: self.softfloat.enabled,
            softfloat_reason: self.softfloat.reason.clone(),
            oracle_ticks: self.oracle_ticks().unwrap_or(u64::MAX),
            execution_policy: self.policy,
            clock_description: "oracle_ticks = legacy cpu.icount + accepted softfloat ABI calls; atomic calls consume one scheduling tick, not a CPU instruction".into(),
            soft_reset: self.bus.board.soft_reset_requested(),
        }
    }

    fn set_error(&mut self, error: impl Into<String>) {
        self.mark(Mark::Fault, "observed_instruction_boundary");
        self.error.get_or_insert_with(|| error.into());
    }

    fn oracle_ticks(&self) -> Result<u64, String> {
        self.cpu
            .icount
            .checked_add(self.softfloat.counts.calls())
            .ok_or_else(|| "oracle tick overflow".into())
    }

    /// Replace complete reset-clear iterations with the same RAM and CPU
    /// effects. Page faults, the final iteration and any active timers retain
    /// the interpreter path. No guest clock ticks are removed.
    fn advance_ram_clear(&mut self, remaining: u32) -> u32 {
        let Some(clear) = self.ram_clear else {
            return 0;
        };
        if !ACCELERATE_RAM_CLEAR
            || !self.bus.guards.is_empty()
            || self.cpu.pc != clear.loop_pc
            || self.cpu.state != coldfire::RunState::Running
            || self.cpu.sr & 0xf700 != 0x2700
            || self.cpu.last_exception.is_some()
            || self.cpu.last_unimplemented.is_some()
            || self.cpu.d[4..8] != [0; 4]
            || !self.input_packets.is_empty()
            || self.rx_pending
            || self.bus.board.dspi1_irq()
            || self.irq1_pending
            || self.input_attempted_in_chunk
            || self.midi.busy()
            || !self.bus.board.ram_matches(clear.entry, &clear.code)
        {
            return 0;
        }
        let count = clear.iterations(self.cpu.a[0], self.cpu.d[1], remaining);
        if count == 0 {
            return 0;
        }
        let Ok(now) = self.oracle_ticks() else {
            return 0;
        };
        let ssi_active = self.bus.board.ssi_deadline(now).is_some();
        let Some(time) = self.bus.board.time_mut() else {
            return 0;
        };
        // This shortcut is intentionally limited to the timer-inactive reset
        // phase. Enabled or pending timers keep every original boundary.
        if time.policy() != TimerPolicy::Oracle
            || time.has_pending_interrupts()
            || time.deadline(now).is_some()
            || ssi_active
        {
            return 0;
        }
        let instructions = count * 4;
        let n = u64::from(instructions);
        let (Some(cpu_count), Some(skipped), Some(done)) = (
            self.cpu.icount.checked_add(n),
            self.ram_clear_fast_forwarded_instructions.checked_add(n),
            now.checked_add(n),
        ) else {
            return 0;
        };
        let addr = self.cpu.a[0];
        let bytes = (count * 16) as usize;
        if !self.bus.board.zero_mapped_sdram(addr, bytes) {
            return 0;
        }
        self.cpu.invalidate_external_write(addr, bytes);
        self.cpu.a[0] += bytes as u32;
        self.cpu.d[1] -= count;
        // The last batched SUBQ is positive without overflow/borrow, and BNE
        // resolves its lazy flags. X/N/Z/V/C are therefore all clear.
        self.cpu.resolve_nzv();
        self.cpu.sr &= !0x1f;
        self.cpu.icount = cpu_count;
        self.ram_clear_fast_forwarded_instructions = skipped;
        self.bus.current_pc = clear.loop_pc + 10;
        self.bus.current_icount = done - 1;
        self.bus.board.set_clock(self.bus.current_icount);
        if let Err(error) = self.service_ssi(done) {
            self.set_error(error);
        }
        match service_timers(
            &mut self.bus,
            &mut self.cpu,
            done,
            &mut self.deliveries,
            &mut self.delivery_counts,
            &mut self.delivery_dropped,
        ) {
            Ok(0) => {}
            Ok(_) => self.set_error("unexpected interrupt during reset RAM-clear batch"),
            Err(error) => self.set_error(error),
        }
        #[cfg(feature = "cf-mix")]
        for off in [0, 4, 8, 10] {
            // MOVEM, LEA, SUBQ, BNE (taken every batched iteration).
            let taken = if off == 10 { u64::from(count) } else { 0 };
            self.mix_add(clear.loop_pc + off, 3, u64::from(count), None, taken);
        }
        instructions
    }

    /// Learn a counting idle loop (`addq.l #1,(counter).l; bra.s` back, bytes
    /// `52 b9 <counter> 60 f8`) the guest is in at a chunk start. Detected by
    /// the instruction pattern at the PC, in RAM wherever the code was placed.
    fn learn_count_spin(&mut self) {
        let pc = self.cpu.pc;
        for head in [pc, pc.wrapping_sub(6)] {
            if self.count_spins.contains_key(&head) {
                continue;
            }
            let mut b = [0u8; 8];
            if self.bus.board.ram_peek(head, &mut b)
                && b[..2] == [0x52, 0xb9]
                && b[6..] == [0x60, 0xf8]
            {
                let counter = u32::from_be_bytes([b[2], b[3], b[4], b[5]]);
                self.count_spins.insert(head, counter);
                self.rebuild_watch();
            }
        }
    }

    /// Evaluate repeated, verified idle passes analytically, stopping BEFORE
    /// either a timer deadline or the software rescheduling pass. Two shapes:
    /// `bra.b self` (one instruction per pass), and the counting loop
    /// `addq.l #1,(counter).l; bra.s` (two per pass; the counter in memory and
    /// the flags of the last `addq` get the skipped passes). The first pass
    /// has already run normally, including every observation and board drain.
    /// No guest or host event changes inside this interval.
    fn advance_idle(&mut self, previous_pc: u32, remaining: u32) -> u32 {
        // The counting loop: the `addq` just ran, the PC is on its `bra.s`.
        let counter = if self.cpu.pc == previous_pc.wrapping_add(6) {
            self.count_spins.get(&previous_pc).copied()
        } else {
            None
        };
        if remaining == 0
            || self.error.is_some()
            || self.cpu.state != coldfire::RunState::Running
            || self.cpu.sr & 0xc000 != 0
            || self.cpu.last_exception.is_some()
            || self.cpu.last_unimplemented.is_some()
            || !self.input_packets.is_empty()
            || self.rx_pending
            || self.bus.board.dspi1_irq()
            || self.irq1_pending
            || self.input_attempted_in_chunk
            || self.midi.din_busy()
            || self.midi.usb.active.is_some()
        {
            return 0;
        }
        // USB MIDI input waiting for its next call (the guest drained the last one inside the period, 125 us of model time) is idle time as
        // well, up to the instruction that makes the call due; `step_once` hands the bytes over at that boundary as it always did.
        let usb_wait = match self.midi.usb_due_in(self.cpu.icount) {
            Some(0) => return 0,
            Some(due_in) => due_in,
            None => u64::MAX,
        };
        // A MIDI DIN output transfer on the wire: idle up to the instruction that makes its completion due.
        let usb_wait = match self.midi.tx_due_in(self.cpu.icount) {
            Some(0) => return 0,
            Some(due_in) => usb_wait.min(due_in),
            None => usb_wait,
        };
        if let Some(counter) = counter {
            let mut code = [0x52, 0xb9, 0, 0, 0, 0, 0x60, 0xf8];
            code[2..6].copy_from_slice(&counter.to_be_bytes());
            if !self.bus.board.ram_matches(previous_pc, &code) {
                return 0;
            }
        } else if self.cpu.pc != previous_pc
            || !self.idle_spins.contains(&previous_pc)
            || !self.bus.board.ram_matches(previous_pc, &[0x60, 0xfe])
        {
            return 0;
        }
        let Ok(now) = self.oracle_ticks() else {
            return 0;
        };
        // Neither recognized idle loop can change IPL. Only skip while the pending IRQ is masked.
        if ((self.cpu.sr >> 8) & 7) < u16::from(self.pending_peer_frame_level()) {
            return 0;
        }
        // A frame deadline that passed but has not fired: skipping now would run the frame a chunk late.
        if self.bus.board.peer().is_some_and(|m| m.frame_due(now)) {
            return 0;
        }
        let ssi_deadline = self.bus.board.ssi_deadline(now);
        let Some(time) = self.bus.board.time_mut() else {
            return 0;
        };
        if time.policy() != TimerPolicy::Oracle || time.forced_deliverable() {
            return 0;
        }
        let timer_deadline = time.deadline(now);
        let deadline = match (timer_deadline, ssi_deadline) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (a, b) => a.or(b),
        };
        // A running peer CPU has its own events: the audio frame and the replies. Idle time never skips past one.
        let peer_deadline = self
            .peer_cpu
            .is_some()
            .then(|| self.bus.board.peer().and_then(|m| m.next_deadline(now)))
            .flatten();
        let deadline = earliest(deadline, peer_deadline);
        // Instructions to skip. The counting loop has no yield pass (it never
        // had one while interpreted) and skips whole passes of two.
        let count = if counter.is_some() {
            let before_timer =
                deadline.map_or(u64::MAX, |due| due.saturating_sub(now).saturating_sub(1));
            (u64::from(remaining).min(before_timer).min(usb_wait) as u32) & !1
        } else {
            idle_advance_limit(remaining, self.idle_passes, now, deadline)
                .min(usb_wait.min(u64::from(u32::MAX)) as u32)
        };
        if count == 0 {
            return 0;
        }
        let n = u64::from(count);
        // Reserve every counter before mutation; no fabricated interpreted work.
        let (Some(cpu_count), Some(passes), Some(skipped), Some(done)) = (
            self.cpu.icount.checked_add(n),
            self.idle_passes
                .checked_add(if counter.is_some() { 0 } else { n }),
            self.idle_fast_forwarded_instructions.checked_add(n),
            now.checked_add(n),
        ) else {
            self.set_error("idle advance counter overflow");
            return 0;
        };
        if let Some(counter) = counter {
            // The skipped passes' memory effect and the flags of the last addq.
            let Some((_, new)) = self.bus.board.sdram_add32(counter, count / 2) else {
                return 0;
            };
            self.cpu.set_add_flags_l(1, new.wrapping_sub(1), new);
        }
        self.cpu.icount = cpu_count;
        self.idle_passes = passes;
        self.idle_fast_forwarded_instructions = skipped;
        self.bus.current_icount = done - 1;
        self.bus.board.set_clock(self.bus.current_icount);
        if let Err(error) = self.service_ssi(done) {
            self.set_error(error);
        }
        match service_timers(
            &mut self.bus,
            &mut self.cpu,
            done,
            &mut self.deliveries,
            &mut self.delivery_counts,
            &mut self.delivery_dropped,
        ) {
            Ok(0) => {}
            Ok(_) => self.set_error("unexpected interrupt before idle advance deadline"),
            Err(error) => self.set_error(error),
        }
        #[cfg(feature = "cf-mix")]
        if counter.is_some() {
            self.mix_add(previous_pc, 2, n / 2, None, n / 2);
            self.mix_add(previous_pc.wrapping_add(6), 2, n / 2, None, n / 2);
        } else {
            self.mix_add(previous_pc, 2, n, None, n);
        }
        count
    }

    /// Rebuild the observed-PC bitset. Every PC that `step_once` compares
    /// against a stored address must be set; extra bits only cost the exact
    /// comparisons, never change behaviour.
    fn rebuild_watch(&mut self) {
        let mut watch = vec![0u64; (self.main.len() / 2 + 1).div_ceil(64)];
        let mut pcs: Vec<u32> = self.idle_spins.iter().copied().collect();
        pcs.extend(self.count_spins.keys().copied());
        pcs.extend([
            self.task_create,
            self.mainloop,
            self.job_pump,
            self.panel_diff,
            self.flash_read,
            self.flash_erase.unwrap_or(0),
            self.flash_program.unwrap_or(0),
            self.intro_done,
            self.intro_callback_return,
            self.display_start,
            self.set_pixel,
            self.uart_wait,
        ]);
        pcs.extend(self.softfloat.entries());
        pcs.extend(self.probe_hits.keys().copied());
        pcs.extend(self.spans.pcs());
        pcs.extend(self.pc_probe.pcs());
        if self.midi.usb.enabled {
            pcs.extend(
                [
                    self.midi.usb.tx_fn,
                    self.midi.usb.ret_pc,
                    self.midi.usb.bulk_queue_fn,
                    self.midi.usb.ctrl_send,
                ]
                .into_iter()
                .chain(self.midi.usb.trace_pcs.iter().copied())
                .filter(|&pc| pc != 0),
            );
        }
        pcs.extend(self.reg_watch.iter().copied());
        pcs.extend(self.capture_at.iter().map(|c| c.0));
        pcs.extend(self.calls.front().map(|c| c.at));
        pcs.extend(self.call_active.as_ref().map(|c| c.at));
        if let Some(clear) = &self.ram_clear {
            pcs.push(clear.loop_pc);
        }
        pcs.extend(self.frames.pending.iter().map(|p| p.return_pc));
        if let Some((entry, completion, _, _)) = self.fs_worker {
            pcs.extend([entry, completion.wrapping_add(12)]);
        }
        let mut observed = pcs.clone();
        observed.sort_unstable();
        observed.dedup();
        self.fused_clean = self
            .fused_loops
            .iter()
            .map(|(head, lp, _)| {
                lp.offsets()[1..]
                    .iter()
                    .all(|&o| observed.binary_search(&(head + o)).is_err())
            })
            .collect();
        self.observed_outside_main = observed.iter().any(|&pc| !self.in_main(pc));
        self.observed_pcs = observed;
        pcs.extend(self.fused_loops.iter().map(|(head, _, _)| *head));
        for pc in pcs {
            if let Some(off) = pc.checked_sub(MAIN_LOAD) {
                let i = (off >> 1) as usize;
                if let Some(word) = watch.get_mut(i / 64) {
                    *word |= 1 << (i % 64);
                }
            }
        }
        self.watch = watch;
    }

    /// A whole instruction (6 bytes) lies inside the MAIN image.
    #[inline]
    fn in_main(&self, pc: u32) -> bool {
        (pc.wrapping_sub(MAIN_LOAD) as usize) <= self.main.len().saturating_sub(6)
    }

    /// Whether the core may fetch at `pc` outside the MAIN image: anywhere in
    /// SDRAM or internal SRAM (the board's RAM window). The hardware executes
    /// from DDR (ACR0 covers it) and SRAM; the core's decode cache is evicted
    /// by every write, so code written at run time is seen. An image whose
    /// DNFW area declares its code may run only there (`exec_ranges`), so a
    /// jump into a mod's data or into unclaimed RAM stops as
    /// `UnsupportedGuestPc`.
    #[inline]
    fn ram_exec(&self, pc: u32) -> bool {
        match &self.exec_ranges {
            None => (RAM_EXEC_START..RAM_EXEC_END).contains(&pc),
            Some(ranges) => ranges
                .iter()
                .any(|&(start, end)| (start..end).contains(&pc)),
        }
    }

    /// The `[start, end)` ranges outside MAIN where this image may run, when
    /// its DNFW area declares them; `None` when it may run anywhere in RAM.
    pub fn exec_ranges(&self) -> Option<&[(u32, u32)]> {
        self.exec_ranges.as_deref()
    }

    /// Set where the PC may run outside MAIN: `None` for the board's whole RAM
    /// window (a host that writes code of its own into RAM), `Some` for only
    /// these `[start, end)` ranges.
    pub fn set_exec_ranges(&mut self, ranges: Option<Vec<(u32, u32)>>) {
        self.exec_ranges = ranges;
    }

    #[inline]
    fn watched(&self, pc: u32) -> bool {
        let i = (pc.wrapping_sub(MAIN_LOAD) >> 1) as usize;
        self.watch
            .get(i / 64)
            .is_none_or(|word| word >> (i % 64) & 1 != 0)
    }

    /// Run plain instructions without the per-instruction observer, SSI and
    /// timer bookkeeping while none of it can do anything: the PC is not one
    /// the observers compare against, no device register was touched, the
    /// guest tick is below the SSI/timer deadlines, and the timer IRQ state is
    /// unchanged. The boundary where any of that stops holding runs through
    /// `finish_step`, so the machine is bit-identical to the one-instruction
    /// loop. Returns the instructions run (0: use `step_once`).
    fn run_fast(&mut self, budget: u32) -> u32 {
        // Two copies of the loop: the profiling one is chosen once per call, so the
        // plain one has no profile test at all.
        #[cfg(feature = "cf-profile")]
        if self.prof_on {
            return self.run_fast_loop::<true>(budget);
        }
        self.run_fast_loop::<false>(budget)
    }

    fn run_fast_loop<const PROF: bool>(&mut self, budget: u32) -> u32 {
        if budget == 0
            || self.error.is_some()
            || self.rx_pending
            || self.irq1_pending
            || !self.input_packets.is_empty()
            || self.midi.din_busy()
            || self.fs_clear_pending.is_some()
            || self.cpu.state != coldfire::RunState::Running
            || self.bus.board.has_host_events()
        {
            return 0;
        }
        let Some((timer_limit, mut level)) = self
            .bus
            .board
            .time_mut()
            .and_then(|time| time.idle_window())
        else {
            return 0;
        };
        let peer_level = self.pending_peer_frame_level();
        if ((self.cpu.sr >> 8) & 7) < u16::from(peer_level) {
            return 0;
        }
        // A masked peer IRQ doesn't prevent batching, but the instruction that unmasks it ends the batch.
        level = level.max(peer_level);
        let Some(ssi_limit) = self.bus.board.ssi_batch_limit() else {
            return 0;
        };
        let mut limit = timer_limit.min(ssi_limit);
        let calls = self.softfloat.counts.calls();
        // USB MIDI input: while a callback call is in progress `service_usb` does nothing (the return to the interrupted code is seen at
        // `ret_pc`, an observed PC), and while the next call is not due it does nothing either, so the fast loop runs up to the
        // instruction that makes it due (the guest tick moves one for one with icount) and `step_once` hands the bytes over there, at
        // the boundary it always did. A call that is due while the guest runs with the interrupt mask at the call's level or above (the
        // audio interrupt) waits for the mask to drop, which the loop's own IPL check ends the run for, as it does for a timer.
        if let Some(due_in) = self.midi.usb_due_in(self.cpu.icount) {
            if due_in == 0 {
                if ((self.cpu.sr >> 8) & 7) < u16::from(USB_LEVEL) {
                    return 0;
                }
                level = level.max(USB_LEVEL);
            } else {
                limit = limit.min(self.cpu.icount.wrapping_add(calls).saturating_add(due_in));
            }
        }
        // A MIDI DIN output transfer on the wire: run up to the instruction that makes its completion due, then let `step_once`
        // offer the interrupt.
        if let Some(due_in) = self.midi.tx_due_in(self.cpu.icount) {
            if due_in == 0 {
                return 0;
            }
            limit = limit.min(self.cpu.icount.wrapping_add(calls).saturating_add(due_in));
        }
        let epoch = self.bus.board.mmio_epoch();
        let last_pc_offset = self.main.len().saturating_sub(6);
        // `step` only adds to icount (one per instruction, none when it
        // stops), so the per-step deltas sum to the difference at exit.
        let start_icount = self.cpu.icount;
        let mut n = 0;
        #[cfg(feature = "cf-profile")]
        let prof_on = PROF;
        #[cfg(feature = "cf-profile")]
        let (mut next_sample, mut last_n) = (0u32, 0u32);
        while n < budget {
            let pc = self.cpu.pc;
            let outside = pc.wrapping_sub(MAIN_LOAD) as usize > last_pc_offset;
            if outside
                && (!self.ram_exec(pc)
                    || (self.observed_outside_main && self.observed_pcs.binary_search(&pc).is_ok()))
            {
                #[cfg(feature = "cf-profile")]
                if prof_on {
                    self.prof.exit(1, pc);
                }
                break;
            }
            #[cfg(feature = "cf-profile")]
            if prof_on && n >= next_sample {
                self.prof.sample(pc, u64::from((n - last_n).max(1)));
                last_n = n;
                next_sample = n + 64;
            }
            if !outside && self.watched(pc) {
                // Only fused-loop heads are handled here (0: step the head
                // like any other instruction); any other observed PC goes
                // to `step_once`.
                match self.at_watched(pc, budget - n, limit, calls) {
                    None => {
                        #[cfg(feature = "cf-profile")]
                        if prof_on {
                            self.prof.exit(2, pc);
                        }
                        break;
                    }
                    Some(0) => {}
                    Some(fused) => {
                        n += fused;
                        continue;
                    }
                }
            }
            let Some(before) = self.cpu.icount.checked_add(calls) else {
                break;
            };
            if let Some(capture) = &self.dspi2_capture {
                capture.set_icount(self.cpu.icount);
            }
            if let Some(late) = &self.late_send {
                late.set_icount(self.cpu.icount);
            }
            self.bus.current_icount = before;
            self.bus.board.set_clock(before);
            self.bus.clear();
            self.bus.current_pc = pc;
            let result = self.cpu.step_inline(&mut self.bus);
            #[cfg(feature = "cf-mix")]
            {
                let next = self.cpu.pc;
                self.mix_add(pc, 0, 1, Some(next), 0);
            }
            n += 1;
            let done = self.cpu.icount.wrapping_add(calls);
            if result.is_err()
                || done >= limit
                || self.cpu.last_exception.is_some()
                || self.cpu.state != coldfire::RunState::Running
                || self.bus.board.mmio_epoch() != epoch
                || ((self.cpu.sr >> 8) & 7) < u16::from(level)
            {
                #[cfg(feature = "cf-profile")]
                if prof_on {
                    let reason = if result.is_err() {
                        4
                    } else if done >= limit {
                        5
                    } else if self.cpu.last_exception.is_some()
                        || self.cpu.state != coldfire::RunState::Running
                    {
                        6
                    } else if self.bus.board.mmio_epoch() != epoch {
                        7
                    } else {
                        8
                    };
                    self.prof.exit(
                        reason,
                        if reason == 7 {
                            self.bus.board.last_epoch_addr()
                        } else {
                            pc
                        },
                    );
                }
                self.interpreted_instructions += self.cpu.icount.saturating_sub(start_icount);
                self.finish_step(result.map_err(|error| format!("{error:?}")));
                return n;
            }
        }
        self.interpreted_instructions += self.cpu.icount.saturating_sub(start_icount);
        // The skipped services would have seeded the IPL tracker each time.
        let sr = self.cpu.sr;
        if let Some(time) = self.bus.board.time_mut() {
            time.seed_sr(sr);
        }
        n
    }

    /// A watched PC inside `run_fast`: `None` for an observed PC (stop for
    /// `step_once`); at a fused-loop head, the instructions it ran (0: step
    /// the head like any other instruction).
    #[inline(never)]
    fn at_watched(&mut self, pc: u32, budget: u32, limit: u64, calls: u64) -> Option<u32> {
        if self.observed_pcs.binary_search(&pc).is_ok()
            || !self.fused_loops.iter().any(|(head, _, _)| *head == pc)
        {
            return None;
        }
        Some(self.run_fused_loop(pc, budget, limit, calls))
    }

    /// At a fused-loop head inside `run_fast`: run whole iterations with
    /// `Cpu::run_fused` while stepping them would not have stopped
    /// `run_fast` (the batch ends before the guest tick, icount + `calls`,
    /// reaches `limit`, and within `budget`). Same machine state as
    /// stepping: the instructions are counted as interpreted (`run_fast`
    /// adds the icount difference), and the bus/capture bookkeeping is left
    /// as the batch's last instruction set it. Returns the instructions run
    /// (0: step normally).
    fn run_fused_loop(&mut self, pc: u32, budget: u32, limit: u64, calls: u64) -> u32 {
        let Some(index) = self.fused_loops.iter().position(|(head, _, _)| *head == pc) else {
            return 0;
        };
        let (head, lp, ref code) = self.fused_loops[index];
        let offsets = lp.offsets();
        // The code is still what was recognised, every instruction is
        // decoded already (stepping would only hit the decode cache), and
        // no other observer watches a PC inside the body.
        if !self.bus.board.ram_matches(head, code)
            || offsets.iter().any(|&o| !self.cpu.decoded_at(head + o))
            || !self.fused_clean[index]
        {
            return 0;
        }
        let per = lp.instructions();
        // `run_fast` stops after an instruction once the tick reaches the
        // limit; the batch's last instruction must stay below it.
        let room = limit
            .saturating_sub(self.cpu.icount.saturating_add(calls))
            .saturating_sub(1);
        let max = (budget / per).min(u32::try_from(room / u64::from(per)).unwrap_or(u32::MAX));
        if max == 0 {
            return 0;
        }
        #[cfg(feature = "cf-profile")]
        let tf = if self.prof_on {
            crate::cputime::thread_cpu_ns()
        } else {
            0
        };
        let iterations = self.cpu.run_fused(&mut self.bus, lp, max);
        #[cfg(feature = "cf-profile")]
        if self.prof_on {
            self.prof.fused_add(
                head,
                u64::from(iterations) * u64::from(per),
                crate::cputime::thread_cpu_ns() - tf,
            );
        }
        if iterations == 0 {
            return 0;
        }
        #[cfg(feature = "cf-mix")]
        for (k, &o) in offsets.iter().enumerate() {
            // The loop's conditional branch is the last instruction and is taken every iteration.
            let taken = if k + 1 == offsets.len() {
                u64::from(iterations)
            } else {
                0
            };
            self.mix_add(head + o, 1, u64::from(iterations), None, taken);
        }
        let last = self.cpu.icount - 1;
        if let Some(capture) = &self.dspi2_capture {
            capture.set_icount(last);
        }
        self.bus.current_icount = last + calls;
        self.bus.board.set_clock(self.bus.current_icount);
        self.bus.current_pc = head + offsets[offsets.len() - 1];
        iterations * per
    }

    #[cfg(feature = "cf-mix")]
    fn mix_add(&mut self, pc: u32, path: usize, n: u64, next: Option<u32>, taken: u64) {
        let board = &mut self.bus.board;
        crate::cfmix::add(pc, path, n, next, taken, || {
            let mut w = |a: u32| board.fetch16(a).unwrap_or(0);
            coldfire::decode(pc, [w(pc), w(pc.wrapping_add(2)), w(pc.wrapping_add(4))])
        });
    }

    /// The exact instruction mix (feature `cf-mix`).
    #[cfg(feature = "cf-mix")]
    pub fn cf_mix(&self) -> serde_json::Value {
        let mut v = crate::cfmix::report();
        let c = &self.cpu.ctrl;
        v["ctrl"] = serde_json::json!({
            "cacr": c.cacr, "acr": c.acr, "rambar": c.rambar, "vbr": c.vbr,
        });
        v
    }

    #[cfg(feature = "cf-mix")]
    pub fn cf_mix_reset(&self) {
        crate::cfmix::reset();
    }

    fn step_once(&mut self) {
        let pc = self.cpu.pc;
        if let Some(capture) = &self.dspi2_capture {
            capture.set_icount(self.cpu.icount);
        }
        if let Some(late) = &self.late_send {
            late.set_icount(self.cpu.icount);
        }
        match self.oracle_ticks() {
            Ok(ticks) => {
                self.bus.current_icount = ticks;
                self.bus.board.set_clock(ticks);
            }
            Err(error) => {
                self.set_error(error);
                return;
            }
        }
        if !self.in_main(pc) && !self.ram_exec(pc) {
            self.set_error(format!("UnsupportedGuestPc({pc:#010x})"));
            return;
        }
        if !self.main_frame_latched {
            if pc == self.intro_callback_return
                && self
                    .intro_frames
                    .observe_callback_return(&mut self.bus.board, self.cpu.a[7])
            {
                self.mark(Mark::IntroRaster, "before_instruction");
            }
            if pc == self.set_pixel {
                self.mark(Mark::IntroPixel, "before_instruction");
            }
        }
        let watched = self.watched(pc);
        if watched {
            self.observe_marks(pc);
            if self.host_observers(pc) {
                return;
            }
        }
        self.frames.complete_at_return(
            &mut self.bus.board,
            self.current_tcb_addr,
            pc,
            self.cpu.a[7],
        );
        if pc == self.panel_diff && self.intro_done_hits > 0 {
            let ticks = match self.oracle_ticks() {
                Ok(ticks) => ticks,
                Err(error) => {
                    self.set_error(error);
                    return;
                }
            };
            if let Err(error) = self.frames.capture(
                &mut self.bus.board,
                self.current_tcb_addr,
                self.fb_front,
                ticks,
                self.cpu.a[7],
            ) {
                self.set_error(error);
                return;
            }
            // A new pending frame completes at its return PC: observe it.
            self.rebuild_watch();
        }
        match service_tx35_wait(
            &mut self.bus,
            &mut self.cpu,
            self.uart_wait,
            self.uart_handler,
        ) {
            Ok(true) => {
                self.drain_board();
                return;
            }
            Ok(false) => {}
            Err(error) => {
                self.set_error(error);
                self.drain_board();
                return;
            }
        }
        if self.bus.board.peer().is_some_and(|peer| peer.pending()) {
            let now = self.bus.current_icount;
            match service_peer(&mut self.bus, &mut self.cpu, now) {
                Ok(true) => {
                    self.drain_board();
                    return;
                }
                Ok(false) => {}
                Err(error) => {
                    self.set_error(error);
                    return;
                }
            }
        }
        if self.bus.board.dspi1_irq() || self.irq1_pending {
            match self.service_dspi1() {
                Ok(true) => return,
                Ok(false) => {}
                Err(error) => {
                    self.set_error(error);
                    return;
                }
            }
        }
        // `service_input` is a no-op unless a packet is queued or acknowledged.
        if self.rx_pending || !self.input_packets.is_empty() {
            match self.service_input() {
                Ok(true) => return,
                Ok(false) => {}
                Err(error) => {
                    self.set_error(error);
                    return;
                }
            }
        }
        if self.midi.busy() {
            let delivered = match self.service_midi_tx() {
                Ok(true) => Ok(true),
                Ok(false) => match self.service_midi() {
                    Ok(true) => Ok(true),
                    Ok(false) => self.service_usb(),
                    Err(error) => Err(error),
                },
                Err(error) => Err(error),
            };
            match delivered {
                Ok(true) => return,
                Ok(false) => {}
                Err(error) => {
                    self.set_error(error);
                    return;
                }
            }
        }
        if watched && self.idle_spins.contains(&pc) {
            self.idle_passes += 1;
            if self.idle_passes.is_multiple_of(20_000)
                && let Err(error) =
                    self.cpu
                        .take_interrupt(&mut self.bus.board, 32, None, InterruptPolicy::Oracle)
            {
                self.set_error(format!("IdleYieldPoisoned({error:?})"));
                return;
            }
        }
        if watched && self.midi.usb.enabled {
            self.observe_usb_tx(pc);
        }
        self.bus.clear();
        self.bus.current_pc = pc;
        let result = if watched && pc == self.flash_read {
            let result = hle_flash_read(&mut self.bus, &mut self.cpu, &self.flash, &mut Vec::new());
            if result.is_ok() {
                self.cpu.icount += 1;
                self.flash_hle_calls += 1;
            }
            result
        } else if watched
            && (Some(pc) == self.flash_erase || Some(pc) == self.flash_program)
            && matches!(
                hle_flash_write(
                    &mut self.bus,
                    &mut self.cpu,
                    &mut self.flash,
                    Some(pc) == self.flash_erase,
                    &mut self.flash_writes,
                ),
                Ok(true)
            )
        {
            self.cpu.icount += 1;
            Ok(())
        } else if watched
            && self.softfloat.try_call(
                &mut self.cpu,
                &mut self.bus.board,
                MAIN_LOAD + self.main.len() as u32,
            )
        {
            Ok(())
        } else {
            #[cfg(feature = "diagnostic-profile")]
            self.telemetry.sample(
                self.interpreted_instructions,
                pc,
                if self.main_frame_latched {
                    2
                } else if self.intro_frames.latest.is_some() {
                    1
                } else {
                    0
                },
            );
            let before = self.cpu.icount;
            let result = self
                .cpu
                .step(&mut self.bus)
                .map_err(|error| format!("{error:?}"));
            self.interpreted_instructions += self.cpu.icount.saturating_sub(before);
            result
        };
        #[cfg(feature = "cf-mix")]
        {
            let next = self.cpu.pc;
            self.mix_add(pc, 0, 1, Some(next), 0);
        }
        self.finish_step(result);
    }

    /// Everything after the CPU step of one instruction: host-event drain, the
    /// SSI and timer boundary services, and the exception check.
    fn finish_step(&mut self, result: Result<(), String>) {
        if self.fs_clear_pending.is_some() {
            self.observe_fs_completion(result.is_ok());
        }
        self.drain_board();
        let mut timer_delivered = false;
        if result.is_ok() {
            let done = match self.oracle_ticks() {
                Ok(ticks) => ticks,
                Err(error) => {
                    self.set_error(error);
                    return;
                }
            };
            match self.service_ssi(done) {
                Ok(delivered) => timer_delivered |= delivered,
                Err(error) => self.set_error(error),
            }
            match service_timers(
                &mut self.bus,
                &mut self.cpu,
                done,
                &mut self.deliveries,
                &mut self.delivery_counts,
                &mut self.delivery_dropped,
            ) {
                Ok(count) => {
                    timer_delivered |= count != 0;
                    #[cfg(feature = "diagnostic-events")]
                    if count != 0 {
                        self.event(EventKind::TimerDeliveries, count);
                    }
                }
                Err(error) => self.set_error(error),
            }
        }
        if let Err(error) = result {
            self.set_error(error);
        } else if self
            .cpu
            .last_exception
            .is_some_and(|vector| vector != 32 && !timer_delivered && !self.deliver_exceptions)
        {
            self.set_error(format!(
                "exception vector {}",
                self.cpu.last_exception.unwrap()
            ));
        }
    }

    fn observe_marks(&mut self, pc: u32) {
        if self.midi.usb.enabled {
            self.observe_usb(pc);
        }
        if !self.spans.is_empty() {
            self.spans.observe(pc, self.cpu.icount);
        }
        if !self.pc_probe.is_empty() {
            let board = &mut self.bus.board;
            self.pc_probe.observe(
                pc,
                self.cpu.icount,
                self.cpu.sr,
                self.cpu.a[7],
                &mut |addr| board.read32(addr).ok(),
            );
        }
        if let Some(hits) = self.probe_hits.get_mut(&pc) {
            *hits += 1;
            let ret = self.bus.board.read32(self.cpu.a[7]).unwrap_or(0);
            let arg = self
                .bus
                .board
                .read32(self.cpu.a[7].wrapping_add(4))
                .unwrap_or(0);
            let entry = self.probe_rets.entry((pc, ret, arg)).or_insert((0, 0));
            entry.0 += 1;
            entry.1 = self.cpu.icount;
        }
        if pc == self.task_create {
            self.task_create_hits += 1;
            if self.task_create_hits == 1 {
                self.mark(Mark::TaskCreated, "before_instruction");
            }
        }
        if pc == self.mainloop {
            self.mainloop_hits += 1;
            if self.mainloop_hits == 1 {
                self.mainloop_tcb = self.bus.board.read32(self.current_tcb_addr).unwrap_or(0);
            }
        }
        if pc == self.job_pump {
            self.job_pump_hits += 1;
        }
        if pc == self.intro_done {
            self.intro_done_hits += 1;
            if self.intro_done_hits == 1 {
                self.mark(Mark::IntroDone, "before_instruction");
            }
        }
        if pc == self.display_start {
            self.display_start_hits += 1;
            if self.display_start_hits == 1 {
                self.mark(Mark::DisplayStart, "before_instruction");
            }
        }
        if let Some((entry, completion, success, done)) = self.fs_worker {
            if pc == entry {
                self.fs_starts += 1;
                if self.fs_starts == 1 {
                    self.mark(Mark::FilesystemStart, "before_instruction");
                }
                self.fs_active = true;
                self.fs_last_complete = None;
                self.fs_success_result = None;
            }
            if pc == completion + 12 && self.fs_active {
                self.fs_clear_pending = Some((success, done, completion + 18));
            }
        }
    }

    fn observe_fs_completion(&mut self, step_ok: bool) {
        if let Some((success, done, expected_pc)) = self.fs_clear_pending.take()
            && step_ok
            && self.cpu.pc == expected_pc
            && self.fs_active
            && self.bus.board.read8(done).ok() == Some(1)
        {
            self.fs_success_result = match self.bus.board.read8(success).ok() {
                Some(0) => Some(false),
                Some(1) => Some(true),
                _ => None,
            };
            self.fs_completions += 1;
            self.mark(Mark::FilesystemComplete, "after_instruction");
            self.fs_last_complete = self.oracle_ticks().ok();
            self.fs_active = false;
        }
    }

    fn drain_board(&mut self) {
        if !self.bus.board.has_host_events() {
            return;
        }
        let completions = self.bus.board.take_completion_events();
        self.completion_events += completions.len() as u64;
        #[cfg(feature = "diagnostic-events")]
        if !completions.is_empty() {
            self.event(EventKind::StorageCompletion, completions.len() as u64);
        }
        for completion in completions {
            match completion {
                CompletionEvent::Dma59 { .. } => self.completion_kind_counts[0] += 1,
                CompletionEvent::Data { .. } => self.completion_kind_counts[1] += 1,
                CompletionEvent::Command { .. } => self.completion_kind_counts[2] += 1,
            }
        }
        for op in self.bus.board.take_card_trace() {
            self.bus
                .guards
                .note_card(op.cmd, op.arg, op.bytes, self.bus.current_icount);
        }
        let ranges = self.bus.board.take_dma_written_ranges();
        let sources = self.bus.board.take_dma_sources();
        if !self.bus.guards.is_empty() {
            for (&(address, bytes), src) in ranges.iter().zip(sources) {
                self.bus
                    .guards
                    .note_dma(src, address, bytes, self.bus.current_icount);
            }
        }
        // DMA into a page with decoded instructions (code run from RAM).
        for &(address, bytes) in &ranges {
            self.cpu.invalidate_external_write(address, bytes);
        }
        self.dma_ranges += ranges.len() as u64;
        self.dma_bytes += ranges.iter().map(|(_, bytes)| *bytes as u64).sum::<u64>();
        #[cfg(feature = "diagnostic-events")]
        for &(address, bytes) in &ranges {
            self.event(
                EventKind::DmaWrite,
                (u64::from(address) << 32) | bytes as u64,
            );
        }
        let started = self.bus.board.take_midi_tx_started();
        if started != 0 {
            let per_byte = periph::clock::scale_instr(crate::midi::WIRE_PERIOD, self.ips);
            let from = self.midi.tx_due.unwrap_or(0).max(self.cpu.icount);
            self.midi.tx_due = Some(from + started * per_byte);
            self.midi.tx_dma += 1;
        }
        let uart = self.bus.board.take_uart_tx();
        let uart_bytes = uart.len() as u64;
        if uart_bytes != 0 {
            panel_tx_log(self.cpu.icount, &uart);
            self.panel_leds.feed(&uart);
        }
        self.uart_bytes += uart_bytes;
        if uart_bytes != 0 {
            self.mark(Mark::UartTx, "after_instruction");
        }
        #[cfg(feature = "diagnostic-events")]
        if uart_bytes != 0 {
            self.event(EventKind::UartTx, uart_bytes);
        }
    }

    fn refresh_frame(&mut self) {
        if let Some(frame) = self.frames.latest_for(self.mainloop_tcb)
            && (self.main_frame_latched || frame.lit_bytes > 0)
        {
            self.main_frame_latched = true;
            if self.current_frame.as_ref() != Some(&frame.raw) {
                self.publish_frame("main", frame.raw.clone());
            }
            return;
        }
        if !self.main_frame_latched
            && let Some(raw) = &self.intro_frames.latest
            && self.current_frame.as_ref() != Some(raw)
        {
            self.publish_frame("intro", raw.clone());
        }
    }

    fn publish_frame(&mut self, source: &str, raw: Vec<u8>) {
        self.mark(
            if source == "intro" {
                Mark::IntroPublished
            } else {
                Mark::MainPublished
            },
            "chunk_end",
        );
        self.current_frame = Some(raw);
        self.frame_source = Some(source.into());
        self.frame_revision = self.frame_revision.wrapping_add(1);
    }

    fn queue_packet(&mut self, header: u8, value: u8) -> Result<(), String> {
        if self.input_packets.len() > 1022 {
            return Err("panel input queue full".into());
        }
        self.input_packets.push_back(header);
        self.input_packets.push_back(value);
        Ok(())
    }

    fn input_state(&mut self) -> Option<(u32, u32, u32)> {
        let base = self.bus.board.read32(self.uart_ring_ptr).ok()?;
        let consumed = self.bus.board.read32(self.uart_consume).ok()?;
        let callback = self.bus.board.read32(self.uart_callback).ok()?;
        let daddr = self.bus.board.read32(TCD34_DADDR).ok()?;
        let saddr = self.bus.board.read32(TCD34_BASE).ok()?;
        let attr = self.bus.board.read16(TCD34_BASE + 4).ok()?;
        let nbytes = self.bus.board.read32(TCD34_BASE + 8).ok()?;
        let vector = self
            .bus
            .board
            .read32(self.cpu.ctrl.vbr.wrapping_add(4 * u32::from(RX_VECTOR)))
            .ok()?;
        if base & 1023 != 0
            || !self.bus.board.can_write_ram_range(base, 1024)
            || consumed >= 1024
            || !base
                .checked_add(1024)
                .is_some_and(|end| (base..end).contains(&daddr))
            || saddr != 0xec07_000c
            || attr != 0x0050
            || nbytes != 1
            || !(MAIN_LOAD..MAIN_LOAD + self.main.len() as u32).contains(&callback)
            || !self.bus.board.can_write_ram_range(callback, 2)
            || !self
                .bus
                .board
                .can_write_ram_range(self.cpu.ctrl.vbr.wrapping_add(4 * u32::from(RX_VECTOR)), 2)
            || vector != self.uart_rx_isr
        {
            return None;
        }
        Some((base, consumed, daddr))
    }

    /// Deliver the DSPI1 peer's interrupts once the guest's mask and priority
    /// allow them: first the RX completion (eDMA channel 14, INTC0 source 22,
    /// vector 86), then the peer's IRQ1 (EPORT, source 1, vector 65) that it
    /// raises after every transfer -- the command phase waits for it before
    /// reading the response back (`FUN_400124a0`/`FUN_40012500`).
    fn service_dspi1(&mut self) -> Result<bool, String> {
        let (source, vector) = if self.bus.board.dspi1_irq() {
            (22u32, 86u8)
        } else {
            (1, 65)
        };
        const INTC0_BASE: u32 = 0xfc04_8000;
        let level = self
            .bus
            .board
            .read8(INTC0_BASE + 0x40 + source)
            .map_err(|_| "DSPI1 ICR")?
            & 7;
        let imrl = self
            .bus
            .board
            .read32(INTC0_BASE + 0x0c)
            .map_err(|_| "DSPI1 IMRL")?;
        if level == 0 || (imrl >> source) & 1 != 0 || ((self.cpu.sr >> 8) & 7) >= u16::from(level) {
            if vector == 65 {
                // The pin pulsed while the guest had it masked: edge lost.
                self.irq1_pending = false;
            }
            return Ok(false);
        }
        let stack = if self.cpu.sr & 0x2000 == 0 && self.cpu.ctrl.cacr & 0x20 != 0 {
            self.cpu.other_a7
        } else {
            self.cpu.a[7]
        };
        let frame = (stack & !3).wrapping_sub(8);
        if !self.bus.board.can_write_ram_range(frame, 8) {
            return Ok(false);
        }
        match self.cpu.take_interrupt(
            &mut self.bus.board,
            vector,
            Some(level),
            InterruptPolicy::Oracle,
        ) {
            Ok(true) => {
                self.delivery_counts[usize::from(vector)] += 1;
                if vector == 86 {
                    self.bus.board.clear_dspi1_irq();
                    self.irq1_pending = true;
                } else {
                    self.irq1_pending = false;
                }
                Ok(true)
            }
            Ok(false) => Err("DSPI1 handler rejected".into()),
            Err(error) => Err(format!("DSPI1 delivery poisoned({error:?})")),
        }
    }

    /// Queue MIDI DIN bytes for the guest. `period` is the instruction count between two bytes
    /// (`midi::WIRE_PERIOD` is the real wire rate; 0 delivers as fast as the guest takes its interrupt).
    pub fn midi_in(&mut self, bytes: &[u8], period: u64) -> Result<usize, String> {
        if self.midi.queue.len() + bytes.len() > crate::midi::QUEUE_MAX {
            return Err("midi input queue full".into());
        }
        if !self.midi.busy() {
            self.midi.next_ic = self.cpu.icount;
        }
        self.midi.period = period;
        self.midi.queue.extend(bytes.iter().copied());
        Ok(self.midi.queue.len())
    }

    /// Queue bytes for the firmware's USB MIDI receive callback (cable 0). USB itself is not modelled: the bytes are
    /// handed to the callback in an interrupt taken at the next instruction boundary the guest allows, in chunks
    /// of at most 64 bytes one USB frame apart. Errors when this image has no resolvable USB MIDI callback.
    pub fn usb_midi_in(&mut self, bytes: &[u8]) -> Result<usize, String> {
        self.usb_midi_in_paced(bytes, None, None)
    }

    /// `usb_midi_in` with the delivery model chosen: `chunk` bytes per callback call (at most 384, the most one 512-byte packet of
    /// 4-byte events carries; default `USB_CHUNK`) and `period` instructions between two calls (default `USB_PERIOD`, one full-speed
    /// frame; a high-speed microframe is 16,500). The period stays for the later calls until another is given.
    pub fn usb_midi_in_paced(
        &mut self,
        bytes: &[u8],
        chunk: Option<usize>,
        period: Option<u64>,
    ) -> Result<usize, String> {
        use crate::midi::{USB_CHUNK, UsbItem};
        let chunk = chunk.unwrap_or(USB_CHUNK);
        if chunk == 0 || chunk > 384 {
            return Err("usb chunk is 1 to 384 bytes".into());
        }
        self.enable_usb()?;
        if let Some(p) = period {
            self.midi.usb.period = p;
        }
        if !self.midi.busy() {
            self.midi.usb.next_ic = self.cpu.icount;
        }
        if self.midi.usb.sys_error.is_some() {
            return Ok(0); // the controller is wedged: the input is dropped
        }
        for piece in bytes.chunks(chunk) {
            self.midi.usb.queue.push_back(UsbItem::Midi(piece.to_vec()));
        }
        Ok(self.midi.usb.queue.len())
    }

    /// Start recording what the firmware sends to the USB MIDI transmit function without queueing input.
    pub fn usb_midi_watch(&mut self) -> Result<(), String> {
        self.usb_midi_in(&[]).map(|_| ())
    }

    /// The MIDI bytes the firmware handed to the USB transmit function since the last call.
    pub fn take_usb_out(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.midi.usb.out)
    }

    /// True when the guest has registered the USB callbacks in this boot (the slots of its registration function hold them). An image
    /// whose registration code is not the known shape is not gated.
    fn usb_registered(&mut self) -> bool {
        let Some((slot0, slot1)) = self.midi.usb.slots else {
            return true;
        };
        let slot0 = self.bus.board.read32(slot0).unwrap_or(0);
        let slot1 = self.bus.board.read32(slot1).unwrap_or(0);
        crate::midi::usb_registered(slot0, slot1, self.midi.usb.rx_cb)
    }

    /// Hand the next chunk to the USB receive callback: an interrupt frame is pushed as for a hardware interrupt,
    /// the chunk and the callback's arguments are built below it, and the PC goes to the callback. The callback returns
    /// to an `rte` of the firmware; `observe_usb` sees it, pops the arguments and restores d0, d1, a0, a1.
    fn service_usb(&mut self) -> Result<bool, String> {
        const LEVEL: u8 = USB_LEVEL;
        if !self.midi.usb.enabled || self.midi.usb.sys_error.is_some() {
            return Ok(false);
        }
        self.midi.usb.unregistered = !self.usb_registered();
        if self.midi.usb.unregistered
            || self.midi.usb.active.is_some()
            || self.midi.usb.queue.is_empty()
            || self.cpu.icount < self.midi.usb.next_ic
            || ((self.cpu.sr >> 8) & 7) >= u16::from(LEVEL)
            || self.cpu.state != coldfire::RunState::Running
        {
            return Ok(false);
        }
        if self.midi.usb.ret_pc == 0 {
            // An `rte` at the end of the MIDI receive ISR: only this ISR returns here with these arguments.
            let handler = self
                .bus
                .board
                .read32(
                    self.cpu
                        .ctrl
                        .vbr
                        .wrapping_add(4 * u32::from(crate::midi::RX_VECTOR)),
                )
                .map_err(|_| "usb: vector")?;
            let at = handler.checked_sub(MAIN_LOAD).ok_or("usb: handler")? as usize;
            let scan = self.main.get(at..at + 0x100).ok_or("usb: handler range")?;
            let rte = (0..scan.len() - 1)
                .step_by(2)
                .find(|&k| scan[k..k + 2] == [0x4e, 0x73])
                .ok_or("usb: no rte after the MIDI receive ISR")?;
            self.midi.usb.ret_pc = handler + rte as u32;
            self.rebuild_watch();
        }
        let chunk = match self.midi.usb.queue.front() {
            Some(crate::midi::UsbItem::Midi(chunk)) => chunk.clone(),
            _ => return self.service_usb_bulk(),
        };
        let stack = if self.cpu.sr & 0x2000 == 0 && self.cpu.ctrl.cacr & 0x20 != 0 {
            self.cpu.other_a7
        } else {
            self.cpu.a[7]
        };
        if !self.bus.board.can_write_ram_range(
            (stack & !3).wrapping_sub(512 + chunk.len() as u32),
            512 + chunk.len(),
        ) {
            return Ok(false);
        }
        let saved = [self.cpu.d[0], self.cpu.d[1], self.cpu.a[0], self.cpu.a[1]];
        match self.cpu.take_interrupt(
            &mut self.bus.board,
            crate::midi::RX_VECTOR,
            Some(LEVEL),
            InterruptPolicy::Oracle,
        ) {
            Ok(true) => {}
            Ok(false) => return Ok(false),
            Err(error) => return Err(format!("USB MIDI delivery poisoned({error:?})")),
        }
        let frame_sp = self.cpu.a[7];
        let data = frame_sp.wrapping_sub(chunk.len() as u32) & !3;
        self.poke_bytes(data, &chunk)?;
        let mut sp = data;
        for word in [chunk.len() as u32, data, self.midi.usb.ret_pc] {
            sp -= 4;
            self.bus
                .board
                .write32(sp, word)
                .map_err(|_| "usb: stack write")?;
        }
        self.cpu.a[7] = sp;
        self.cpu.pc = self.midi.usb.rx_cb;
        if self.midi.usb.trace {
            eprintln!(
                "usbtrace rx ic={} len={} hash={:016x}",
                self.cpu.icount,
                chunk.len(),
                crate::midi::trace_hash(&chunk)
            );
        }
        self.midi.usb.queue.pop_front();
        self.midi.usb.in_bytes += chunk.len() as u64;
        self.midi.usb.calls += 1;
        self.midi.usb.next_ic = self.cpu.icount + self.midi.usb.period;
        self.midi.usb.active = Some(crate::midi::UsbCall {
            sp_after_rts: sp + 4,
            frame_sp,
            saved,
        });
        Ok(true)
    }

    /// Start the USB hand-over (idempotent): the callback and transmit function of the stock USB MIDI port, and the watch on the return of the interrupt.
    fn enable_usb(&mut self) -> Result<(), String> {
        use crate::midi::{USB_PERIOD, resolve_usb};
        if !self.midi.usb.enabled {
            let (rx, tx) = resolve_usb(&self.main)
                .ok_or("this image has no USB MIDI callback this emulator knows")?;
            self.midi.usb.rx_cb = rx;
            self.midi.usb.tx_fn = tx;
            self.midi.usb.slots = crate::midi::resolve_usb_slots(&self.main, MAIN_LOAD);
            if self.midi.usb.slots.is_none() {
                eprintln!(
                    "usb: unknown registration code: USB MIDI delivery is not gated on the registration"
                );
            }
            self.midi.usb.period = periph::clock::scale_instr(USB_PERIOD, self.ips);
            self.midi.usb.enabled = true;
            self.midi.usb.trace =
                std::env::var("DIGI_USB_TRACE").is_ok_and(|v| !v.is_empty() && v != "0");
            if self.midi.usb.trace {
                self.midi.usb.trace_pcs = std::env::var("DIGI_USB_TRACE_PCS")
                    .unwrap_or_default()
                    .split(',')
                    .filter_map(|a| u32::from_str_radix(a.trim().trim_start_matches("0x"), 16).ok())
                    .collect();
            }
            self.rebuild_watch();
        }
        Ok(())
    }

    /// `usb.bulk.in`: a host message on the vendor bulk endpoint (EP2 OUT of `core/usb-bulk`), in the order of the other USB input. The message fills
    /// the dTDs the guest has queued on EP2 OUT, one per delivery `period` instructions apart (default one 16 KiB transfer at high speed), through
    /// the guest's own completion callbacks at interrupt level, as the controller would; with no dTD queued the host is NAKed and the message waits.
    /// A message of a multiple of 512 bytes ends with the zero-length packet a host sends. `connect` is the address of the adapter's connect
    /// callback (`usb_bulk_connect`, from the patch plan): it is called first, as the firmware calls it after the bus reset that follows the
    /// enumeration, which the emulator does not model. The messages of `usb.bulk.in` and the bytes of `midi.usb.in` share one queue.
    pub fn usb_bulk_in(
        &mut self,
        bytes: &[u8],
        period: Option<u64>,
        connect: Option<u32>,
        zlp: Option<bool>,
    ) -> Result<usize, String> {
        use crate::midi::{UsbItem, resolve_queue_td, usb_queue_head_base};
        self.enable_usb()?;
        if self.midi.usb.bulk_queue_fn == 0 {
            let queue_td = resolve_queue_td(&self.main)
                .ok_or("this image has no USB queue function this emulator knows")?;
            self.midi.usb.qh_base = usb_queue_head_base(&self.main)
                .ok_or("this image has no USB queue head base this emulator knows")?;
            self.midi.usb.bulk_queue_fn = queue_td;
            self.rebuild_watch();
        }
        self.midi.usb.period = period.unwrap_or(BULK_PERIOD);
        if self.midi.usb.sys_error.is_some() {
            return Ok(0); // the controller is wedged: the message is dropped
        }
        if !self.midi.busy() {
            self.midi.usb.next_ic = self.cpu.icount;
        }
        if let Some(pc) = connect {
            // a bus reset does not wait for the transfers in progress: it comes first, now
            self.midi.usb.queue.push_front(UsbItem::Call(pc, vec![]));
            self.midi.usb.next_ic = self.cpu.icount;
        }
        if !bytes.is_empty() {
            // a host ends a frame of a multiple of 512 bytes with a zero-length packet (`zlp` false: it does not, the transfer stays open)
            let end = zlp.unwrap_or(true) && bytes.len() % 512 == 0;
            self.midi
                .usb
                .queue
                .push_back(UsbItem::Bulk(bytes.to_vec(), end));
        } else if zlp == Some(true) {
            // only the zero-length packet: it ends the transfer a frame without one left open
            self.midi.usb.queue.push_back(UsbItem::Bulk(vec![], true));
        }
        self.midi.usb.bulk_in_bytes += bytes.len() as u64;
        Ok(self.midi.usb.queue.len())
    }

    /// `usb.ctrl`: one control request on EP0. The 8 setup bytes go to `setup_addr`, then the guest function `call` (the setup handler, no arguments)
    /// runs at interrupt level; the emulator runs until it has returned (at most 200 M instructions). Each entry to `send` (the guest's EP0 send
    /// function: length at (4,SP), pointer at (8,SP)) is recorded with `min(length, 0x1000)` bytes, and the function runs on. Returns the entries in
    /// order and whether a 32-bit write set a stall bit of ENDPTCTRL0 meanwhile. The capture of `send` is armed only during the call; on an error
    /// the queued call is dropped.
    pub fn usb_ctrl(
        &mut self,
        setup: [u8; 8],
        setup_addr: u32,
        call: u32,
        send: u32,
    ) -> Result<(Vec<(u32, Vec<u8>)>, bool), String> {
        use crate::midi::UsbItem;
        self.enable_usb()?;
        if self.midi.usb.sys_error.is_some() {
            return Err("the USB controller is wedged (system error)".into());
        }
        let result = self.usb_ctrl_run(setup, setup_addr, call, send);
        self.midi.usb.ctrl_send = 0;
        self.rebuild_watch();
        if result.is_err() {
            // `active` stays: a call already running in the guest cannot be cut off safely
            self.midi
                .usb
                .queue
                .retain(|i| !matches!(i, UsbItem::Call(pc, _) if *pc == call));
            self.midi.usb.ctrl_sent.clear();
        }
        result
    }

    fn usb_ctrl_run(
        &mut self,
        setup: [u8; 8],
        setup_addr: u32,
        call: u32,
        send: u32,
    ) -> Result<(Vec<(u32, Vec<u8>)>, bool), String> {
        use crate::midi::UsbItem;
        self.midi.usb.ctrl_send = send;
        self.midi.usb.ctrl_sent.clear();
        self.rebuild_watch();
        self.bus.board.usb_ep0_setup();
        self.poke_bytes(setup_addr, &setup)?;
        // a bus event: ahead of the queued input, as the `connect` call of `usb.bulk.in`
        self.midi.usb.queue.push_front(UsbItem::Call(call, vec![]));
        self.midi.usb.next_ic = self.cpu.icount;
        let mut left: u64 = 200_000_000;
        loop {
            let snapshot = self.step_chunk(100_000);
            if let Some(error) = snapshot.status.error {
                return Err(error);
            }
            let queued = self
                .midi
                .usb
                .queue
                .iter()
                .any(|i| matches!(i, UsbItem::Call(pc, _) if *pc == call));
            if !queued && self.midi.usb.active.is_none() {
                break;
            }
            left = left.saturating_sub(100_000);
            if left == 0 {
                return Err("usb.ctrl: the setup handler did not return".into());
            }
        }
        let stalled = self.bus.board.usb_ep0_stall_take();
        Ok((std::mem::take(&mut self.midi.usb.ctrl_sent), stalled))
    }

    /// Start the capture of EP2 IN without queueing input.
    pub fn usb_bulk_watch(&mut self) -> Result<(), String> {
        self.usb_bulk_in(&[], None, None, None).map(|_| ())
    }

    /// The USB controller's PHY events since the last call (ULPI viewport accesses, USBCMD.RS changes) and the PHY register file.
    /// Set or clear USBCMD.RS as a write to the register (the PHY log sees the change): a controller that something else started or stopped.
    pub fn set_usb_run(&mut self, on: bool) {
        const USBCMD: u32 = 0xfc0b_0140;
        let old = self.bus.board.read32(USBCMD).unwrap_or(0);
        let new = if on { old | 1 } else { old & !1 };
        let _ = self.bus.board.write32(USBCMD, new);
    }

    /// VBUS present or absent at the USB controller (OTGSC.BSV).
    pub fn set_usb_vbus(&mut self, present: bool) {
        self.bus.board.set_usb_vbus(present);
    }

    /// Each event is `(kind, a, b)`: `("w", reg, value)` a ULPI viewport write, `("r", reg, value)` a read, `("rs", 0 or 1, 0)` a change of USBCMD.RS, `("rst", 1, 0)` a controller reset (USBCMD.RST written 1).
    pub fn take_usb_phy(&mut self) -> (Vec<(&'static str, u8, u8)>, Vec<u8>) {
        use machine::UsbPhyEvent;
        let (events, regs) = self.bus.board.usb_phy_take();
        let events = events
            .into_iter()
            .map(|e| match e {
                UsbPhyEvent::PhyWrite { reg, value } => ("w", reg, value),
                UsbPhyEvent::PhyRead { reg, value } => ("r", reg, value),
                UsbPhyEvent::RunStop(on) => ("rs", u8::from(on), 0),
                UsbPhyEvent::Reset => ("rst", 1, 0),
            })
            .collect();
        (events, regs)
    }

    /// What the guest queued on EP2 IN since the last call.
    pub fn take_bulk_out(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.midi.usb.bulk_out)
    }

    /// One non-MIDI item of the USB queue, at its time: the effect on the guest's USB structures, then the call or calls. Everything the stock
    /// completion loop does to a finished dTD (`vector_134_handler` and `FUN_400059aa`) is done here for the head dTD of the endpoint: the data
    /// and the remaining count in the dTD, the unlink from the endpoint's list, then its free callback (+0x38) and completion callback (+0x24).
    /// With nothing to complete (no dTD queued) the item stays and the host retries a period later.
    fn service_usb_bulk(&mut self) -> Result<bool, String> {
        use crate::midi::UsbItem;
        let (qh_ep2_out, qh_ep2_in) = (
            self.midi.usb.qh_base + crate::midi::QH_EP2_OUT,
            self.midi.usb.qh_base + crate::midi::QH_EP2_IN,
        );
        const LEVEL: u8 = USB_LEVEL;
        struct Plan {
            pokes: Vec<(u32, Vec<u8>)>,
            words: Vec<(u32, u32)>,
            steps: Vec<(u32, Vec<u32>)>,
            /// What stays queued of the item (the rest of a message), if anything.
            rest: Option<UsbItem>,
            /// Not a call into the guest: the item is dropped.
            skip: bool,
        }
        let rd = |board: &mut machine::Board, a: u32| {
            board
                .read32(a)
                .map_err(|_| format!("usb bulk: read {a:#x}"))
        };
        let retry = |this: &mut Self| {
            this.midi.usb.bulk_naks += 1;
            // EP2 OUT is NAKed, but the other endpoints are independent: whatever else is queued (USB MIDI bytes, a completion) goes first, and the
            // host tries EP2 again a period later
            let other = this
                .midi
                .usb
                .queue
                .iter()
                .position(|i| !matches!(i, UsbItem::Bulk(..)));
            if let Some(at) = other.filter(|&at| at > 0) {
                let item = this.midi.usb.queue.remove(at).expect("position found");
                this.midi.usb.queue.push_front(item);
                this.midi.usb.next_ic = this.cpu.icount;
            } else {
                this.midi.usb.next_ic = this.cpu.icount + this.midi.usb.period;
            }
            Ok(false)
        };
        let plan = {
            let board = &mut self.bus.board;
            match self.midi.usb.queue.front().expect("queue checked") {
                UsbItem::Midi(_) => unreachable!("a MIDI item is delivered by service_usb"),
                UsbItem::Call(pc, args) => Plan {
                    pokes: vec![],
                    words: vec![],
                    steps: vec![(*pc, args.clone())],
                    rest: None,
                    skip: false,
                },
                UsbItem::Bulk(msg, zlp) => {
                    // the controller: EP2 OUT must be on and a dTD queued and active, else the host is NAKed
                    let ctrl = rd(board, USB_ENDPTCTRL2)?;
                    let head = rd(board, qh_ep2_out + 0x30)?;
                    if ctrl & 0x80 == 0 || head == 0 {
                        return retry(self);
                    }
                    let token = rd(board, head + 4)?;
                    if token & 0x80 == 0 {
                        return retry(self);
                    }
                    let mut pages = [0u32; 5];
                    for (k, page) in pages.iter_mut().enumerate() {
                        *page = rd(board, head + 8 + 4 * k as u32)?;
                    }
                    if let Some(fault) = dtd_prime_fault(head, token, &pages, true) {
                        self.usb_system_error(format!("EP2 OUT: {fault}"));
                        return Ok(false);
                    }
                    let mut remaining = ((token >> 16) & 0x7fff) as usize;
                    let total = rd(board, head + 0x20)?;
                    let mut at = total as usize - remaining; // bytes the dTD holds already (a message may span packets and dTDs)
                    // the host's packets: 512 bytes each, into the dTD's page array; the dTD completes when its count is used up or a packet
                    // shorter than 512 bytes (a zero-length one too) ends the transfer
                    let mut pokes: Vec<(u32, Vec<u8>)> = vec![];
                    let mut pos = 0;
                    let mut complete = false;
                    while pos < msg.len() && remaining > 0 {
                        let n = (msg.len() - pos).min(512).min(remaining);
                        if let Some(fault) = dtd_packet_fault(&pages, at, n) {
                            self.usb_system_error(format!("EP2 OUT: {fault}"));
                            return Ok(false);
                        }
                        pokes.extend(dtd_segments(&pages, at, &msg[pos..pos + n]));
                        pos += n;
                        at += n;
                        remaining -= n;
                        if n < 512 || remaining == 0 {
                            complete = true;
                            break;
                        }
                    }
                    let filled_by_size = complete && pos == msg.len() && remaining == 0;
                    if !complete && pos == msg.len() && *zlp {
                        if let Some(fault) = dtd_packet_fault(&pages, at, 0) {
                            self.usb_system_error(format!("EP2 OUT: {fault}"));
                            return Ok(false);
                        }
                        complete = true; // the zero-length packet ends the transfer
                    }
                    let rest = if pos < msg.len() {
                        Some(UsbItem::Bulk(msg[pos..].to_vec(), *zlp))
                    } else if filled_by_size && *zlp {
                        // the dTD was filled to its last byte: the zero-length packet goes to the next one
                        Some(UsbItem::Bulk(vec![], true))
                    } else {
                        None
                    };
                    let mut words = vec![];
                    let mut steps = vec![];
                    if complete {
                        let buf = rd(board, head + 0x30)?;
                        let next = rd(board, head)?;
                        let free = rd(board, head + 0x38)?;
                        let done = rd(board, head + 0x24)?;
                        if free != 0 {
                            steps.push((free, vec![head]));
                        }
                        if done != 0 {
                            steps.push((done, vec![at as u32, buf]));
                        }
                        let (new_head, clear_tail) = if next & 1 != 0 {
                            (0, true)
                        } else {
                            (next, false)
                        };
                        words.push((head + 4, ((remaining as u32) << 16) | (token & 0x8000)));
                        words.push((head, 0));
                        words.push((qh_ep2_out + 0x30, new_head));
                        if clear_tail {
                            words.push((qh_ep2_out + 0x34, 0));
                        }
                    } else {
                        // a partly filled dTD stays active with its remaining count
                        words.push((head + 4, ((remaining as u32) << 16) | (token & 0xffff)));
                    }
                    Plan {
                        pokes,
                        words,
                        steps,
                        rest,
                        skip: false,
                    }
                }
                UsbItem::BulkTxDone(dtd) => {
                    let head = rd(board, qh_ep2_in + 0x30)?;
                    let token = rd(board, dtd + 4)?;
                    if head != *dtd || token & 0x80 == 0 {
                        // the dTD is gone (the endpoint was reset): nothing to complete
                        Plan {
                            pokes: vec![],
                            words: vec![],
                            steps: vec![],
                            rest: None,
                            skip: true,
                        }
                    } else {
                        let buf = rd(board, dtd + 0x30)?;
                        let total = rd(board, dtd + 0x20)?;
                        let next = rd(board, *dtd)?;
                        let free = rd(board, dtd + 0x38)?;
                        let done = rd(board, dtd + 0x24)?;
                        let mut steps = vec![];
                        if free != 0 {
                            steps.push((free, vec![*dtd]));
                        }
                        if done != 0 {
                            steps.push((done, vec![total, buf]));
                        }
                        let (new_head, clear_tail) = if next & 1 != 0 {
                            (0, true)
                        } else {
                            (next, false)
                        };
                        let mut words = vec![
                            (dtd + 4, token & 0x8000),
                            (*dtd, 0),
                            (qh_ep2_in + 0x30, new_head),
                        ];
                        if clear_tail {
                            words.push((qh_ep2_in + 0x34, 0));
                        }
                        Plan {
                            pokes: vec![],
                            words,
                            steps,
                            rest: None,
                            skip: false,
                        }
                    }
                }
            }
        };
        if plan.skip {
            self.midi.usb.queue.pop_front();
            return Ok(false);
        }
        if plan.steps.is_empty() {
            // packets that fill a dTD part-way: the controller stores them and raises no interrupt
            for (addr, data) in &plan.pokes {
                self.poke_bytes(*addr, data)?;
            }
            for (addr, word) in &plan.words {
                self.bus
                    .board
                    .write32(*addr, *word)
                    .map_err(|_| "usb bulk: write")?;
            }
            self.midi.usb.queue.pop_front();
            if let Some(rest) = plan.rest {
                self.midi.usb.queue.push_front(rest);
            }
            self.midi.usb.next_ic = self.cpu.icount + self.midi.usb.period;
            return Ok(false);
        }
        let stack = if self.cpu.sr & 0x2000 == 0 && self.cpu.ctrl.cacr & 0x20 != 0 {
            self.cpu.other_a7
        } else {
            self.cpu.a[7]
        };
        if !self
            .bus
            .board
            .can_write_ram_range((stack & !3).wrapping_sub(512), 512)
        {
            return Ok(false);
        }
        let saved = [self.cpu.d[0], self.cpu.d[1], self.cpu.a[0], self.cpu.a[1]];
        match self.cpu.take_interrupt(
            &mut self.bus.board,
            crate::midi::RX_VECTOR,
            Some(LEVEL),
            InterruptPolicy::Oracle,
        ) {
            Ok(true) => {}
            Ok(false) => return Ok(false),
            Err(error) => return Err(format!("USB bulk delivery poisoned({error:?})")),
        }
        for (addr, data) in &plan.pokes {
            self.poke_bytes(*addr, data)?;
        }
        for (addr, word) in &plan.words {
            self.bus
                .board
                .write32(*addr, *word)
                .map_err(|_| "usb bulk: write")?;
        }
        let mut steps = plan.steps.into_iter();
        let (pc, args) = steps.next().expect("steps checked");
        let frame_sp = self.cpu.a[7];
        let mut sp = frame_sp & !3;
        for word in args.iter().rev().copied().chain([self.midi.usb.ret_pc]) {
            sp -= 4;
            self.bus
                .board
                .write32(sp, word)
                .map_err(|_| "usb bulk: stack write")?;
        }
        self.cpu.a[7] = sp;
        self.cpu.pc = pc;
        self.midi.usb.queue.pop_front();
        // the second half of a completion, and what is left of a message, go next; the second half at once
        let follow = steps.next();
        if let Some(rest) = plan.rest {
            self.midi.usb.queue.push_front(rest);
        }
        if let Some((pc, args)) = follow {
            self.midi.usb.queue.push_front(UsbItem::Call(pc, args));
        }
        self.midi.usb.calls += 1;
        self.midi.usb.next_ic = self.cpu.icount + self.midi.usb.period;
        if follow_is_due(&self.midi.usb.queue) {
            self.midi.usb.next_ic = self.cpu.icount;
        }
        self.midi.usb.active = Some(crate::midi::UsbCall {
            sp_after_rts: sp + 4,
            frame_sp,
            saved,
        });
        Ok(true)
    }

    /// The fault the controller finds when it moves the EP2 IN dTD at `dtd`: the prime rules, then each packet (512 bytes each, and the
    /// zero-length packet of the zero-length termination; a 0-byte transfer is one zero-length packet).
    fn ep2_in_fault(&mut self, dtd: u32) -> Option<String> {
        let token = self.bus.board.read32(dtd.wrapping_add(4)).unwrap_or(0);
        let len = ((token >> 16) & 0x7fff) as usize;
        let mut pages = [0u32; 5];
        for (k, page) in pages.iter_mut().enumerate() {
            *page = self.bus.board.read32(dtd + 8 + 4 * k as u32).unwrap_or(0);
        }
        let caps = self
            .bus
            .board
            .read32(self.midi.usb.qh_base + crate::midi::QH_EP2_IN)
            .unwrap_or(0);
        let max_packet = (((caps >> 16) & 0x7ff) as usize).max(1);
        let zlp = caps & 0x2000_0000 == 0 && len > 0 && len % max_packet == 0;
        let mut fault = dtd_prime_fault(dtd, token, &pages, false);
        if fault.is_none() {
            fault = in_packet_fault(max_packet, len);
        }
        let mut pos = 0;
        while fault.is_none() && pos < len {
            fault = dtd_packet_fault(&pages, pos, (len - pos).min(max_packet));
            pos += max_packet;
        }
        if fault.is_none() && (zlp || len == 0) {
            fault = dtd_packet_fault(&pages, len, 0);
        }
        fault
    }

    /// The controller's system error: the first one is kept and logged, the queue is cleared (a callback in flight finishes), and no USB
    /// traffic follows, as on hardware, where only a module reset recovers.
    fn usb_system_error(&mut self, msg: String) {
        if self.midi.usb.sys_error.is_none() {
            eprintln!("usb: system error: {msg}");
            self.midi.usb.sys_error = Some(msg);
        }
        self.midi.usb.queue.clear();
    }

    /// The guest queues a dTD on the bulk endpoint (the vendor interface's reply is captured now, its completion follows as an interrupt), and
    /// the callback's return: unwind. Both run where the PC is first seen, with the other marks.
    fn observe_usb(&mut self, pc: u32) {
        if pc != 0 && pc == self.midi.usb.bulk_queue_fn {
            // the guest queues a dTD (index, dTD): on EP2 IN (index 6) it is the vendor bulk interface's reply; capture the bytes now (the controller
            // would read them later) and complete it as an interrupt later
            let sp = self.cpu.a[7];
            let index = self.bus.board.read32(sp.wrapping_add(4)).unwrap_or(0);
            let dtd = self.bus.board.read32(sp.wrapping_add(8)).unwrap_or(0);
            if index == 6
                && dtd != 0
                && self.midi.usb.sys_error.is_none()
                && let Some(fault) = self.ep2_in_fault(dtd)
            {
                // the controller faults on the dTD: the transfer never completes and the bytes are not captured
                self.usb_system_error(format!("EP2 IN: {fault}"));
            }
            if index == 6 && dtd != 0 && self.midi.usb.sys_error.is_none() {
                let token = self.bus.board.read32(dtd.wrapping_add(4)).unwrap_or(0);
                let len = ((token >> 16) & 0x7fff) as usize;
                let mut pages = [0u32; 5];
                for (k, page) in pages.iter_mut().enumerate() {
                    *page = self.bus.board.read32(dtd + 8 + 4 * k as u32).unwrap_or(0);
                }
                // the controller reads the transfer through the dTD's page array
                let mut bytes = Vec::with_capacity(len);
                let mut at = 0;
                while at < len {
                    let addr = dtd_addr(&pages, at);
                    let n = (4096 - (addr & 0xfff) as usize).min(len - at);
                    match self.peek_bytes(addr, n) {
                        Ok(b) => bytes.extend_from_slice(&b),
                        Err(_) => break,
                    }
                    at += n;
                }
                self.midi.usb.bulk_out_bytes += bytes.len() as u64;
                self.midi.usb.bulk_out.extend_from_slice(&bytes);
                // zero-length termination (QH caps bit 29 clear): a transfer of a multiple of 512 bytes is followed by a zero-length packet
                let caps = self
                    .bus
                    .board
                    .read32(self.midi.usb.qh_base + crate::midi::QH_EP2_IN)
                    .unwrap_or(0);
                if caps & 0x2000_0000 == 0 && len > 0 && len % 512 == 0 {
                    self.midi.usb.bulk_out_zlps += 1;
                }
                if !self.midi.busy() {
                    self.midi.usb.next_ic = self.cpu.icount + self.midi.usb.period; // the transfer takes as long as one of the host's
                }
                // EP2 IN completes independently of the host's OUT message that waits for a dTD (the module may need this very completion to
                // free a buffer): ahead of the host's messages, behind the second half of a completion in progress and the completions queued before it
                let at = self
                    .midi
                    .usb
                    .queue
                    .iter()
                    .take_while(|i| {
                        matches!(
                            i,
                            crate::midi::UsbItem::Call(..) | crate::midi::UsbItem::BulkTxDone(_)
                        )
                    })
                    .count();
                self.midi
                    .usb
                    .queue
                    .insert(at, crate::midi::UsbItem::BulkTxDone(dtd));
            }
        }
        if pc == self.midi.usb.ret_pc
            && let Some(call) = &self.midi.usb.active
            && self.cpu.a[7] == call.sp_after_rts
        {
            self.cpu.a[7] = call.frame_sp;
            [self.cpu.d[0], self.cpu.d[1], self.cpu.a[0], self.cpu.a[1]] = call.saved;
            self.midi.usb.active = None;
        }
    }

    /// The guest is about to execute the instruction at `pc`: at the transmit function record its (length, buffer) arguments (and log the
    /// trace's addresses). This runs after the step's interrupt deliveries, so an arrival that an interrupt takes over does not count:
    /// seen at the top of the step, a send whose first instruction the peer's frame interrupt preempted was recorded twice, once on arrival
    /// and once when the task resumed (finding 139).
    fn observe_usb_tx(&mut self, pc: u32) {
        if self.midi.usb.trace && self.midi.usb.trace_pcs.contains(&pc) {
            let sp = self.cpu.a[7];
            let mut top = |k: u32| self.bus.board.read32(sp.wrapping_add(4 * k)).unwrap_or(0);
            eprintln!(
                "usbtrace pc={pc:#x} ic={} sp={sp:#x} top={:x},{:x},{:x} d0={:#x} a0={:#x}",
                self.cpu.icount,
                top(0),
                top(1),
                top(2),
                self.cpu.d[0],
                self.cpu.a[0]
            );
        }
        if pc != 0 && pc == self.midi.usb.ctrl_send {
            // the guest answers a control request: (len, ptr) at (4,SP) and (8,SP); the function returns at once above 0x1000
            let sp = self.cpu.a[7];
            let len = self.bus.board.read32(sp.wrapping_add(4)).unwrap_or(0);
            let ptr = self.bus.board.read32(sp.wrapping_add(8)).unwrap_or(0);
            let bytes = self
                .peek_bytes(ptr, len.min(0x1000) as usize)
                .unwrap_or_default();
            self.midi.usb.ctrl_sent.push((len, bytes));
        }
        if pc == self.midi.usb.tx_fn {
            let sp = self.cpu.a[7];
            let len = self.bus.board.read32(sp.wrapping_add(4)).unwrap_or(0);
            let buf = self.bus.board.read32(sp.wrapping_add(8)).unwrap_or(0);
            if (1..=0x10000).contains(&len)
                && let Ok(bytes) = self.peek_bytes(buf, len as usize)
            {
                if self.midi.usb.trace {
                    let ret = self.bus.board.read32(sp).unwrap_or(0);
                    eprintln!(
                        "usbtrace tx ic={} len={len} hash={:016x} ret={ret:#x} sp={sp:#x}",
                        self.cpu.icount,
                        crate::midi::trace_hash(&bytes)
                    );
                }
                self.midi.usb.out.extend_from_slice(&bytes);
            }
        }
    }

    /// The bytes the guest sent on the MIDI DIN output since the last call.
    pub fn take_midi_out(&mut self) -> Vec<u8> {
        let bytes = self.bus.board.take_midi_tx();
        self.midi.tx_bytes += bytes.len() as u64;
        bytes
    }

    pub fn midi_status(&self) -> crate::midi::MidiStatus {
        crate::midi::MidiStatus {
            queued: self.midi.queue.len(),
            rx_bytes: self.midi.rx_bytes,
            rx_irqs: self.midi.rx_irqs,
            tx_bytes: self.midi.tx_bytes,
            tx_dma: self.midi.tx_dma,
            tx_irqs: self.midi.tx_irqs,
            usb_queued: self
                .midi
                .usb
                .queue
                .iter()
                .map(crate::midi::UsbItem::len)
                .sum(),
            usb_in_bytes: self.midi.usb.in_bytes,
            usb_calls: self.midi.usb.calls,
            usb_out_bytes: self.midi.usb.out.len(),
            bulk_in_bytes: self.midi.usb.bulk_in_bytes,
            bulk_out_bytes: self.midi.usb.bulk_out_bytes,
            bulk_out_pending: self.midi.usb.bulk_out.len(),
            bulk_naks: self.midi.usb.bulk_naks,
            bulk_out_zlps: self.midi.usb.bulk_out_zlps,
            usb_sys_error: self.midi.usb.sys_error.clone(),
        }
    }

    /// The completion interrupt of an eDMA channel-37 transfer (MIDI DIN output), once its wire time has passed and the
    /// guest's mask, priority level and stack allow it. The handler starts the next transfer, if any, at its SERQ write.
    fn service_midi_tx(&mut self) -> Result<bool, String> {
        use machine::{MIDI_TX_SOURCE, MIDI_TX_VECTOR};
        match self.midi.tx_due {
            Some(due) if self.cpu.icount >= due => {}
            _ => return Ok(false),
        }
        let level = self
            .bus
            .board
            .read8(INTC1_BASE + 0x40 + MIDI_TX_SOURCE)
            .map_err(|_| "midi TX ICR")?
            & 7;
        let imrl = self
            .bus
            .board
            .read32(INTC1_BASE + 0x0c)
            .map_err(|_| "midi TX IMRL")?;
        if level == 0
            || (imrl >> MIDI_TX_SOURCE) & 1 != 0
            || ((self.cpu.sr >> 8) & 7) >= u16::from(level)
        {
            return Ok(false);
        }
        let handler = self
            .bus
            .board
            .read32(
                self.cpu
                    .ctrl
                    .vbr
                    .wrapping_add(4 * u32::from(MIDI_TX_VECTOR)),
            )
            .map_err(|_| "midi TX vector")?;
        if !(MAIN_LOAD..MAIN_LOAD + self.main.len() as u32).contains(&handler) {
            return Ok(false);
        }
        let stack = if self.cpu.sr & 0x2000 == 0 && self.cpu.ctrl.cacr & 0x20 != 0 {
            self.cpu.other_a7
        } else {
            self.cpu.a[7]
        };
        let frame = (stack & !3).wrapping_sub(8);
        if !self.bus.board.can_write_ram_range(frame, 8) {
            return Ok(false);
        }
        match self.cpu.take_interrupt(
            &mut self.bus.board,
            MIDI_TX_VECTOR,
            Some(level),
            InterruptPolicy::Oracle,
        ) {
            Ok(true) => {
                self.midi.tx_irqs += 1;
                self.midi.tx_due = None;
                Ok(true)
            }
            Ok(false) => Err("MIDI TX handler rejected".into()),
            Err(error) => Err(format!("MIDI TX delivery poisoned({error:?})")),
        }
    }

    /// One MIDI byte at a time: store it where the receive DMA channel would (ring, DADDR), then offer the
    /// channel's interrupt when the guest's mask, priority level and stack allow it.
    fn service_midi(&mut self) -> Result<bool, String> {
        use crate::midi::{RX_SOURCE, RX_VECTOR as MIDI_VECTOR, TCD36_BASE, TCD36_DADDR};
        if !self.midi.pending {
            if self.cpu.icount < self.midi.next_ic || self.midi.queue.is_empty() {
                return Ok(false);
            }
            let board = &mut self.bus.board;
            let (Ok(saddr), Ok(attr), Ok(nbytes), Ok(daddr)) = (
                board.read32(TCD36_BASE),
                board.read16(TCD36_BASE + 4),
                board.read32(TCD36_BASE + 8),
                board.read32(TCD36_DADDR),
            ) else {
                return Ok(false);
            };
            // Set up by the driver: UART9 data register, one byte per minor loop, 8-bit, destination modulo 2^15.
            if saddr != machine::MIDI_UDR || attr != 0x0078 || nbytes != 1 {
                return Ok(false);
            }
            let base = daddr & !0x7fff;
            if !board.can_write_ram_range(base, 0x8000) {
                return Ok(false);
            }
            let byte = self.midi.queue.pop_front().expect("queue checked");
            board
                .write_guest(daddr, 1, u32::from(byte))
                .map_err(|_| "midi ring write")?;
            board
                .write32(TCD36_DADDR, base + ((daddr - base + 1) & 0x7fff))
                .map_err(|_| "midi DADDR write")?;
            self.midi.pending = true;
            self.midi.rx_bytes += 1;
            self.midi.next_ic = self.cpu.icount + self.midi.period;
        }
        let level = self
            .bus
            .board
            .read8(INTC1_BASE + 0x40 + RX_SOURCE)
            .map_err(|_| "midi ICR")?
            & 7;
        let imrl = self
            .bus
            .board
            .read32(INTC1_BASE + 0x0c)
            .map_err(|_| "midi IMRL")?;
        if level == 0
            || (imrl >> RX_SOURCE) & 1 != 0
            || ((self.cpu.sr >> 8) & 7) >= u16::from(level)
        {
            return Ok(false);
        }
        let handler = self
            .bus
            .board
            .read32(self.cpu.ctrl.vbr.wrapping_add(4 * u32::from(MIDI_VECTOR)))
            .map_err(|_| "midi vector")?;
        if !(MAIN_LOAD..MAIN_LOAD + self.main.len() as u32).contains(&handler) {
            return Ok(false);
        }
        let stack = if self.cpu.sr & 0x2000 == 0 && self.cpu.ctrl.cacr & 0x20 != 0 {
            self.cpu.other_a7
        } else {
            self.cpu.a[7]
        };
        let frame = (stack & !3).wrapping_sub(8);
        if !self.bus.board.can_write_ram_range(frame, 8) {
            return Ok(false);
        }
        match self.cpu.take_interrupt(
            &mut self.bus.board,
            MIDI_VECTOR,
            Some(level),
            InterruptPolicy::Oracle,
        ) {
            Ok(true) => {
                self.midi.rx_irqs += 1;
                self.midi.pending = false;
                Ok(true)
            }
            Ok(false) => Err("MIDI RX handler rejected".into()),
            Err(error) => Err(format!("MIDI RX delivery poisoned({error:?})")),
        }
    }

    fn service_input(&mut self) -> Result<bool, String> {
        if !self.rx_pending {
            if self.input_packets.is_empty() || self.input_attempted_in_chunk {
                return Ok(false);
            }
            self.input_attempted_in_chunk = true;
            let Some((base, consumed, mut daddr)) = self.input_state() else {
                return Ok(false);
            };
            self.input_ready = true;
            self.mark(Mark::InputReady, "before_input_delivery");
            let used = ((daddr - base).wrapping_sub(consumed)) & 1023;
            let free = 1023 - used;
            let packets = (free as usize / 2).min(self.input_packets.len() / 2);
            for _ in 0..packets {
                for _ in 0..2 {
                    let byte = self.input_packets.pop_front().expect("whole packet");
                    self.bus
                        .board
                        .write_guest(daddr, 1, u32::from(byte))
                        .map_err(|_| "panel input ring write")?;
                    daddr = base + ((daddr - base + 1) & 1023);
                }
            }
            if packets != 0 {
                self.bus
                    .board
                    .write32(TCD34_DADDR, daddr)
                    .map_err(|_| "panel input DADDR write")?;
                self.rx_pending = true;
            }
        }
        if !self.rx_pending {
            return Ok(false);
        }
        let level = self
            .bus
            .board
            .read8(INTC1_BASE + 0x40 + 26)
            .map_err(|_| "panel input ICR")?
            & 7;
        let imrl = self
            .bus
            .board
            .read32(INTC1_BASE + 0x0c)
            .map_err(|_| "panel input IMRL")?;
        if level == 0 || (imrl >> 26) & 1 != 0 || ((self.cpu.sr >> 8) & 7) >= u16::from(level) {
            return Ok(false);
        }
        let stack = if self.cpu.sr & 0x2000 == 0 && self.cpu.ctrl.cacr & 0x20 != 0 {
            self.cpu.other_a7
        } else {
            self.cpu.a[7]
        };
        let frame = (stack & !3).wrapping_sub(8);
        if !self.bus.board.can_write_ram_range(frame, 8) {
            return Ok(false);
        }
        match self.cpu.take_interrupt(
            &mut self.bus.board,
            RX_VECTOR,
            Some(level),
            InterruptPolicy::Oracle,
        ) {
            Ok(true) => {
                self.input_irqs += 1;
                #[cfg(feature = "diagnostic-events")]
                self.event(EventKind::InputIrq, u64::from(RX_VECTOR));
                self.rx_pending = false;
                Ok(true)
            }
            Ok(false) => Err("panel RX handler rejected".into()),
            Err(error) => Err(format!("panel RX delivery poisoned({error:?})")),
        }
    }
}

/// Offer SSI's guest-created eDMA interrupt requests at a real instruction
/// boundary. Eligibility comes from the guest's INTC mask/ICR and CPU IPL;
/// a declined request stays latched for the next boundary.
fn service_ssi<const TRACE: bool>(
    bus: &mut LoggingBus<TRACE>,
    cpu: &mut Cpu,
    done: u64,
) -> Result<Option<(u16, u8)>, String> {
    for (addr, len) in bus.board.service_ssi(done) {
        cpu.invalidate_external_write(addr, len);
    }
    let mut selected = None;
    for (vector, owed) in [(170u8, 0usize), (191u8, 1usize)] {
        let pending = bus.board.dma.ssi.as_ref().is_some_and(|dma| {
            if owed == 0 {
                dma.vector170_owed()
            } else {
                dma.vector191_owed()
            }
        });
        if !pending {
            continue;
        }
        let source = u32::from(vector) - 128;
        let level = bus
            .board
            .read8(0xfc04_c000 + 0x40 + source)
            .map_err(|_| "SSI ICR unavailable")?
            & 7;
        let imrh = bus
            .board
            .read32(0xfc04_c000 + 0x08)
            .map_err(|_| "SSI IMRH unavailable")?;
        if level == 0 || (imrh >> (source - 32)) & 1 != 0 || ((cpu.sr >> 8) & 7) >= u16::from(level)
        {
            continue;
        }
        let handler = bus
            .board
            .read32(cpu.ctrl.vbr.wrapping_add(4 * u32::from(vector)))
            .map_err(|_| "SSI vector unavailable")?;
        if handler == 0 || handler >= 0x4800_0000 {
            continue;
        }
        let stack = if cpu.sr & 0x2000 == 0 && cpu.ctrl.cacr & 0x20 != 0 {
            cpu.other_a7
        } else {
            cpu.a[7]
        };
        let frame = (stack & !3).wrapping_sub(8);
        if !bus.board.can_write_ram_range(frame, 8) {
            continue;
        }
        if selected
            .is_none_or(|(best_level, best_vector, _)| (level, vector) > (best_level, best_vector))
        {
            selected = Some((level, vector, owed));
        }
    }
    if let Some((level, vector, owed)) = selected {
        match cpu.take_interrupt(&mut bus.board, vector, Some(level), InterruptPolicy::Oracle) {
            Ok(true) => {
                if let Some(dma) = bus.board.dma.ssi.as_mut() {
                    if owed == 0 {
                        dma.mark_vector170_delivered();
                    } else {
                        dma.mark_vector191_delivered();
                    }
                }
                return Ok(Some((u16::from(vector), level)));
            }
            Ok(false) => {}
            Err(stop) => return Err(format!("SSI interrupt delivery poisoned({stop:?})")),
        }
    }
    Ok(None)
}

/// The firmware releases the emulator boots, for messages: "Digitakt II 1.16 or 1.17, Digitone II 1.11 or 1.12".
fn supported_firmware(registry: &device_profile::Registry) -> String {
    registry
        .devices()
        .iter()
        .filter_map(|device| {
            let versions: Vec<&str> = device
                .firmwares
                .iter()
                .filter(|firmware| firmware.boot.is_some())
                .map(|firmware| firmware.version.as_str())
                .collect();
            (!versions.is_empty()).then(|| format!("{} {}", device.name, versions.join(" or ")))
        })
        .collect::<Vec<_>>()
        .join(", ")
}

fn verified_task_create(main: &[u8]) -> Result<u32, String> {
    resolve_task_create(main)
}

fn resolve_intro_callback_return(main: &[u8]) -> Result<u32, String> {
    // PEA bitmap; increment A0; push count; save next index; push index;
    // JSR (A1); LEA 12(SP),SP. Observe before argument cleanup/presentation.
    let sig = hex("4879431535e052882f0123c843153a042f004e914fef000c");
    unique(main, &sig, &data_mask(&sig, None)).map(|start| start + 20)
}

fn resolve_intro_marks(main: &[u8]) -> Result<(u32, u32), String> {
    let done_sig = hex(
        "424048794313120845f94000141a33c0fc08c000701013c0fc05001c4eb94000155c588f4879431312004e92588f60f4",
    );
    let intro_done = unique(main, &done_sig, &data_mask(&done_sig, None))?;
    let off = (intro_done - MAIN_LOAD) as usize;
    let frame_sem = u32::from_be_bytes(
        main[off + 4..off + 8]
            .try_into()
            .map_err(|_| "intro_done frame semaphore operand")?,
    )
    .wrapping_sub(8);
    let isr_sig = hex(
        "4feffff048d7030341f9fc08c00072043010487943131200808130804eb94000148c4cef030300044fef0014",
    );
    let mut mask = data_mask(&isr_sig, None);
    mask[20..24].fill(true);
    let hits: Vec<_> = main
        .windows(isr_sig.len())
        .enumerate()
        .filter(|(_, bytes)| {
            bytes
                .iter()
                .enumerate()
                .all(|(i, byte)| mask[i] || *byte == isr_sig[i])
        })
        .filter(|(i, _)| {
            u32::from_be_bytes(main[*i + 20..*i + 24].try_into().unwrap()) == frame_sem
        })
        .map(|(i, _)| MAIN_LOAD + i as u32)
        .collect();
    if hits.len() == 1 {
        Ok((intro_done, hits[0]))
    } else {
        Err(format!("intro PIT3 ISR matched {} locations", hits.len()))
    }
}

fn resolve_uart(main: &[u8]) -> Result<(u32, u32, u32, u32, u32, u32), String> {
    let wait_sig = hex("24394094cd90d48022794094cd8828394094cd9493c43239fc0454743639fc04");
    let uart_wait = unique(main, &wait_sig, &data_mask(&wait_sig, None))?;
    let init = resolve_uart_init(main)?;
    let at = (init - MAIN_LOAD) as usize;
    if main.get(at + 0x16..at + 0x18) != Some(&[0x42, 0xb9])
        || main
            .get(at + 0x19a..)
            .is_none_or(|bytes| !bytes.starts_with(&[0x20, 0x3c]))
        || main
            .get(at + 0x1b4..)
            .is_none_or(|bytes| !bytes.starts_with(&hex("23c04000026c")))
    {
        return Err("uart8 initializer verification failed".into());
    }
    let handler = u32::from_be_bytes(
        main[at + 0x19c..at + 0x1a0]
            .try_into()
            .map_err(|_| "uart handler operand")?,
    );
    let handler_prefix = hex("46fc27002f012f00702313c0fc04401c");
    if handler < MAIN_LOAD
        || main
            .get((handler - MAIN_LOAD) as usize..)
            .is_none_or(|bytes| !bytes.starts_with(&handler_prefix))
    {
        return Err("UART handler prefix verification failed".into());
    }
    let globals = u32::from_be_bytes(
        main[at + 0x18..at + 0x1c]
            .try_into()
            .map_err(|_| "uart globals operand")?,
    );
    if !(0x4000_0000..0x4800_0000).contains(&globals) {
        return Err("UART globals outside RAM".into());
    }
    let rx_prefix = hex("46fc27004feffff048d70303702213c0fc04401c701a13c0fc04c01c46fc2300");
    let rx_isr = unique(main, &rx_prefix, &vec![false; rx_prefix.len()])?;
    let mut vector_store = vec![0x24, 0x3c];
    vector_store.extend_from_slice(&rx_isr.to_be_bytes());
    vector_store.extend_from_slice(&hex("720323c240000268"));
    if main.get(at + 0x136..at + 0x136 + vector_store.len()) != Some(vector_store.as_slice()) {
        return Err("UART RX vector store verification failed".into());
    }
    Ok((
        uart_wait,
        handler,
        globals + 0x10,
        globals + 0x30,
        globals + 0x40,
        rx_isr,
    ))
}

fn resolve_context_switch(main: &[u8]) -> Result<(u32, u32), String> {
    let at = (0x4000_0410 - MAIN_LOAD) as usize;
    if main
        .get(at..)
        .is_none_or(|bytes| !bytes.starts_with(&hex("46fc27002f48fffc2079")))
    {
        return Err("ctx_switch prefix verification failed".into());
    }
    Ok((
        u32::from_be_bytes(
            main[at + 10..at + 14]
                .try_into()
                .map_err(|_| "current TCB operand")?,
        ),
        u32::from_be_bytes(
            main[at + 22..at + 26]
                .try_into()
                .map_err(|_| "ready cursor operand")?,
        ),
    ))
}

/// The model's NOR: the OS container at 0x80000, and with `calibration` the synthetic calibration record at 0x300000
/// (`[emulator] calibration_record`; synthetic emulator data, see `nor_records`). The rest reads as zero.
fn flash_image(
    main: &[u8],
    flash_read: u32,
    container: &[u8],
    calibration: bool,
) -> Result<Vec<u8>, String> {
    let at = (flash_read - MAIN_LOAD) as usize;
    if main.get(at..at + FLASH_READ_SIG.len()) != Some(FLASH_READ_SIG) {
        return Err("flash_read signature changed after resolution".into());
    }
    let end = FLASH_SLOT
        .checked_add(container.len())
        .filter(|end| *end <= FLASH_SIZE)
        .ok_or("ELE3 container does not fit flash")?;
    let mut flash = vec![0; FLASH_SIZE];
    flash[FLASH_SLOT..end].copy_from_slice(container);
    if calibration {
        use crate::nor_records::{CALIBRATION_OFFSET, synthetic_calibration};
        let record = synthetic_calibration();
        if end > CALIBRATION_OFFSET {
            return Err("ELE3 container overlaps the calibration record".into());
        }
        flash[CALIBRATION_OFFSET..CALIBRATION_OFFSET + record.len()].copy_from_slice(&record);
    }
    Ok(flash)
}

// Capture at the stock callback-return boundary, before presentation. These
// first four fields are opaque legacy snapshot metadata: preserve their exact
// defaults/read/write slots, including loaded values, without using them.
struct IntroFrameTracker {
    bitmap: Option<u32>,
    seen: [u64; 128],
    seen_pixels: u32,
    pending: Option<(u32, u32, u32)>, // legacy bitmap, return PC, expected A7
    latest: Option<Vec<u8>>,
}

impl Default for IntroFrameTracker {
    fn default() -> Self {
        Self {
            bitmap: None,
            seen: [0; 128],
            seen_pixels: 0,
            pending: None,
            latest: None,
        }
    }
}

impl IntroFrameTracker {
    fn observe_callback_return(&mut self, board: &mut Board, a7: u32) -> bool {
        if !board.can_write_ram_range(a7, 12) {
            return false;
        }
        let frame = (|| {
            let index = board.read32(a7).ok()?;
            let count = board.read32(a7 + 4).ok()?;
            if count == 0 || index >= count {
                return None;
            }
            let bitmap = board.read32(a7 + 8).ok()?;
            decode_intro_bitmap(board, bitmap)
        })();
        if let Some(raw) = frame {
            self.latest = Some(raw);
            return true;
        }
        false
    }
}

fn decode_intro_bitmap(board: &mut Board, bmp: u32) -> Option<Vec<u8>> {
    if !board.can_write_ram_range(bmp.wrapping_add(4), 16) {
        return None;
    }
    let width = board.read32(bmp.wrapping_add(4)).ok()?;
    let height = board.read32(bmp.wrapping_add(8)).ok()?;
    let stride = board.read32(bmp.wrapping_add(12)).ok()?;
    let base = board.read32(bmp.wrapping_add(16)).ok()?;
    if (width, height, stride) != (128, 64, 2) || !board.can_write_ram_range(base, 1024) {
        return None;
    }
    let mut raw = vec![0; PANEL_BYTES];
    for x in 0..128u32 {
        for word_index in 0..2u32 {
            let word = board.read32(base + (x * stride + word_index) * 4).ok()?;
            for bit in 0..32u32 {
                let y = word_index * 32 + bit;
                if word & (0x8000_0000 >> bit) != 0 {
                    let index = (7 - y / 8) as usize + 8 * x as usize;
                    raw[index] |= 1 << (y % 8);
                }
            }
        }
    }
    Some(raw)
}

/// MAIN instructions to run before the peer's next event: `PEER_SLICE`, cut at `deadline` (a tick after `now`; none without a peer).
fn peer_slice(now: u64, deadline: Option<u64>) -> u32 {
    deadline.map_or(PEER_SLICE, |at| at.saturating_sub(now).min(PEER_SLICE)) as u32
}

/// The earlier of two optional deadlines.
fn earliest(a: Option<u64>, b: Option<u64>) -> Option<u64> {
    match (a, b) {
        (Some(a), Some(b)) => Some(a.min(b)),
        (a, b) => a.or(b),
    }
}

fn idle_advance_limit(remaining: u32, passes: u64, now: u64, deadline: Option<u64>) -> u32 {
    let before_yield = 19_999 - passes % 20_000;
    let before_timer = deadline.map_or(u64::MAX, |due| due.saturating_sub(now).saturating_sub(1));
    u64::from(remaining).min(before_yield).min(before_timer) as u32
}

/// The DMA timer counters that run at the bus clock: the device's mask (`[emulator] free_running_dtcn`),
/// with channel 0 forced by `DIGI_DTCN0=bus` or cleared by `DIGI_DTCN0=off`.
fn dtcn_mask(device: u8, env: Option<&str>) -> Result<u8, String> {
    match env {
        None => Ok(device),
        Some("bus") => Ok(device | 1),
        Some("off") => Ok(device & !1),
        Some(other) => Err(format!("DIGI_DTCN0={other}: use bus or off")),
    }
}

/// Opt-in machine snapshot ("DT2SNP01"). It holds the mutable run state at a
/// `step_chunk` boundary: CPU, board (RAM, DMA/DSPI/SSI link, eSDHC and card,
/// timers), input queue, frame trackers and the counters that gate
/// readiness. Construction-time facts (firmware signatures, panel profile,
/// peer, card backing) come from building the same `Emulator` again, so a
/// snapshot only restores into a fresh emulator for the same firmware with
/// the same optional lanes enabled (SSI diagnostic), before any execution.
/// Telemetry marks, bus trace vectors and the DSPI capture recorder are not
/// state and start empty after a restore.
///
/// A snapshot taken at the base rate ([`periph::clock::BASE_IPS`]) has the magic `DT2SNP01`. One taken at another rate (a device that
/// sets its own `[emulator] instructions_per_second`, or `DIGI_CF_IPS`) has `SNAPSHOT_MAGIC_RATE` and the rate (u64) after it; its
/// deadlines are counted at that rate, and a restore at a different rate is refused. A base-rate snapshot restores at any rate
/// (the deadlines are rescaled while it loads).
const SNAPSHOT_MAGIC: &[u8; 8] = b"DT2SNP01";
const SNAPSHOT_MAGIC_RATE: &[u8; 8] = b"DT2SNP02";

fn snap_frame(w: &mut periph::snap::Writer, f: &Frame) {
    w.u32(f.owner_tcb);
    w.u32(f.ptr);
    w.u64(f.icount);
    w.bytes(f.hash.as_bytes());
    w.u64(f.lit_bytes as u64);
    w.bytes(&f.raw);
}

fn load_frame(r: &mut periph::snap::Reader) -> Result<Frame, String> {
    Ok(Frame {
        owner_tcb: r.u32()?,
        ptr: r.u32()?,
        icount: r.u64()?,
        hash: String::from_utf8(r.bytes()?.to_vec()).map_err(|_| "snapshot frame hash")?,
        lit_bytes: r.u64()? as usize,
        raw: r.bytes()?.to_vec(),
    })
}

fn snap_opt3(w: &mut periph::snap::Writer, v: Option<(u32, u32, u32)>) {
    w.bool(v.is_some());
    let (a, b, c) = v.unwrap_or((0, 0, 0));
    w.u32(a);
    w.u32(b);
    w.u32(c);
}

fn load_opt3(r: &mut periph::snap::Reader) -> Result<Option<(u32, u32, u32)>, String> {
    let some = r.bool()?;
    let v = (r.u32()?, r.u32()?, r.u32()?);
    Ok(some.then_some(v))
}

fn snap_opt_bytes(w: &mut periph::snap::Writer, v: &Option<Vec<u8>>) {
    w.bool(v.is_some());
    w.bytes(v.as_deref().unwrap_or(&[]));
}

fn load_opt_bytes(r: &mut periph::snap::Reader) -> Result<Option<Vec<u8>>, String> {
    let some = r.bool()?;
    let v = r.bytes()?.to_vec();
    Ok(some.then_some(v))
}

impl Emulator {
    /// DT2SNP01 carries register backing, not storage/timer policy identity.
    /// Until a Device snapshot contract exists, both directions are restricted
    /// to the Oracle construction that produced the legacy format.
    fn validate_legacy_snapshot_policy(&self) -> Result<(), String> {
        if self.bus.board.completion_policy() != CompletionPolicy::Oracle {
            return Err("DT2SNP01 snapshots require Oracle completion policy; Device snapshots are unsupported".into());
        }
        let time = self
            .bus
            .board
            .time()
            .ok_or("DT2SNP01 snapshots require attached Oracle Time")?;
        if time.policy() != TimerPolicy::Oracle {
            return Err(
                "DT2SNP01 snapshots require Oracle timer policy; Device snapshots are unsupported"
                    .into(),
            );
        }
        Ok(())
    }

    /// Serialize the machine state (see `SNAPSHOT_MAGIC`). Call between
    /// `step_chunk` calls. Fails if the machine is faulted or holds state
    /// the format does not carry (FPU, unimplemented-form marker).
    pub fn save_state(&mut self) -> Result<Vec<u8>, String> {
        use periph::snap::Writer;
        self.validate_legacy_snapshot_policy()?;
        if self.error.is_some() {
            return Err("cannot snapshot a faulted emulator".into());
        }
        if self.peer_started {
            // the peer CPU's memory, registers and frame state are not in the snapshot: a restore would have no running peer
            return Err("save_state: a peer CPU is running and its state is not saved".into());
        }
        if self.irq1_pending {
            return Err("a DSPI1 peer interrupt is pending".into());
        }
        if self.midi.tx_due.is_some() {
            return Err("a MIDI DIN output transfer is on the wire".into());
        }
        self.cpu.resolve_nzv();
        if self.cpu.fpu.is_some() || self.cpu.last_unimplemented.is_some() {
            return Err("CPU holds state the snapshot does not carry".into());
        }
        let mut w = Writer::new();
        let ips = self.ips;
        if ips == periph::clock::BASE_IPS {
            w.raw(SNAPSHOT_MAGIC);
        } else {
            w.raw(SNAPSHOT_MAGIC_RATE);
            w.u64(ips);
        }
        w.bytes(digest(&self.main).as_bytes());
        w.bytes(self.device.as_bytes());
        w.bytes(self.version.as_bytes());
        w.tag("CPU_");
        let c = &self.cpu;
        for v in c.d.iter().chain(&c.a) {
            w.u32(*v);
        }
        w.u32(c.other_a7);
        w.u32(c.pc);
        w.u16(c.sr);
        w.u32(c.ctrl.vbr);
        w.u32(c.ctrl.cacr);
        w.u32(c.ctrl.asid);
        for v in &c.ctrl.acr {
            w.u32(*v);
        }
        w.u32(c.ctrl.mmubar);
        w.u32(c.ctrl.rgpiobar);
        w.u32(c.ctrl.rambar);
        w.u32(c.emac.macsr);
        for v in &c.emac.acc {
            w.u32(*v);
        }
        w.u32(c.emac.accext01);
        w.u32(c.emac.accext23);
        w.u32(c.emac.mask);
        w.u8(match c.state {
            coldfire::RunState::Running => 0,
            coldfire::RunState::Stopped => 1,
            coldfire::RunState::Halted => 2,
        });
        w.u64(c.icount);
        w.u8(c.last_exception.unwrap_or(0));
        w.bool(c.last_exception.is_some());
        self.bus.board.snap_save(&mut w)?;
        if self.panel_leds.is_stateful() {
            w.tag("LEDS");
            self.panel_leds.snap_save(&mut w);
        }
        w.tag("BUS_");
        w.u32(self.bus.current_pc);
        w.u64(self.bus.current_icount);
        w.u64(self.bus.access_dropped);
        w.u64(self.bus.cmdarg_writes);
        w.u64(self.bus.xfertyp_writes);
        w.u64(self.bus.gpio_reads);
        w.u64(self.bus.gpio_writes);
        w.u32(self.bus.last_cmdarg);
        w.u64(self.bus.unknown_touches.len() as u64);
        for page in self.bus.unknown_touches.keys() {
            w.u32(*page);
        }
        w.tag("EMU_");
        for v in [
            self.idle_passes,
            self.task_create_hits,
            self.mainloop_hits,
            self.job_pump_hits,
            self.intro_done_hits,
            self.display_start_hits,
            self.fs_starts,
            self.fs_completions,
            self.delivery_dropped,
            self.completion_events,
            self.dma_ranges,
            self.dma_bytes,
            self.uart_bytes,
            self.input_irqs,
            self.interpreted_instructions,
            self.idle_fast_forwarded_instructions,
            self.ram_clear_fast_forwarded_instructions,
            self.flash_hle_calls,
            self.frame_revision,
        ] {
            w.u64(v);
        }
        w.u32(self.mainloop_tcb);
        w.opt_u64(self.fs_last_complete);
        w.u8(match self.fs_success_result {
            None => 0,
            Some(false) => 1,
            Some(true) => 2,
        });
        snap_opt3(&mut w, self.fs_clear_pending);
        w.bool(self.fs_active);
        w.bool(self.main_frame_latched);
        snap_opt_bytes(&mut w, &self.current_frame);
        w.bool(self.frame_source.is_some());
        w.bytes(self.frame_source.as_deref().unwrap_or("").as_bytes());
        w.opt_u64(self.emitted_revision);
        for v in &self.delivery_counts {
            w.u64(*v);
        }
        w.u64(self.deliveries.len() as u64);
        for (vector, level) in &self.deliveries {
            w.u16(*vector);
            w.u8(*level);
        }
        for v in &self.completion_kind_counts {
            w.u64(*v);
        }
        w.raw(&self.held_masks);
        w.bytes(&self.input_packets.iter().copied().collect::<Vec<_>>());
        w.bool(self.rx_pending);
        w.bool(self.input_ready);
        w.bool(self.input_attempted_in_chunk);
        let k = &self.softfloat.counts;
        for v in [
            k.add_hits,
            k.mul_hits,
            k.div_hits,
            k.add_defers,
            k.mul_defers,
            k.div_defers,
        ] {
            w.u64(v);
        }
        w.tag("FRMS");
        w.u64(self.frames.pending.len() as u64);
        for p in &self.frames.pending {
            w.u32(p.owner_tcb);
            w.u32(p.return_pc);
            w.u32(p.expected_a7);
            snap_frame(&mut w, &p.frame);
        }
        w.u64(self.frames.completed.len() as u64);
        for (owner, queue) in &self.frames.completed {
            w.u32(*owner);
            w.u64(queue.len() as u64);
            for f in queue {
                snap_frame(&mut w, f);
            }
        }
        w.u64(self.frames.pending_dropped);
        w.u64(self.frames.completed_dropped);
        let t = &self.intro_frames;
        w.opt_u32(t.bitmap);
        for v in &t.seen {
            w.u64(*v);
        }
        w.u32(t.seen_pixels);
        snap_opt3(&mut w, t.pending);
        snap_opt_bytes(&mut w, &t.latest);
        if self.bus.board.peer().is_some() {
            // the capture counters that go with the peer's frame counters
            w.tag("PCMC");
            w.u64(self.pcm_frames);
            w.u64(self.pcm_last_frame);
            w.u64(self.pcm_loss.skipped);
            w.u64(self.pcm_loss.failed);
        }
        w.tag("END_");
        Ok(w.buf)
    }

    /// After `load_state`: start the write watch when the restored state is past its `cacr` trigger.
    pub fn resume_watch(&mut self) {
        if let Some(w) = self.bus.guards.watch_mut() {
            w.resume();
        }
    }

    /// Restore a `save_state` blob into this freshly built emulator.
    pub fn load_state(&mut self, data: &[u8]) -> Result<(), String> {
        use periph::snap::Reader;
        self.validate_legacy_snapshot_policy()?;
        if self.cpu.icount != 0 || self.interpreted_instructions != 0 {
            return Err("load_state needs an emulator that has not executed".into());
        }
        let mut r = Reader::new(data);
        let ips = self.ips;
        // the rate the snapshot's deadlines are counted at
        let magic = r.raw(8)?;
        let saved_ips = if magic == SNAPSHOT_MAGIC {
            periph::clock::BASE_IPS
        } else if magic == SNAPSHOT_MAGIC_RATE {
            let saved = r.u64()?;
            if saved != ips {
                return Err(format!(
                    "snapshot was taken at {saved} instructions per second and this emulator runs at {ips}"
                ));
            }
            saved
        } else {
            return Err("not a DT2SNP01 snapshot".into());
        };
        if saved_ips != ips {
            self.snapshot_time_base();
        }
        self.midi.usb.reset_boot();
        let main_sha = r.bytes()?;
        let device = r.bytes()?;
        let version = r.bytes()?;
        if main_sha != digest(&self.main).as_bytes()
            || device != self.device.as_bytes()
            || version != self.version.as_bytes()
        {
            return Err("snapshot was taken from different firmware".into());
        }
        r.tag("CPU_")?;
        let c = &mut self.cpu;
        for v in c.d.iter_mut().chain(c.a.iter_mut()) {
            *v = r.u32()?;
        }
        c.other_a7 = r.u32()?;
        c.pc = r.u32()?;
        c.sr = r.u16()?;
        c.ctrl.vbr = r.u32()?;
        c.ctrl.cacr = r.u32()?;
        c.ctrl.asid = r.u32()?;
        for v in &mut c.ctrl.acr {
            *v = r.u32()?;
        }
        c.ctrl.mmubar = r.u32()?;
        c.ctrl.rgpiobar = r.u32()?;
        c.ctrl.rambar = r.u32()?;
        c.emac.macsr = r.u32()?;
        for v in &mut c.emac.acc {
            *v = r.u32()?;
        }
        c.emac.accext01 = r.u32()?;
        c.emac.accext23 = r.u32()?;
        c.emac.mask = r.u32()?;
        c.state = match r.u8()? {
            0 => coldfire::RunState::Running,
            1 => coldfire::RunState::Stopped,
            2 => coldfire::RunState::Halted,
            _ => return Err("snapshot run state".into()),
        };
        c.icount = r.u64()?;
        let exc = r.u8()?;
        c.last_exception = r.bool()?.then_some(exc);
        c.last_unimplemented = None;
        self.bus.board.snap_load(&mut r)?;
        if self.panel_leds.is_stateful() {
            r.tag("LEDS")?;
            self.panel_leds.snap_load(&mut r)?;
        }
        r.tag("BUS_")?;
        self.bus.current_pc = r.u32()?;
        self.bus.current_icount = r.u64()?;
        self.bus.board.set_clock(self.bus.current_icount);
        self.bus.access_dropped = r.u64()?;
        let cacr = self.cpu.ctrl.cacr;
        if let Some(w) = self.bus.guards.watch_mut() {
            w.set_cacr(cacr);
        }
        self.bus.cmdarg_writes = r.u64()?;
        self.bus.xfertyp_writes = r.u64()?;
        self.bus.gpio_reads = r.u64()?;
        self.bus.gpio_writes = r.u64()?;
        self.bus.last_cmdarg = r.u32()?;
        let n = r.len(1 << 16)?;
        self.bus.unknown_touches.clear();
        for _ in 0..n {
            let page = r.u32()?;
            self.bus.unknown_touches.insert(
                page,
                UnknownTouch {
                    pc: 0,
                    kind: "snapshot",
                    addr: page,
                    size: 0,
                    value: 0,
                },
            );
        }
        r.tag("EMU_")?;
        for slot in [
            &mut self.idle_passes,
            &mut self.task_create_hits,
            &mut self.mainloop_hits,
            &mut self.job_pump_hits,
            &mut self.intro_done_hits,
            &mut self.display_start_hits,
            &mut self.fs_starts,
            &mut self.fs_completions,
            &mut self.delivery_dropped,
            &mut self.completion_events,
            &mut self.dma_ranges,
            &mut self.dma_bytes,
            &mut self.uart_bytes,
            &mut self.input_irqs,
            &mut self.interpreted_instructions,
            &mut self.idle_fast_forwarded_instructions,
            &mut self.ram_clear_fast_forwarded_instructions,
            &mut self.flash_hle_calls,
            &mut self.frame_revision,
        ] {
            *slot = r.u64()?;
        }
        self.mainloop_tcb = r.u32()?;
        self.fs_last_complete = r.opt_u64()?;
        self.fs_success_result = match r.u8()? {
            0 => None,
            1 => Some(false),
            2 => Some(true),
            _ => return Err("snapshot fs result".into()),
        };
        self.fs_clear_pending = load_opt3(&mut r)?;
        self.fs_active = r.bool()?;
        self.main_frame_latched = r.bool()?;
        self.current_frame = load_opt_bytes(&mut r)?;
        let has_source = r.bool()?;
        let source = String::from_utf8(r.bytes()?.to_vec()).map_err(|_| "snapshot frame source")?;
        self.frame_source = has_source.then_some(source);
        self.emitted_revision = r.opt_u64()?;
        for v in &mut self.delivery_counts {
            *v = r.u64()?;
        }
        let n = r.len(1 << 24)?;
        self.deliveries.clear();
        for _ in 0..n {
            let vector = r.u16()?;
            let level = r.u8()?;
            self.deliveries.push((vector, level));
        }
        for v in &mut self.completion_kind_counts {
            *v = r.u64()?;
        }
        self.held_masks.copy_from_slice(r.raw(16)?);
        self.input_packets = r.bytes()?.iter().copied().collect();
        self.rx_pending = r.bool()?;
        self.input_ready = r.bool()?;
        self.input_attempted_in_chunk = r.bool()?;
        let k = &mut self.softfloat.counts;
        for slot in [
            &mut k.add_hits,
            &mut k.mul_hits,
            &mut k.div_hits,
            &mut k.add_defers,
            &mut k.mul_defers,
            &mut k.div_defers,
        ] {
            *slot = r.u64()?;
        }
        r.tag("FRMS")?;
        let n = r.len(1 << 16)?;
        self.frames.pending.clear();
        for _ in 0..n {
            let owner_tcb = r.u32()?;
            let return_pc = r.u32()?;
            let expected_a7 = r.u32()?;
            let frame = load_frame(&mut r)?;
            self.frames.pending.push_back(PendingFrame {
                owner_tcb,
                return_pc,
                expected_a7,
                frame,
            });
        }
        let owners = r.len(1 << 16)?;
        self.frames.completed.clear();
        for _ in 0..owners {
            let owner = r.u32()?;
            let n = r.len(1 << 16)?;
            let mut queue = VecDeque::new();
            for _ in 0..n {
                queue.push_back(load_frame(&mut r)?);
            }
            self.frames.completed.insert(owner, queue);
        }
        self.frames.pending_dropped = r.u64()?;
        self.frames.completed_dropped = r.u64()?;
        let t = &mut self.intro_frames;
        t.bitmap = r.opt_u32()?;
        for v in &mut t.seen {
            *v = r.u64()?;
        }
        t.seen_pixels = r.u32()?;
        t.pending = load_opt3(&mut r)?;
        t.latest = load_opt_bytes(&mut r)?;
        if r.tag_if("PCMC") {
            self.pcm_frames = r.u64()?;
            self.pcm_last_frame = r.u64()?;
            self.pcm_loss.skipped = r.u64()?;
            self.pcm_loss.failed = r.u64()?;
        }
        r.tag("END_")?;
        if !r.is_empty() {
            return Err("snapshot has trailing bytes".into());
        }
        #[cfg(feature = "diagnostic-events")]
        {
            self.dspi_frames_observed = self.bus.board.dma.dspi2.frames;
        }
        self.rebuild_watch();
        self.replay_restored_frame = true;
        self.rescale_to_cf_ips(saved_ips);
        Ok(())
    }

    /// Snapshots hold timer and SSI deadlines at [`periph::clock::BASE_IPS`]. While one loads,
    /// the clocks run at that base so the SSI check and the deadlines agree.
    fn snapshot_time_base(&mut self) {
        let base = periph::clock::BASE_IPS;
        if self.ips == base {
            return;
        }
        if let Some(time) = self.bus.board.time_mut() {
            time.set_ips(base as f64);
        }
        if let Some(ssi) = self.bus.board.dma.ssi.as_mut() {
            ssi.ips = base;
        }
    }

    /// After a load: move every deadline from the snapshot's base rate to `DIGI_CF_IPS`,
    /// keeping its emulated time.
    fn rescale_to_cf_ips(&mut self, saved_ips: u64) {
        let ips = self.ips;
        if ips == saved_ips {
            return;
        }
        let now = self
            .cpu
            .icount
            .saturating_add(self.softfloat.counts.calls());
        if let Some(time) = self.bus.board.time_mut() {
            time.rescale(now as f64, ips as f64);
        }
        if let Some(ssi) = self.bus.board.dma.ssi.as_mut() {
            ssi.rescale_at(now, ips);
        }
    }

    /// SHA-256 of the serialized machine state: a deterministic digest of
    /// CPU, RAM, peripherals and counters for determinism checks.
    pub fn state_digest(&mut self) -> Result<String, String> {
        Ok(digest(&self.save_state()?))
    }

    /// `state_digest` with the three counters of how the instructions were run (interpreted, idle skipped, RAM clear skipped) left out:
    /// two runs that reach the same guest state by different paths (stepping one instruction at a time, the batched loop, the idle skip)
    /// have the same digest. The oracle for a change to those paths (`state.digest {"arch": true}`).
    pub fn state_digest_arch(&mut self) -> Result<String, String> {
        Ok(digest(&self.save_state_arch()?))
    }

    /// `save_state` with the three counters of `state_digest_arch` zeroed for the call.
    fn save_state_arch(&mut self) -> Result<Vec<u8>, String> {
        let saved = (
            self.interpreted_instructions,
            self.idle_fast_forwarded_instructions,
            self.ram_clear_fast_forwarded_instructions,
        );
        (
            self.interpreted_instructions,
            self.idle_fast_forwarded_instructions,
            self.ram_clear_fast_forwarded_instructions,
        ) = (0, 0, 0);
        let bytes = self.save_state();
        (
            self.interpreted_instructions,
            self.idle_fast_forwarded_instructions,
            self.ram_clear_fast_forwarded_instructions,
        ) = saved;
        bytes
    }

    /// The digest of the ColdFire side for an A/B of two builds (`coupled-run` `state_sha256`): the `save_state` bytes without the
    /// three instruction-path counters (see `state_digest_arch`), then, in this order, state that the snapshot does not carry and
    /// the guest changes: the flash image and `flash_writes`, the MIDI DIN port and the USB port (flags, callbacks, queues with
    /// their contents, the active call, counters, the EP2 buffers, the controller error), and the pending and active host-called
    /// guest functions (`calls`, `call_active`). Left out on purpose: instrumentation (spans, probe hits, `pc_probe`, traces,
    /// telemetry). Fails like `save_state`. The snapshot format is not changed.
    pub fn cf_state_digest(&mut self) -> Result<String, String> {
        use periph::snap::Writer;
        let mut bytes = self.save_state_arch()?;
        let mut w = Writer::new();
        w.tag("CFX_");
        w.bytes(digest(&self.flash).as_bytes());
        w.u64(self.flash_writes.erases);
        w.u64(self.flash_writes.programs);
        w.u64(self.flash_writes.bytes);
        let m = &self.midi;
        w.tag("MIDI");
        w.bytes(&m.queue.iter().copied().collect::<Vec<_>>());
        w.bool(m.pending);
        for v in [
            m.next_ic, m.period, m.rx_bytes, m.rx_irqs, m.tx_bytes, m.tx_dma, m.tx_irqs,
        ] {
            w.u64(v);
        }
        w.opt_u64(m.tx_due);
        let u = &m.usb;
        w.tag("USB_");
        w.bool(u.enabled);
        for v in [u.rx_cb, u.tx_fn, u.ret_pc] {
            w.u32(v);
        }
        w.bool(u.slots.is_some());
        let (s0, s1) = u.slots.unwrap_or((0, 0));
        w.u32(s0);
        w.u32(s1);
        w.bool(u.unregistered);
        w.u64(u.queue.len() as u64);
        for item in &u.queue {
            match item {
                crate::midi::UsbItem::Midi(b) => {
                    w.u8(0);
                    w.bytes(b);
                }
                crate::midi::UsbItem::Bulk(b, zlp) => {
                    w.u8(1);
                    w.bytes(b);
                    w.bool(*zlp);
                }
                crate::midi::UsbItem::BulkTxDone(td) => {
                    w.u8(2);
                    w.u32(*td);
                }
                crate::midi::UsbItem::Call(f, args) => {
                    w.u8(3);
                    w.u32(*f);
                    w.u64(args.len() as u64);
                    for a in args {
                        w.u32(*a);
                    }
                }
            }
        }
        w.u64(u.next_ic);
        w.u64(u.period);
        w.bool(u.active.is_some());
        if let Some(c) = &u.active {
            w.u32(c.sp_after_rts);
            w.u32(c.frame_sp);
            for v in c.saved {
                w.u32(v);
            }
        }
        w.bytes(&u.out);
        w.u64(u.in_bytes);
        w.u64(u.calls);
        w.u32(u.bulk_queue_fn);
        w.bytes(&u.bulk_out);
        w.u64(u.bulk_in_bytes);
        w.u64(u.bulk_out_bytes);
        w.u64(u.bulk_naks);
        w.u64(u.bulk_out_zlps);
        w.bool(u.sys_error.is_some());
        w.bytes(u.sys_error.as_deref().unwrap_or("").as_bytes());
        w.tag("CALL");
        w.u64(self.calls.len() as u64);
        for c in &self.calls {
            w.u32(c.at);
            w.u32(c.func);
            w.u64(c.args.len() as u64);
            for a in &c.args {
                w.u32(*a);
            }
            w.u64(c.data.len() as u64);
            for (addr, data) in &c.data {
                w.u32(*addr);
                w.bytes(data);
            }
        }
        w.bool(self.call_active.is_some());
        if let Some(c) = &self.call_active {
            w.u32(c.at);
            w.u32(c.sp_after);
            for v in c.d.iter().chain(&c.a) {
                w.u32(*v);
            }
        }
        bytes.extend_from_slice(&w.buf);
        Ok(digest(&bytes))
    }
}

/// Every fused loop in MAIN (`Loop::recognise` at each halfword).
fn resolve_fused_loops(main: &[u8]) -> Vec<(u32, Loop, Vec<u8>)> {
    (0..main.len())
        .step_by(2)
        .filter_map(|at| {
            let lp = Loop::recognise(&main[at..])?;
            Some((MAIN_LOAD + at as u32, lp, lp.code()))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use machine::SemaphoreAddresses;

    /// MAIN's output ring as `[emulator.peer_audio]` describes it: the TCD of the audio channel names the ring, the second half is read, the
    /// words are 24-bit signed in 32-bit words, left and right come from the named words, and a second edge within the same delivered frame adds nothing.
    #[test]
    fn peer_audio_reads_the_second_half_of_the_ring_the_tcd_names() {
        let mut board = Board::new(
            Card::new(CardIdentity::Mlc4G).unwrap(),
            SemaphoreAddresses {
                dma_sem: None,
                data_sem: None,
                cmd_sem: None,
                status: None,
            },
            CompletionPolicy::Device,
        );
        board.map_ram_page(0x8000_0000).unwrap();
        let tcd = 0xfc04_5000 + 54 * 0x20;
        board.write32(tcd, 0x8000_0000).unwrap(); // SADDR
        board.write32(tcd + 8, 0x20).unwrap(); // NBYTES: 8 words a frame
        board.write16(tcd + 0x1c, 0x0040).unwrap(); // BITER: 64 frames, 32 a half
        // Frame f of the second half (0x80000400 + f * 0x20): word 5 = f, word 3 = -f (24-bit, sign-extended in 32 bits).
        for f in 0..32u32 {
            let at = 0x8000_0400 + f * 0x20;
            board.write32(at + 5 * 4, f).unwrap();
            board
                .write32(
                    at + 3 * 4,
                    (-(f as i32)) as u32 & 0x00ff_ffff | 0xff00_0000 * u32::from(f != 0),
                )
                .unwrap();
        }
        // The first half must not be read.
        board.write32(0x8000_0000 + 5 * 4, 0x7f_ffff).unwrap();
        let audio = device_profile::PeerAudio {
            dma_channel: 54,
            slots: [5, 3],
            bits: 24,
            sample_rate: 48_000,
            frame_samples: 32,
        };
        board.enable_peer(true).unwrap();
        board.peer_mut().unwrap().frames_delivered = 1;
        let (mut last, mut pcm, mut frames) = (0u64, std::collections::VecDeque::new(), 0u64);
        let mut loss = CaptureLoss::default();
        capture_peer_audio(
            &mut board,
            Some(&audio),
            &mut last,
            &mut pcm,
            &mut frames,
            &mut loss,
        );
        assert_eq!(frames, 32);
        assert_eq!(pcm.len(), 64);
        let scale = 1.0 / (1u32 << 23) as f32;
        assert_eq!(pcm[2 * 5], 5.0 * scale, "left of frame 5");
        assert_eq!(pcm[2 * 5 + 1], -5.0 * scale, "right of frame 5");
        capture_peer_audio(
            &mut board,
            Some(&audio),
            &mut last,
            &mut pcm,
            &mut frames,
            &mut loss,
        );
        assert_eq!(frames, 32, "a second edge in the same delivered frame");
        assert_eq!(loss.skipped, 1);
        board.peer_mut().unwrap().frames_delivered = 2;
        capture_peer_audio(
            &mut board,
            Some(&audio),
            &mut last,
            &mut pcm,
            &mut frames,
            &mut loss,
        );
        assert_eq!(frames, 64);
        capture_peer_audio(
            &mut board,
            None,
            &mut last,
            &mut pcm,
            &mut frames,
            &mut loss,
        );
        assert_eq!(frames, 64, "no peer_audio, no capture");
    }

    use super::*;

    #[test]
    fn a_transfer_is_stored_through_the_page_array_of_its_dtd() {
        // page 0 starts at offset 0x200; the next pages are not contiguous
        let pages = [0x4800_0200, 0x4900_0000, 0x4a00_0000, 0, 0];
        assert_eq!(dtd_addr(&pages, 0), 0x4800_0200);
        assert_eq!(dtd_addr(&pages, 0xdff), 0x4800_0fff);
        assert_eq!(dtd_addr(&pages, 0xe00), 0x4900_0000);
        let data = vec![7u8; 0x1000];
        let parts = dtd_segments(&pages, 0xd00, &data);
        assert_eq!(
            parts.iter().map(|(a, d)| (*a, d.len())).collect::<Vec<_>>(),
            [(0x4800_0f00, 0x100), (0x4900_0000, 0xf00)],
            "a write that crosses a page boundary is split there"
        );
    }

    #[test]
    fn a_zero_length_packet_after_a_full_page_uses_the_next_page_pointer() {
        let pages = [0x4800_0000, 0, 0, 0, 0];
        for start in (0..4096).step_by(512) {
            assert_eq!(
                dtd_packet_fault(&pages, start, 512),
                None,
                "packet at {start}"
            );
        }
        let fault = dtd_packet_fault(&pages, 4096, 0).expect("page pointer 1 is 0");
        assert!(fault.contains("page pointer 1"), "{fault}");
        // a 513-byte transfer: packets of 512 and 1 bytes stay in page 0
        assert_eq!(dtd_packet_fault(&pages, 0, 512), None);
        assert_eq!(dtd_packet_fault(&pages, 512, 1), None);
    }

    #[test]
    fn ep2_in_packets_after_a_full_one_stay_within_the_tx_buffer() {
        assert_eq!(in_packet_fault(512, 513), None);
        assert_eq!(in_packet_fault(512, 512), None);
        assert!(in_packet_fault(512, 1024).is_some());
        assert_eq!(in_packet_fault(64, 16384), None);
        assert_eq!(in_packet_fault(512, 1), None);
    }

    #[test]
    fn consecutive_pages_take_a_zero_length_packet_at_16_kib() {
        let p = 0x4800_0000;
        let pages = [p, p + 0x1000, p + 0x2000, p + 0x3000, p + 0x4000];
        assert_eq!(dtd_packet_fault(&pages, 16384, 0), None);
    }

    #[test]
    fn a_dtd_the_controller_cannot_prime_is_refused() {
        let p = 0x4800_0000;
        let pages = [p, p + 0x1000, p + 0x2000, p + 0x3000, p + 0x4000];
        let token = |total: u32| (total << 16) | 0x80;
        assert!(dtd_prime_fault(0x8000_0210, token(512), &pages, true).is_some());
        assert!(dtd_prime_fault(0x8000_0200, token(0x5001), &pages, false).is_some());
        assert!(dtd_prime_fault(0x8000_0200, token(513), &pages, true).is_some());
        assert_eq!(
            dtd_prime_fault(0x8000_0200, token(0x4000), &pages, true),
            None
        );
    }

    #[test]
    fn dtcn_channels_come_from_the_device_and_dtcn0_env_overrides_channel_0() {
        let registry = device_profile::Registry::embedded().unwrap();
        let mask = |short: &str| {
            registry
                .devices()
                .iter()
                .find(|d| d.short == short)
                .unwrap()
                .free_running_dtcn_mask()
        };
        assert_eq!(dtcn_mask(mask("dn2"), None), Ok(0b0001));
        assert_eq!(dtcn_mask(mask("dt2"), None), Ok(0b0001));
        assert_eq!(dtcn_mask(mask("st"), None), Ok(0b0100));
        assert_eq!(dtcn_mask(mask("dn2"), Some("off")), Ok(0));
        assert_eq!(dtcn_mask(mask("dt2"), Some("bus")), Ok(1));
        assert_eq!(dtcn_mask(mask("st"), Some("bus")), Ok(0b0101));
        assert!(dtcn_mask(0, Some("on")).is_err());
    }

    #[test]
    fn section_5_of_a_stock_file_is_its_release_stamp() {
        let Ok(syx) = std::fs::read("../../../firmware/Digitone_II_OS1.12.syx") else {
            return;
        };
        let firmware = parse(&syx).unwrap();
        let meta = firmware.sections.iter().find(|s| s.id == 5).unwrap();
        let registry = device_profile::Registry::load().unwrap();
        let (_, profile, _) = registry
            .boot_for_stamp(&String::from_utf8_lossy(&meta.bytes))
            .unwrap()
            .unwrap();
        assert_eq!(profile.version, "1.12");
    }

    /// Boot a stock image until the firmware has armed the panel UART's receive channel (TCD34 names the UART data register).
    fn booted_until_panel_rx(file: &std::path::Path) -> Option<Emulator> {
        let syx = std::fs::read(file).ok()?;
        let mut runtime = Emulator::new(&syx, None).ok()?;
        for _ in 0..4000 {
            runtime.step_chunk(CHUNK_MAX);
            if runtime.bus.board.read32(TCD34_BASE).ok() == Some(0xec07_000c) {
                break;
            }
        }
        Some(runtime)
    }

    /// The panel receive path the emulator drives (the UART's eDMA ring, its vector and ISR) is accepted on every stock image once the firmware has armed it, so queued
    /// key packets reach the ring and the ISR takes them.
    #[test]
    fn input_state_accepts_the_armed_panel_receive_path_of_every_image() {
        // Every stock image of `firmware/` the emulator supports (an unsupported or absent one is skipped).
        let mut files: Vec<_> = std::fs::read_dir("../../../firmware")
            .into_iter()
            .flatten()
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| path.extension().is_some_and(|ext| ext == "syx"))
            .collect();
        files.sort();
        for file in files {
            let Some(mut runtime) = booted_until_panel_rx(&file) else {
                continue;
            };
            let file = file.display();
            runtime.step_chunk(CHUNK_MAX);
            assert!(runtime.input_state().is_some(), "{file}: input_state");
            runtime.queue_packet(0x20, 3).unwrap();
            runtime.queue_packet(0x20, 0x83).unwrap();
            let mut chunks = 0;
            while runtime.input_irqs == 0 && chunks < 50 {
                runtime.step_chunk(CHUNK_MAX);
                chunks += 1;
            }
            assert!(
                runtime.input_irqs > 0,
                "{file}: the RX interrupt of the delivered packets is taken"
            );
            assert!(
                runtime.input_packets.is_empty(),
                "{file}: packets delivered"
            );
        }
    }

    #[test]
    fn write_ram_keeps_the_bytes_around_an_unaligned_range() {
        let Ok(syx) = std::fs::read("../../../firmware/Digitone_II_OS1.12.syx") else {
            return;
        };
        let mut runtime = Emulator::new(&syx, None).unwrap();
        let base = 0x4400_0000; // an unmapped page: mapped zeroed on first write
        runtime.write_ram(base, &[0xaa; 12]).unwrap();
        runtime.write_ram(base + 3, &[1, 2, 3, 4, 5]).unwrap();
        assert_eq!(
            runtime.peek_ram(base, 12),
            [0xaa, 0xaa, 0xaa, 1, 2, 3, 4, 5, 0xaa, 0xaa, 0xaa, 0xaa]
        );
        assert!(runtime.write_ram(0x1000, &[0]).is_err(), "outside SDRAM");
        assert!(
            runtime.write_ram(0x4fff_fffe, &[0; 4]).is_err(),
            "past the end"
        );
        runtime.write_ram(base, &[]).unwrap();
    }

    #[test]
    fn ssi_delivery_precedes_same_boundary_timer_and_is_recorded_without_fault() {
        let Ok(syx) = std::fs::read("../../../firmware/Digitone_II_OS1.12.syx") else {
            return;
        };
        let mut runtime = Emulator::new(&syx, None).unwrap();
        runtime.enable_ssi_diagnostic(96_000).unwrap();
        assert!(runtime.enable_ssi_diagnostic(96_000).is_err());
        runtime.cpu = Cpu::new();
        runtime.cpu.pc = MAIN_LOAD + 0x10000;
        runtime.cpu.sr = 0x2000;
        runtime.cpu.ctrl.vbr = MAIN_LOAD;
        runtime.cpu.a[7] = STACK + 0x100;
        let board = &mut runtime.bus.board;
        board.write16(runtime.cpu.pc, 0x4e71).unwrap(); // NOP
        board
            .write32(MAIN_LOAD + 191 * 4, MAIN_LOAD + 0x11000)
            .unwrap();
        let timer_vector = 192 + 13;
        board
            .write32(MAIN_LOAD + timer_vector * 4, MAIN_LOAD + 0x12000)
            .unwrap();
        board.attach_time(Time::new(TimerPolicy::Oracle, vec![0], 132_000_000.0));
        board.write8(0xfc04_c000 + 0x40 + 63, 4).unwrap();
        board.write8(0xfc05_0000 + 0x40 + 13, 3).unwrap();
        board.write16(0xfc08_0000 + 2, 0).unwrap(); // PIT0 due at tick 1
        board.write16(0xfc08_0000, 0x000b).unwrap();
        assert_eq!(board.time_mut().unwrap().deadline(0), Some(1));
        board.write32(0xfc04_c010, 0x8000_0000).unwrap();
        runtime.step_once();
        assert_eq!(runtime.error, None);
        assert_eq!(runtime.cpu.pc, MAIN_LOAD + 0x11000);
        assert_eq!(runtime.delivery_counts[191], 1);
        assert_eq!(runtime.delivery_counts[timer_vector as usize], 0);
        assert!(runtime.enable_ssi_diagnostic(96_000).is_err());
        runtime.cpu.sr = 0x2000;
        let count = service_timers(
            &mut runtime.bus,
            &mut runtime.cpu,
            1,
            &mut runtime.deliveries,
            &mut runtime.delivery_counts,
            &mut runtime.delivery_dropped,
        )
        .unwrap();
        assert_eq!(count, 1);
        assert_eq!(runtime.delivery_counts[timer_vector as usize], 1);
    }

    /// Every signature-resolved anchor of the boot path resolves on every listed firmware image present in firmware/ that
    /// the emulator runs, relinked builds included.
    #[test]
    fn boot_anchors_resolve_on_every_supported_firmware() {
        for (_, file, release) in listed_images() {
            if release.boot.is_none() {
                continue;
            }
            let Ok(syx) = std::fs::read(format!("../../../firmware/{file}")) else {
                eprintln!("skipped {file}: image not in firmware/");
                continue;
            };
            let emu = Emulator::new_with_policy(&syx, None, ExecutionPolicy::SoftfloatAbiV1)
                .unwrap_or_else(|e| panic!("{file}: {e}"));
            // the shortcuts are on exactly for the releases whose device file verifies them
            assert_eq!(
                emu.softfloat.enabled, release.softfloat_abi,
                "{file}: softfloat {:?}",
                emu.softfloat.reason
            );
            assert!(emu.ram_clear.is_some(), "{file}: RAM clear loop");
            assert!(!emu.fused_loops.is_empty(), "{file}: fused loops");
            assert!(!emu.idle_spins.is_empty(), "{file}: idle spins");
        }
    }

    /// Two emulators of different devices in one process keep their own instruction rates: the USB frame period, the DMA timer counters
    /// and the rate itself follow each emulator, in any order of creation and use (the rate is no process-wide state).
    #[test]
    fn emulators_of_two_devices_keep_their_own_rate() {
        // one device with its own rate, one on the base rate (from the registry)
        let firmware_of = |own_rate: bool| {
            let registry = device_profile::Registry::embedded().unwrap();
            let device = registry
                .devices()
                .iter()
                .find(|d| d.instructions_per_second.is_some() == own_rate)?;
            let file = device
                .firmwares
                .iter()
                .rev()
                .find_map(|f| f.filename.clone())?;
            std::fs::read(format!("../../../firmware/{file}")).ok()
        };
        let (Some(fast_syx), Some(base_syx)) = (firmware_of(true), firmware_of(false)) else {
            return;
        };
        let mut fast = Emulator::new(&fast_syx, None).unwrap();
        let mut base = Emulator::new(&base_syx, None).unwrap();
        // started in the opposite order, then used alternately
        fast.enable_usb().unwrap();
        base.enable_usb().unwrap();
        let (want_fast, want_base) = if std::env::var_os("DIGI_CF_IPS").is_some() {
            (base.cf_ips(), base.cf_ips())
        } else {
            (
                device_profile::Registry::embedded()
                    .unwrap()
                    .devices()
                    .iter()
                    .find_map(|d| d.instructions_per_second)
                    .unwrap(),
                periph::clock::BASE_IPS,
            )
        };
        for (emu, want) in [(&mut fast, want_fast), (&mut base, want_base)] {
            assert_eq!(emu.cf_ips(), want);
            assert_eq!(
                emu.midi.usb.period,
                periph::clock::scale_instr(crate::midi::USB_PERIOD, want)
            );
            // 1 ms of emulated time is 132,000 bus ticks at any instruction rate
            emu.bus.board.enable_dtcn_channels(0b0001);
            emu.bus.board.set_clock(want / 1000);
            assert_eq!(emu.bus.board.read32(0xfc07_000c), Ok(132_000));
        }
    }

    /// The filesystem-check flag words resolved from the image are the port anchors of the same image.
    #[test]
    fn fs_check_flags_equal_the_port_anchors() {
        let Some(main) = main_of("Digitakt_II_OS1.17.syx") else {
            eprintln!("skipped: Digitakt_II_OS1.17.syx not in firmware/");
            return;
        };
        let port = std::fs::read_to_string("../../../ports/dt2-1.17.toml").unwrap();
        let anchor = |name: &str| -> u32 {
            let at = port
                .find(&format!("name = \"cf.storage.value.{name}\""))
                .unwrap_or_else(|| panic!("anchor {name}"));
            let line = port[at..]
                .lines()
                .find(|l| l.starts_with("addr = "))
                .unwrap();
            u32::from_str_radix(line.trim_start_matches("addr = 0x"), 16).unwrap()
        };
        assert_eq!(
            resolve_fs_check_flags(&main).unwrap(),
            (
                anchor("fs_mounted"),
                anchor("fs_state"),
                anchor("fs_checked")
            )
        );
    }

    /// The queue head base the emulator reads from an image is the port value `cf.usb.value.qh_ep1_in` of the same image (the guest's `usb_bulk`
    /// derives its heads from it): 0xc0 below it.
    #[test]
    fn usb_queue_head_base_equals_the_port_value() {
        let mut seen = 0;
        for (device, file, firmware) in listed_images() {
            let Some(main) = main_of(&file) else {
                eprintln!("skipped {file}: image not in firmware/");
                continue;
            };
            let port = format!("../../../ports/{}-{}.toml", device.short, firmware.version);
            let Ok(toml) = std::fs::read_to_string(&port) else {
                continue;
            };
            let Some(at) = toml.find("name = \"cf.usb.value.qh_ep1_in\"") else {
                continue; // a port without the USB bulk interface
            };
            let line = toml[at..]
                .lines()
                .find(|l| l.starts_with("addr = "))
                .unwrap();
            let head = u32::from_str_radix(line.trim_start_matches("addr = 0x"), 16).unwrap();
            assert_eq!(
                crate::midi::usb_queue_head_base(&main),
                Some(head - 0xc0),
                "{file}"
            );
            seen += 1;
        }
        eprintln!("checked {seen} image(s)");
    }

    #[test]
    fn usb_queue_head_base_rejects_an_image_without_the_connect_function() {
        assert_eq!(crate::midi::usb_queue_head_base(&[0; 256]), None);
    }

    #[test]
    fn fs_check_flags_resolver_rejects_a_missing_predicate() {
        assert!(resolve_fs_check_flags(&[0; 256]).is_err());
    }

    #[test]
    fn fs_check_not_needed_makes_the_strict_contract_ready_without_a_check() {
        use device_profile::ReadinessContract::MainPanelFsCheckV1;
        let frame = Frame {
            owner_tcb: 1,
            ptr: 2,
            icount: 20,
            hash: String::new(),
            lit_bytes: 1,
            raw: vec![],
        };
        assert!(readiness_contract_ready(
            MainPanelFsCheckV1,
            0,
            0,
            None,
            Some(&frame),
            None,
            true
        ));
        // a check that started must complete, whatever the flags say
        assert!(!readiness_contract_ready(
            MainPanelFsCheckV1,
            1,
            0,
            None,
            Some(&frame),
            None,
            true
        ));
        assert!(!readiness_contract_ready(
            MainPanelFsCheckV1,
            0,
            0,
            None,
            Some(&frame),
            None,
            false
        ));
    }

    fn main_of(file: &str) -> Option<Vec<u8>> {
        let syx = std::fs::read(format!("../../../firmware/{file}")).ok()?;
        let firmware = parse(&syx).unwrap();
        firmware
            .sections
            .into_iter()
            .find(|s| s.id == 3)
            .map(|s| s.bytes)
    }

    /// The firmware files the device files list.
    fn listed_firmware_files() -> Vec<String> {
        listed_firmware()
            .into_iter()
            .map(|(_, file)| file)
            .collect()
    }

    /// The firmware files the device files list, with the device that lists each.
    fn listed_firmware() -> Vec<(device_profile::DeviceProfile, String)> {
        listed_images()
            .into_iter()
            .map(|(device, file, _)| (device, file))
            .collect()
    }

    /// Listed firmware files with their device and release; the emulator runs a release with a boot profile.
    fn listed_images() -> Vec<(
        device_profile::DeviceProfile,
        String,
        device_profile::FirmwareProfile,
    )> {
        let registry = device_profile::Registry::load().unwrap();
        registry
            .devices()
            .iter()
            .flat_map(|d| {
                d.firmwares.iter().filter_map(|f| {
                    let file = f.filename.clone()?;
                    Some((d.clone(), file, f.clone()))
                })
            })
            .collect()
    }

    /// The listed firmware files the emulator runs, of the devices with a SHARC DSP.
    fn dsp_firmware_files() -> Vec<String> {
        listed_images()
            .into_iter()
            .filter(|(d, _, f)| {
                f.boot.is_some() && d.capabilities.as_ref().is_some_and(|c| c.dsp == "sharc")
            })
            .map(|(_, file, _)| file)
            .collect()
    }

    /// Every boot address the emulator finds by signature resolves on every listed image present in firmware/: exactly one
    /// match each (the resolvers refuse an ambiguous signature), on an instruction boundary inside the loaded image, and no two
    /// resolvers find the same function.
    #[test]
    fn boot_addresses_resolve_by_signature_on_every_image() {
        use crate::midi::{resolve_queue_td, resolve_usb_reg, resolve_usb_tx};
        for file in listed_firmware_files() {
            let Some(main) = main_of(&file) else {
                eprintln!("skipped {file}: image not in firmware/");
                continue;
            };
            let found = [
                ("task_create", resolve_task_create(&main).ok()),
                ("uart8_init", resolve_uart_init(&main).ok()),
                ("usb queue_td", resolve_queue_td(&main)),
                ("usb tx", resolve_usb_tx(&main)),
                ("usb register", resolve_usb_reg(&main)),
            ];
            let image_end = MAIN_LOAD + main.len() as u32;
            let mut seen = Vec::new();
            for (name, at) in found {
                let Some(at) = at else {
                    panic!("{file}: {name} does not resolve");
                };
                assert!(
                    (MAIN_LOAD..image_end).contains(&at) && at % 2 == 0,
                    "{file}: {name} at {at:#x} is not an instruction address in the image"
                );
                assert!(
                    !seen.contains(&at),
                    "{file}: {name} at {at:#x} is also another resolver's match"
                );
                seen.push(at);
            }
        }
    }

    /// The USB registration slots resolve on every firmware image the device files list (those present in firmware/), and they are
    /// two different words in the .bss above the loaded image (the boot clears them).
    #[test]
    fn usb_slots_resolve_on_every_image() {
        use crate::midi::resolve_usb_slots;
        for file in listed_firmware_files() {
            let Some(main) = main_of(&file) else {
                eprintln!("skipped {file}: image not in firmware/");
                continue;
            };
            let Some((slot0, slot1)) = resolve_usb_slots(&main, MAIN_LOAD) else {
                panic!("{file}: slots do not resolve");
            };
            let image_end = MAIN_LOAD + main.len() as u32;
            assert_ne!(slot0, slot1, "{file}: both slots are one word");
            assert!(
                slot0 >= image_end
                    && slot1 >= image_end
                    && slot0 < 0x4800_0000
                    && slot1 < 0x4800_0000,
                "{file}: slots {slot0:#x} {slot1:#x} are not in RAM above the image (ends at {image_end:#x})"
            );
        }
    }

    /// Every boot signature resolves on the bytes of every listed MAIN without a profile; only a device without a path
    /// filesystem has no filesystem worker.
    #[test]
    fn boot_signatures_resolve_on_every_listed_main() {
        for (device, file) in listed_firmware() {
            let Some(main) = main_of(&file) else {
                eprintln!("skipped {file}: image not in firmware/");
                continue;
            };
            let has_path_fs = device.card.as_ref().is_some_and(|c| c.path_fs.is_some());
            boot_signatures_resolve(&file, &main, has_path_fs);
        }
    }

    fn boot_signatures_resolve(file: &str, main: &[u8], has_path_fs: bool) {
        let main = main.to_vec();
        let mut failed: Vec<String> = Vec::new();
        let mut check = |name: &str, ok: bool| {
            if !ok {
                failed.push(name.to_owned());
            }
        };
        check("task_create", resolve_task_create(&main).is_ok());
        check(
            "mainloop",
            unique_signature_data(&main, MAINLOOP_SIG, Some(15)).is_some(),
        );
        let panel_diff = unique(&main, PANEL_DIFF_SIG, &data_mask(PANEL_DIFF_SIG, None));
        check("panel_diff", panel_diff.is_ok());
        check(
            "panel operands",
            panel_diff
                .as_ref()
                .is_ok_and(|p| operand_pair(&main, *p).is_ok()),
        );
        check(
            "job_pump",
            unique_signature(&main, JOB_PUMP_SIG, None).is_some(),
        );
        check(
            "flash_read",
            unique(&main, FLASH_READ_SIG, &vec![false; FLASH_READ_SIG.len()]).is_ok(),
        );
        check(
            "flash_erase",
            unique(&main, FLASH_ERASE_SIG, &data_mask(FLASH_ERASE_SIG, None)).is_ok(),
        );
        check(
            "flash_program",
            unique(
                &main,
                FLASH_PROGRAM_SIG,
                &data_mask(FLASH_PROGRAM_SIG, None),
            )
            .is_ok(),
        );
        check("fs_worker", resolve_fs_worker(&main).is_ok());
        check("fs_flags", resolve_fs_check_flags(&main).is_ok());
        check("sd_semaphores", resolve_sd_semaphores(&main).is_ok());
        check("intro_marks", resolve_intro_marks(&main).is_ok());
        check(
            "intro_callback_return",
            resolve_intro_callback_return(&main).is_ok(),
        );
        let display = hex("701041f9fc08c000245f13c1fc050050722313c0fc05001d");
        check(
            "display_start",
            unique(&main, &display, &data_mask(&display, None)).is_ok(),
        );
        check("uart", resolve_uart(&main).is_ok());
        check(
            "set_pixel",
            unique(
                &main,
                &hex(SET_PIXEL_SIG),
                &vec![false; SET_PIXEL_SIG.len() / 2],
            )
            .is_ok(),
        );
        check("context_switch", resolve_context_switch(&main).is_ok());
        let want: Vec<String> = if has_path_fs {
            Vec::new()
        } else {
            vec!["fs_worker".to_owned(), "fs_flags".to_owned()]
        };
        assert_eq!(failed, want, "{file}");
    }

    #[test]
    fn ram_clear_batches_match_interpreter_across_chunks_pages_and_final_flags() {
        for file in dsp_firmware_files() {
            let Ok(syx) = std::fs::read(format!("../../../firmware/{file}")) else {
                continue;
            };
            let mut slow = Emulator::new(&syx, None).unwrap();
            let mut fast = Emulator::new(&syx, None).unwrap();
            let clear = slow.ram_clear.unwrap();
            for a0 in [(clear.start | 0x0f_ffff) + 1 - 48, clear.end - 64] {
                for emu in [&mut slow, &mut fast] {
                    emu.cpu = Cpu::new();
                    emu.cpu.pc = clear.loop_pc;
                    emu.cpu.sr = 0x271f;
                    emu.cpu.icount = 100;
                    emu.cpu.d = [
                        0x7654_3210,
                        (clear.end - a0) / 16,
                        0x8765_4321,
                        0xfeed,
                        0,
                        0,
                        0,
                        0,
                    ];
                    emu.cpu.a[0] = a0;
                    emu.cpu.a[7] = STACK;
                    emu.interpreted_instructions = 100;
                    emu.ram_clear_fast_forwarded_instructions = 0;
                    for at in a0 - 4..a0 + 68 {
                        emu.bus.write8(at, 0xa5).unwrap();
                    }
                }
                let budgets: &[u32] = if a0 == clear.end - 64 {
                    &[16]
                } else {
                    &[0, 1, 2, 3, 4, 7, 13, 64]
                };
                for &budget in budgets {
                    for _ in 0..budget {
                        slow.step_once();
                    }
                    fast.step_chunk(budget);
                    assert_eq!(fast.error, None);
                    let mut actual = fast.cpu.clone();
                    let mut expected = slow.cpu.clone();
                    for cpu in [&mut actual, &mut expected] {
                        cpu.resolve_nzv();
                        cpu.invalidate_external_write(0, usize::MAX);
                    }
                    assert_eq!(actual, expected, "{file}, {a0:#x}, budget {budget}");
                    assert_eq!(fast.bus.current_icount, slow.bus.current_icount);
                    assert_eq!(fast.bus.current_pc, slow.bus.current_pc);
                    assert_eq!(fast.delivery_counts, slow.delivery_counts);
                    assert_eq!(fast.oracle_ticks(), slow.oracle_ticks());
                    assert_eq!(
                        fast.interpreted_instructions + fast.ram_clear_fast_forwarded_instructions,
                        slow.interpreted_instructions
                    );
                    let mut actual = vec![0; PAGE];
                    let mut expected = vec![0; PAGE];
                    for page in [a0 & !0x0f_ffff, fast.cpu.a[0] & !0x0f_ffff] {
                        fast.bus.board.read_ram_page(page, &mut actual).unwrap();
                        slow.bus.board.read_ram_page(page, &mut expected).unwrap();
                        assert_eq!(actual, expected);
                    }
                }
                assert!(fast.ram_clear_fast_forwarded_instructions > 0);
            }
        }
    }

    #[test]
    fn ram_clear_declines_modified_code_inputs_active_timers_and_invalid_state() {
        let Ok(syx) = std::fs::read("../../../firmware/Digitakt_II_OS1.17.syx") else {
            return;
        };
        let mut emu = Emulator::new(&syx, None).unwrap();
        let clear = emu.ram_clear.unwrap();
        emu.cpu.pc = clear.loop_pc;
        emu.cpu.sr = 0x2700;
        emu.cpu.a[0] = clear.start;
        emu.cpu.d[1] = (clear.end - clear.start) / 16;
        let original = emu.cpu.clone();
        for mode in 0..6 {
            emu.cpu = original.clone();
            emu.input_packets.clear();
            emu.bus.board.attach_time(Time::with_dtims(
                TimerPolicy::Oracle,
                vec![3],
                vec![],
                132_000_000.0,
            ));
            emu.bus.board.write8(clear.loop_pc, clear.code[32]).unwrap();
            match mode {
                0 => {
                    emu.cpu.sr |= 0x8000;
                }
                1 => {
                    emu.cpu.d[4] = 1;
                }
                2 => {
                    emu.cpu.d[1] -= 1;
                }
                3 => {
                    emu.input_packets.push_back(0);
                }
                4 => {
                    emu.bus.board.write8(clear.loop_pc, 0).unwrap();
                }
                5 => {
                    let time = emu.bus.board.time_mut().unwrap();
                    time.write(0xfc08_c002, 2, 10); // PIT3 PMR
                    time.write(0xfc08_c000, 2, 0x000b);
                    assert!(time.deadline(0).is_some());
                }
                _ => unreachable!(),
            }
            let before = emu.cpu.clone();
            assert_eq!(emu.advance_ram_clear(100), 0, "guard {mode}");
            assert_eq!(emu.cpu, before);
        }
        assert_eq!(emu.ram_clear_fast_forwarded_instructions, 0);
    }

    /// The firmware of the device whose second CPU runs a program (`[emulator] peer = "coldfire"`), when it is in `firmware/`.
    fn peer_cpu_firmware() -> Option<Vec<u8>> {
        let registry = device_profile::Registry::embedded().unwrap();
        let device = registry
            .devices()
            .iter()
            .find(|d| d.peer == Some(device_profile::PeerModel::Coldfire))?;
        let file = device
            .firmwares
            .iter()
            .rev()
            .find_map(|f| f.filename.clone())?;
        std::fs::read(format!("../../../firmware/{file}")).ok()
    }

    /// Boots a peer CPU device until its peer CPU runs, plays a note, then runs `total` more ticks in chunks of `chunk`.
    /// Returns the MAIN tick, the peer CPU's state and the PCM captured.
    fn peer_cpu_device_after_chunks(syx: &[u8], chunk: u32, total: u32) -> (u64, String, Vec<f32>) {
        let mut emu = Emulator::new(syx, None).unwrap();
        emu.enable_ssi_diagnostic(96_000).unwrap();
        while !emu.peer_started {
            emu.step_chunk(250_000);
            assert!(emu.error.is_none(), "{:?}", emu.error);
        }
        // past the main UI, then trig 1 and PLAY, as the headless proof does
        for _ in 0..2800 {
            emu.step_chunk(250_000);
        }
        for code in [1, 37] {
            emu.button(code, true).unwrap();
            for _ in 0..40 {
                emu.step_chunk(250_000);
            }
            emu.button(code, false).unwrap();
            for _ in 0..40 {
                emu.step_chunk(250_000);
            }
        }
        emu.take_pcm();
        for _ in 0..total / chunk {
            emu.step_chunk(chunk);
        }
        assert!(emu.error.is_none(), "{:?}", emu.error);
        let peer = emu.peer_cpu().unwrap();
        let state = format!("raised {} taken {}", peer.frames_raised, peer.frames_taken);
        (emu.cpu.icount, state, emu.take_pcm())
    }

    /// The host's chunking (how many ticks one `step_chunk` call runs) must not change what the peer CPU does or the PCM.
    /// Boots a device: slow in a debug build, so it runs on request: `cargo test --release -p elektron-native-boot --lib -- --ignored`.
    #[test]
    #[ignore = "boots a peer CPU device until its peer runs"]
    fn the_peer_frames_do_not_depend_on_the_chunk_size() {
        let Some(syx) = peer_cpu_firmware() else {
            return;
        };
        let a = peer_cpu_device_after_chunks(&syx, 5000, 1_000_000);
        let b = peer_cpu_device_after_chunks(&syx, 1000, 1_000_000);
        assert_eq!(a.0, b.0, "MAIN ticks");
        assert_eq!(a.1, b.1, "peer frames");
        assert!(!a.2.is_empty(), "the run produced PCM");
        assert_eq!(a.2.len(), b.2.len(), "PCM length");
        assert_eq!(a.2, b.2, "PCM");
    }

    #[test]
    fn a_snapshot_at_the_device_rate_restores_only_at_that_rate() {
        let Some(syx) = peer_cpu_firmware() else {
            return;
        };
        let mut emu = Emulator::new(&syx, None).unwrap();
        let ips = emu.cf_ips(); // the device's, set by the constructor
        assert_ne!(ips, periph::clock::BASE_IPS, "the device has its own rate");
        let state = emu.save_state().unwrap();
        assert_eq!(&state[..8], b"DT2SNP02");
        assert_eq!(u64::from_le_bytes(state[8..16].try_into().unwrap()), ips);
        Emulator::new(&syx, None)
            .unwrap()
            .load_state(&state)
            .expect("the same rate restores");
        let mut other = state.clone();
        other[8..16].copy_from_slice(&(ips + 1).to_le_bytes());
        let e = Emulator::new(&syx, None)
            .unwrap()
            .load_state(&other)
            .unwrap_err();
        assert!(e.contains("instructions per second"), "{e}");
    }

    #[test]
    fn save_state_is_refused_while_a_peer_cpu_runs() {
        let Some(syx) = peer_cpu_firmware() else {
            return;
        };
        let mut emu = Emulator::new(&syx, None).unwrap();
        assert!(emu.has_peer_cpu());
        emu.save_state().expect("before the peer starts");
        emu.peer_started = true;
        let e = emu.save_state().unwrap_err();
        assert!(e.contains("peer CPU is running"), "{e}");
    }

    #[test]
    fn diagnostics_preserves_cpu_and_pending_frame_delivery() {
        let Ok(syx) = std::fs::read("../../../firmware/Digitakt_II_OS1.17.syx") else {
            return;
        };
        let mut runtime = Emulator::new(&syx, None).unwrap();
        runtime.current_frame = Some(vec![0xa5; PANEL_BYTES]);
        runtime.frame_revision = 1;
        let before = runtime.cpu.clone();
        let first = runtime.diagnostics();
        let second = runtime.diagnostics();
        assert_eq!(runtime.cpu, before);
        assert_eq!(first.at.icount, second.at.icount);
        assert_eq!(runtime.emitted_revision, None);
        assert!(!first.sharc_execution_connected && !first.pcm_output_connected);
        assert_eq!(runtime.snapshot().frame.unwrap(), vec![0xa5; PANEL_BYTES]);
        runtime.diagnostics();
        assert!(runtime.snapshot().frame.is_none());
    }

    #[test]
    fn restored_frame_is_published_once_to_a_fresh_observer() {
        let Ok(syx) = std::fs::read("../../../firmware/Digitakt_II_OS1.17.syx") else {
            return;
        };
        let mut saved = Emulator::new(&syx, None).unwrap();
        saved.current_frame = Some(vec![0xa5; PANEL_BYTES]);
        saved.frame_revision = 42;
        saved.frame_source = Some("main".into());
        saved.intro_frames.latest = Some(vec![0x17; PANEL_BYTES]);
        assert_eq!(
            saved.intro_frame(),
            Some((42, vec![0x17; PANEL_BYTES].as_slice()))
        );
        assert_eq!(saved.snapshot().frame, Some(vec![0xa5; PANEL_BYTES]));
        let state = saved.save_state().unwrap();

        let mut restored = Emulator::new(&syx, None).unwrap();
        restored.load_state(&state).unwrap();
        assert_eq!(restored.frame_revision, 42);
        assert_eq!(restored.frame_source.as_deref(), Some("main"));
        assert_eq!(restored.save_state().unwrap(), state);
        assert_eq!(restored.snapshot().frame, Some(vec![0xa5; PANEL_BYTES]));
        assert!(restored.snapshot().frame.is_none());
        assert_eq!(restored.frame_revision, 42);
        assert_eq!(restored.frame_source.as_deref(), Some("main"));
    }

    fn with_legacy_snapshot_firmware(mut check: impl FnMut(&[u8])) {
        for (env, sha) in [
            (
                "DIGI_LEGACY_SNAPSHOT_DT2_SYX",
                "26c22f6652625ac2cfd47f7ee970d388ed8b6427dae3563c0a6a2f2d334350d5",
            ),
            (
                "DIGI_LEGACY_SNAPSHOT_DN2_SYX",
                "7e5b8a733d4ab1fdf7e5d22757f7d8eddaa3cbf71d0858874a791844c02ceb35",
            ),
        ] {
            let Some(path) = std::env::var_os(env) else {
                eprintln!(
                    "SKIP legacy snapshot policy proof: set {env} to the exact current stock image"
                );
                continue;
            };
            let syx = std::fs::read(path)
                .unwrap_or_else(|error| panic!("configured {env} must be readable: {error}"));
            assert_eq!(
                digest(&syx),
                sha,
                "{env} requires exact current stock firmware"
            );
            check(&syx);
        }
    }

    #[test]
    fn legacy_snapshot_oracle_roundtrip_keeps_format_and_bytes() {
        with_legacy_snapshot_firmware(|syx| {
            let mut saved = Emulator::new(syx, None).unwrap();
            saved.cpu.d[7] = 0x51a7_0017;
            // Historical tracker slots must round-trip even though capture no longer uses them.
            saved.intro_frames.bitmap = Some(0x4020_0000);
            saved.intro_frames.seen[17] = 0xdead_beef;
            saved.intro_frames.seen_pixels = 113;
            saved.intro_frames.pending = Some((1, 2, 3));
            saved.intro_frames.latest = Some(vec![0x17; PANEL_BYTES]);
            saved
                .write_ram(0x4400_0000, &0xaabb_ccddu32.to_be_bytes())
                .unwrap();
            saved.bus.board.write8(0xfc05_004d, 3).unwrap();
            let state = saved.save_state().unwrap();
            assert_eq!(&state[..8], b"DT2SNP01");
            let mut restored = Emulator::new(syx, None).unwrap();
            restored.load_state(&state).unwrap();
            assert_eq!(restored.cpu, saved.cpu);
            assert_eq!(
                restored.peek_ram(0x4400_0000, 4),
                0xaabb_ccddu32.to_be_bytes()
            );
            assert_eq!(restored.bus.board.read8(0xfc05_004d).unwrap(), 3);
            assert_eq!(restored.save_state().unwrap(), state);
        });
    }

    fn legacy_snapshot_board_bytes(runtime: &Emulator) -> Vec<u8> {
        let mut writer = periph::snap::Writer::new();
        runtime.bus.board.snap_save(&mut writer).unwrap();
        writer.buf
    }

    #[test]
    fn legacy_snapshot_unsupported_policies_reject_before_mutation() {
        with_legacy_snapshot_firmware(|syx| {
            let mut source = Emulator::new(syx, None).unwrap();
            source.cpu.d[7] = 0x7777_7777;
            source.write_ram(0x4400_0000, &[0x55; 8]).unwrap();
            let state = source.save_state().unwrap();
            for mode in 0..3 {
                let mut runtime = Emulator::new(syx, None).unwrap();
                let expected_error = match mode {
                    0 => {
                        runtime.bus.board = Board::new(
                            Card::default(),
                            Default::default(),
                            CompletionPolicy::Device,
                        );
                        runtime.bus.board.attach_time(Time::new(
                            TimerPolicy::Oracle,
                            vec![0],
                            66_000_000.0,
                        ));
                        "Oracle completion policy"
                    }
                    1 => {
                        runtime.bus.board.attach_time(Time::new(
                            TimerPolicy::Device,
                            vec![0],
                            66_000_000.0,
                        ));
                        "Oracle timer policy"
                    }
                    2 => {
                        runtime.bus.board.take_time();
                        "attached Oracle Time"
                    }
                    _ => unreachable!(),
                };
                // A deferred flag update makes an accidental resolve_nzv on
                // failed save observable through the complete CPU comparison.
                runtime.cpu = Cpu::new();
                runtime.cpu.pc = 0x4400_0000;
                runtime.cpu.sr = 0x2010;
                runtime
                    .write_ram(0x4400_0000, &[0x70, 0xff, 0xa5, 0x5a])
                    .unwrap(); // MOVEQ #-1,D0
                runtime.cpu.step(&mut runtime.bus.board).unwrap();
                runtime.cpu.icount = 0; // fresh-state load prerequisite, with flags still deferred
                runtime.cpu.d[7] = 0x1234_5678;
                runtime.bus.current_icount = 1234;
                runtime.bus.current_pc = runtime.cpu.pc;
                runtime.idle_passes = 37;
                if let Some(time) = runtime.bus.board.time_mut() {
                    time.write(0xfc05_004d, 1, 5);
                    time.write(0xfc08_0002, 2, 9); // PIT0 PMR
                    time.write(0xfc08_0000, 2, 0x000b);
                    assert!(time.deadline(1234).is_some());
                }
                let before_cpu = runtime.cpu.clone();
                let mut resolved_cpu = before_cpu.clone();
                resolved_cpu.resolve_nzv();
                assert_ne!(before_cpu, resolved_cpu, "fixture must hold deferred flags");
                let before_board = legacy_snapshot_board_bytes(&runtime);
                let before_policy = (
                    runtime.bus.board.completion_policy(),
                    runtime.bus.board.time().map(Time::policy),
                );
                let before_counters = (
                    runtime.bus.current_icount,
                    runtime.bus.current_pc,
                    runtime.idle_passes,
                    runtime.interpreted_instructions,
                );
                let error = runtime.save_state().unwrap_err();
                assert!(error.contains(expected_error), "{error}");
                assert_eq!(
                    runtime.cpu, before_cpu,
                    "save rejection leaves deferred flags intact"
                );
                assert_eq!(legacy_snapshot_board_bytes(&runtime), before_board);
                // A valid Oracle blob must not deserialize into this unsupported
                // construction, even though its CPU execution count is zero.
                let error = runtime.load_state(&state).unwrap_err();
                assert!(error.contains(expected_error), "{error}");
                assert_eq!(
                    runtime.cpu, before_cpu,
                    "restore rejection preserves the constructed CPU"
                );
                assert_eq!(
                    legacy_snapshot_board_bytes(&runtime),
                    before_board,
                    "restore rejection preserves RAM, registers and timer deadlines"
                );
                assert_eq!(
                    (
                        runtime.bus.board.completion_policy(),
                        runtime.bus.board.time().map(Time::policy)
                    ),
                    before_policy
                );
                assert_eq!(
                    (
                        runtime.bus.current_icount,
                        runtime.bus.current_pc,
                        runtime.idle_passes,
                        runtime.interpreted_instructions
                    ),
                    before_counters
                );
                // Policy rejection also precedes parsing a malformed input.
                assert!(
                    runtime
                        .load_state(b"invalid")
                        .unwrap_err()
                        .contains(expected_error)
                );
                assert_eq!(runtime.cpu, before_cpu);
            }
        });
    }

    #[test]
    fn tracing_choice_preserves_bus_results_and_compatibility_fault_mapping() {
        let board = || {
            Board::new(
                Card::default(),
                Default::default(),
                CompletionPolicy::Oracle,
            )
        };
        let mut traced = LoggingBus::<true>::new(board(), true, true, 160, ENTRY);
        let mut plain = LoggingBus::<false>::new(board(), true, true, 160, ENTRY);
        for addr in [0x4020_0100, 0x4030_0100, 0xfc04_002d] {
            assert_eq!(traced.write8(addr, 0x12), plain.write8(addr, 0x12));
        }
        assert_eq!(traced.read32(0x4020_0100), plain.read32(0x4020_0100));
        assert_eq!(traced.fetch16(0x4020_0100), plain.fetch16(0x4020_0100));
        assert_eq!(traced.unknown_touches.len(), plain.unknown_touches.len());
        assert!(!traced.accesses.is_empty());
        assert!(plain.accesses.is_empty());
    }

    /// A send is recorded when its first instruction executes, not when the PC arrives: an interrupt that takes the step over (the peer's
    /// frame, the USB hand-over) makes the task resume at the same PC later, and the arrival used to be seen twice (finding 139).
    #[test]
    fn a_transmit_call_that_an_interrupt_preempts_is_recorded_once() {
        // a device with a peer CPU: its constructor sets the clock rate the other tests of that device read
        let Some(syx) = peer_cpu_firmware() else {
            return;
        };
        let mut emu = Emulator::new(&syx, None).unwrap();
        let base = 0x47e8_b000u32;
        emu.bus.board.map_zeroed_ram_page(base & !0xf_ffff).unwrap();
        let mut put = |at: u32, word: u32| emu.bus.board.write_guest(at, 4, word).unwrap();
        put(base, 0x60fe_60fe); // the transmit function: bra.s *
        put(base + 0x100, 0xf07d_f700); // the message
        put(base + 0x800, base + 0x10); // the call frame: return address, length, buffer
        put(base + 0x804, 3);
        put(base + 0x808, base + 0x100);
        put(base + 0x400 + 4 * u32::from(crate::midi::RX_VECTOR), base);
        emu.cpu.ctrl.vbr = base + 0x400;
        emu.midi.usb.enabled = true;
        emu.midi.usb.tx_fn = base;
        emu.midi.usb.rx_cb = base;
        emu.midi.usb.ret_pc = base + 0x10;
        emu.midi
            .usb
            .queue
            .push_back(crate::midi::UsbItem::Midi(vec![0xf0, 0xf7]));
        emu.rebuild_watch();
        let arrive = |emu: &mut Emulator| {
            emu.cpu.pc = base;
            emu.cpu.sr = 0x2000;
            emu.cpu.a[7] = base + 0x800;
        };
        arrive(&mut emu);
        emu.step_once();
        assert!(
            emu.midi.usb.active.is_some(),
            "the USB interrupt took the step"
        );
        assert!(emu.take_usb_out().is_empty(), "nothing executed yet");
        // the task resumes at the same PC
        emu.midi.usb.active = None;
        arrive(&mut emu);
        emu.step_once();
        assert_eq!(emu.error, None);
        assert_eq!(emu.take_usb_out(), [0xf0, 0x7d, 0xf7]);
    }

    #[test]
    fn idle_advance_stops_before_each_observable_boundary() {
        assert_eq!(idle_advance_limit(250_000, 1, 100, None), 19_998);
        assert_eq!(idle_advance_limit(20, 19_999, 100, None), 0);
        assert_eq!(idle_advance_limit(20, 1, 100, Some(110)), 9);
        assert_eq!(idle_advance_limit(20, 1, 100, Some(101)), 0);
        assert_eq!(idle_advance_limit(20, 1, 100, Some(99)), 0);
        assert_eq!(idle_advance_limit(3, 1, 100, None), 3);
    }

    /// The run loop's deadline handling for a peer CPU, without firmware: the MAIN slice stops at the peer's deadline and the idle
    /// fast-forward never jumps past it; with no peer both limits are the ones MAIN already had.
    #[test]
    fn the_peer_deadline_cuts_the_main_slice_and_the_idle_fast_forward() {
        let now = 1_000_000;
        let mut peer = periph::peer::MailboxPeer::new();
        peer.cpu_mode = true;
        peer.frame_source(0);
        peer.delivered(periph::peer::PeerIrq::Frame);
        // the next frame is due at FRAME_TICKS: far away, so the slice is the full PEER_SLICE
        let far = peer.next_deadline(0).unwrap();
        assert_eq!(peer_slice(0, Some(far)), PEER_SLICE as u32);
        // a deadline 100 ticks ahead cuts the slice there, and the idle skip stops one instruction before it
        let due = now + 100;
        assert_eq!(peer_slice(now, Some(due)), 100);
        let skip = idle_advance_limit(250_000, 1, now, earliest(None, Some(due)));
        assert_eq!(u64::from(skip), 99);
        assert!(now + u64::from(skip) < due);
        // a timer deadline that is earlier still wins; a later one does not
        assert_eq!(earliest(Some(now + 10), Some(due)), Some(now + 10));
        assert_eq!(earliest(Some(now + 500), Some(due)), Some(due));
        // a deadline that has passed (MAIN has not taken its interrupt) does not stall the slice
        assert_eq!(peer_slice(now, Some(now - 5)), 0);
        // no peer: inert
        assert_eq!(peer_slice(now, None), PEER_SLICE as u32);
        assert_eq!(earliest(None, None), None);
        assert_eq!(
            idle_advance_limit(250_000, 1, now, earliest(None, None)),
            19_998
        );
        assert_eq!(
            idle_advance_limit(250_000, 1, now, earliest(Some(now + 50), None)),
            49
        );
    }

    #[test]
    fn a_due_peer_frame_interrupt_precedes_batched_main_instructions() {
        let Some(syx) = listed_images()
            .into_iter()
            .filter(|(device, _, release)| {
                device.peer == Some(device_profile::PeerModel::Coldfire) && release.boot.is_some()
            })
            .find_map(|(_, file, _)| std::fs::read(format!("../../../firmware/{file}")).ok())
        else {
            return;
        };
        let mut emu = Emulator::new(&syx, None).unwrap();
        let pc = MAIN_LOAD + 0x10000;
        let handler = pc + 0x100;
        emu.cpu.pc = pc;
        emu.cpu.sr = 0x2400;
        emu.cpu.ctrl.vbr = MAIN_LOAD;
        emu.cpu.a[7] = STACK + 0x100;
        let board = &mut emu.bus.board;
        board.write16(pc, 0x46fc).unwrap(); // move.w #$2000,SR
        board.write16(pc + 2, 0x2000).unwrap();
        board.write16(pc + 4, 0x60fe).unwrap(); // bra.s *
        let vector = board.peer().unwrap().frame_vector;
        board
            .write32(MAIN_LOAD + u32::from(vector) * 4, handler)
            .unwrap();
        board.attach_time(Time::new(TimerPolicy::Oracle, vec![0], 132_000_000.0));
        board.write8(0xfc04_c040 + 46, 4).unwrap(); // INTC1 source 46
        assert_eq!(board.time().unwrap().interrupt_level(vector), Some(4));
        assert_eq!(
            service_timers(
                &mut emu.bus,
                &mut emu.cpu,
                0,
                &mut emu.deliveries,
                &mut emu.delivery_counts,
                &mut emu.delivery_dropped,
            )
            .unwrap(),
            0
        );
        assert!(emu.bus.board.time_mut().unwrap().idle_window().is_some());
        emu.bus.board.peer_mut().unwrap().frame_source(0);

        assert_eq!(emu.run_fast(16), 1, "the unmask ends the batch");
        assert_eq!(emu.cpu.pc, pc + 4);
        emu.idle_spins.insert(pc + 4);
        assert_eq!(
            emu.advance_idle(pc + 4, 16),
            0,
            "idle must offer the frame too"
        );
        emu.step_chunk(1);
        assert_eq!(emu.cpu.pc, handler);
        assert_eq!(emu.bus.board.peer().unwrap().frames_delivered, 1);
    }

    /// Code in DDR (outside MAIN), written at run time and rewritten by the
    /// guest itself, runs under `step_once` and under the batched `run_fast`
    /// to the same machine; a PC outside RAM still stops with
    /// `UnsupportedGuestPc`.
    #[test]
    fn code_in_ddr_runs_and_sees_its_own_writes() {
        let Ok(syx) = std::fs::read("../../../firmware/Digitakt_II_OS1.17.syx") else {
            return;
        };
        let base = 0x47e8_b000u32;
        let routine = base + 0x40;
        let mut code: Vec<u8> = Vec::new();
        let w16 = |c: &mut Vec<u8>, v: u16| c.extend_from_slice(&v.to_be_bytes());
        let w32 = |c: &mut Vec<u8>, v: u32| c.extend_from_slice(&v.to_be_bytes());
        w16(&mut code, 0x207c); // movea.l #routine,A0
        w32(&mut code, routine);
        w16(&mut code, 0x4eb9); // jsr routine
        w32(&mut code, routine);
        w16(&mut code, 0x2601); // move.l D1,D3
        w16(&mut code, 0x30bc); // move.w #moveq #2,D1,(A0)
        w16(&mut code, 0x7202);
        w16(&mut code, 0x4eb9); // jsr routine (patched by the guest)
        w32(&mut code, routine);
        w16(&mut code, 0x60fe); // bra.s *
        let mut emus = Vec::new();
        for fast in [false, true] {
            let mut emu = Emulator::new(&syx, None).unwrap();
            emu.bus.board.map_zeroed_ram_page(base & !0xf_ffff).unwrap();
            for (i, b) in code.iter().enumerate() {
                emu.bus
                    .board
                    .write_guest(base + i as u32, 1, u32::from(*b))
                    .unwrap();
            }
            for (i, b) in [0x72u8, 0x01, 0x4e, 0x75].iter().enumerate() {
                emu.bus
                    .board
                    .write_guest(routine + i as u32, 1, u32::from(*b))
                    .unwrap();
            }
            emu.cpu.pc = base;
            emu.cpu.sr = 0x2700;
            emu.cpu.a[7] = base + 0x800;
            emu.rebuild_watch();
            if fast {
                emu.step_chunk(60);
            } else {
                for _ in 0..60 {
                    emu.step_once();
                }
            }
            assert_eq!(emu.error, None);
            assert_eq!(emu.cpu.d[3], 1, "first call ran the original routine");
            assert_eq!(emu.cpu.d[1], 2, "second call ran the rewritten routine");
            assert_eq!(emu.cpu.pc, base + 0x18);
            emus.push(emu);
        }
        assert_eq!(emus[0].cpu, emus[1].cpu);
        let mut off = Emulator::new(&syx, None).unwrap();
        off.cpu.pc = 0xfc00_0000;
        off.step_once();
        assert_eq!(off.error.as_deref(), Some("UnsupportedGuestPc(0xfc000000)"));
    }

    #[test]
    fn idle_advance_matches_reference_cpu_and_guest_clock() {
        let Ok(syx) = std::fs::read("../../../firmware/Digitakt_II_OS1.17.syx") else {
            return;
        };
        let mut slow = Emulator::new(&syx, None).unwrap();
        let mut fast = Emulator::new(&syx, None).unwrap();
        let pc = MAIN_LOAD + 0x100;
        for emu in [&mut slow, &mut fast] {
            emu.cpu.pc = pc;
            emu.bus.board.write16(pc, 0x60fe).unwrap();
            emu.idle_spins.insert(pc);
            emu.rebuild_watch();
        }
        for _ in 0..400 {
            slow.step_once();
        }
        fast.step_chunk(400);
        assert_eq!(fast.error, None);
        assert_eq!(fast.cpu, slow.cpu);
        assert_eq!(fast.idle_passes, slow.idle_passes);
        assert_eq!(fast.oracle_ticks(), slow.oracle_ticks());
        assert_eq!(fast.interpreted_instructions, 1);
        assert_eq!(fast.idle_fast_forwarded_instructions, 399);
        assert_eq!(fast.bus.current_icount, slow.bus.current_icount);
    }

    /// The counting idle loop (`addq.l #1,(counter).l; bra.s`) placed in DDR at
    /// run time is learned from the PC and fast-forwarded to the machine the
    /// one-instruction loop reaches: CPU (flags included), counter, guest clock.
    #[test]
    fn counting_idle_loop_matches_reference() {
        let Ok(syx) = std::fs::read("../../../firmware/Digitakt_II_OS1.17.syx") else {
            return;
        };
        let base = 0x47e8_b000u32;
        let counter = base + 0x100;
        let mut code = vec![0x52, 0xb9];
        code.extend_from_slice(&counter.to_be_bytes());
        code.extend_from_slice(&[0x60, 0xf8]);
        for start in [base, base + 6] {
            for init in [0u32, 0xffff_fff0, 0x7fff_ffe0] {
                let mut emus = Vec::new();
                for fast in [false, true] {
                    let mut emu = Emulator::new(&syx, None).unwrap();
                    emu.bus.board.map_zeroed_ram_page(base & !0xf_ffff).unwrap();
                    for (i, b) in code.iter().enumerate() {
                        emu.bus
                            .board
                            .write_guest(base + i as u32, 1, u32::from(*b))
                            .unwrap();
                    }
                    emu.bus.board.write_guest(counter, 4, init).unwrap();
                    emu.cpu.pc = start;
                    emu.cpu.sr = 0x2700;
                    emu.cpu.a[7] = base + 0x800;
                    emu.rebuild_watch();
                    if fast {
                        emu.step_chunk(401);
                    } else {
                        for _ in 0..401 {
                            emu.step_once();
                        }
                    }
                    assert_eq!(emu.error, None);
                    emus.push(emu);
                }
                let (slow_part, fast_part) = emus.split_at_mut(1);
                let (slow, fast) = (&mut slow_part[0], &mut fast_part[0]);
                assert!(fast.idle_fast_forwarded_instructions >= 390);
                assert_eq!(fast.cpu, slow.cpu);
                let (mut a, mut b) = ([0u8; 4], [0u8; 4]);
                assert!(fast.bus.board.ram_peek(counter, &mut a));
                assert!(slow.bus.board.ram_peek(counter, &mut b));
                assert_eq!(a, b);
                assert_ne!(u32::from_be_bytes(a), init);
                assert_eq!(fast.oracle_ticks(), slow.oracle_ticks());
                assert_eq!(fast.bus.current_icount, slow.bus.current_icount);
                assert_eq!(fast.idle_passes, slow.idle_passes);
            }
        }
    }

    /// `step_chunk` (batched `run_fast`) must leave exactly the machine the
    /// one-instruction `step_once` loop leaves, across cold-boot code with
    /// reset RAM clears, timers and MMIO.
    #[test]
    fn batched_chunks_match_single_steps_from_cold_boot() {
        let Ok(syx) = std::fs::read("../../../firmware/Digitakt_II_OS1.17.syx") else {
            return;
        };
        let mut slow = Emulator::new(&syx, None).unwrap();
        let mut fast = Emulator::new(&syx, None).unwrap();
        let mut done = 0u64;
        let chunks = [1u32, 7, 1000].into_iter().chain([250_000; 24]);
        for chunk in chunks {
            let before = slow.cpu.icount;
            fast.step_chunk(chunk);
            // Reference: single steps with the same analytic idle/RAM-clear
            // steps `step_chunk` applies, but never the batched loop.
            let mut iterations = 0;
            while iterations < chunk && slow.error.is_none() {
                if ACCELERATE_RAM_CLEAR
                    && slow
                        .ram_clear
                        .as_ref()
                        .is_some_and(|clear| slow.cpu.pc == clear.loop_pc)
                {
                    let count = slow.advance_ram_clear(chunk - iterations);
                    if count != 0 {
                        iterations += count;
                        continue;
                    }
                }
                let previous_pc = slow.cpu.pc;
                slow.step_once();
                iterations += 1;
                iterations += slow.advance_idle(previous_pc, chunk - iterations);
            }
            slow.refresh_frame();
            done += slow.cpu.icount - before;
            assert_eq!(fast.error, slow.error);
            assert_eq!(fast.cpu, slow.cpu, "after {done} instructions");
            assert_eq!(fast.oracle_ticks(), slow.oracle_ticks());
            assert_eq!(fast.interpreted_instructions, slow.interpreted_instructions);
            assert_eq!(
                fast.state_digest().unwrap(),
                slow.state_digest().unwrap(),
                "after {done} instructions"
            );
        }
        assert!(done > 5_000_000);
    }

    #[test]
    fn intro_callback_boundary_captures_black_and_bulk_draws_with_stack_guards() {
        let mut board = Board::new(
            Card::default(),
            Default::default(),
            CompletionPolicy::Oracle,
        );
        let bmp = 0x4020_0000;
        let base = 0x4030_0000;
        let sp = 0x4020_0100;
        for page in [bmp, base] {
            board.map_zeroed_ram_page(page).unwrap();
        }
        for (offset, value) in [(4, 128), (8, 64), (12, 2), (16, base)] {
            board.write32(bmp + offset, value).unwrap();
        }
        board.write32(sp, 0).unwrap();
        board.write32(sp + 4, 3).unwrap();
        board.write32(sp + 8, bmp).unwrap();
        let mut tracker = IntroFrameTracker::default();
        for black in [false, true] {
            board
                .write32(base, if black { 0 } else { 0x8000_0000 })
                .unwrap();
            assert!(tracker.observe_callback_return(&mut board, sp));
            let frame = tracker.latest.as_ref().unwrap();
            assert_eq!(panel_pixel(frame, 0, 0), !black);
            assert!(tracker.pending.is_none());
        }
        let black = tracker.latest.clone();
        for (offset, invalid, valid) in [(0, 3, 0), (4, 0, 3), (8, 0, bmp)] {
            board.write32(sp + offset, invalid).unwrap();
            assert!(!tracker.observe_callback_return(&mut board, sp));
            assert_eq!(tracker.latest, black);
            board.write32(sp + offset, valid).unwrap();
        }
        board.write32(bmp + 4, 127).unwrap();
        assert!(!tracker.observe_callback_return(&mut board, sp));
        assert!(!tracker.observe_callback_return(&mut board, 0xffff_fff8));
        assert!(!tracker.observe_callback_return(&mut board, 0xfc00_0000));
        assert_eq!(tracker.latest, black);
    }

    #[test]
    fn intro_bitmap_layout_matches_panel_layout() {
        let card = Card::default();
        let mut board = Board::new(card, Default::default(), CompletionPolicy::Oracle);
        for page in [0x4020_0000, 0x4030_0000] {
            board.map_zeroed_ram_page(page).unwrap();
        }
        board.write32(0x4020_0004, 128).unwrap();
        board.write32(0x4020_0008, 64).unwrap();
        board.write32(0x4020_000c, 2).unwrap();
        board.write32(0x4020_0010, 0x4030_0000).unwrap();
        board.write32(0x4030_0000, 0x8000_0000).unwrap();
        board.write32(0x4030_0004, 1).unwrap();
        let raw = decode_intro_bitmap(&mut board, 0x4020_0000).unwrap();
        assert!(panel_pixel(&raw, 0, 0));
        assert!(panel_pixel(&raw, 0, 63));
        assert!(!panel_pixel(&raw, 1, 0));
    }

    #[test]
    fn known_fixture_constructs_without_running_guest_code() {
        for name in dsp_firmware_files() {
            let path = format!("../../../firmware/{name}");
            let Ok(syx) = std::fs::read(&path) else {
                eprintln!("SKIP unavailable fixture {path}");
                continue;
            };
            let runtime = Emulator::new(&syx, None).unwrap();
            assert_eq!(runtime.cpu.icount, 0);
            assert_eq!(runtime.input_packets.len(), 0);
            assert!(runtime.intro_callback_return >= MAIN_LOAD);
        }
    }

    #[test]
    fn initial_panel_packets_are_real_transitions_queued_before_guest_execution() {
        let Ok(syx) = std::fs::read("../../../firmware/Digitakt_II_OS1.17.syx") else {
            return;
        };
        let mut runtime = Emulator::new(&syx, None).unwrap();
        runtime.button(19, false).unwrap();
        assert!(
            runtime.input_packets.is_empty(),
            "initial release is a no-op, not receipt evidence"
        );
        runtime.button(21, true).unwrap();
        runtime.button(21, false).unwrap();
        assert_eq!(runtime.input_packets, [0x22, 0x10, 0x22, 0]);
        assert_eq!(runtime.held_masks[2], 0);
        assert_eq!(runtime.cpu.icount, 0);
    }

    #[test]
    fn panel_packets_keep_chords_split_signed_turns_and_reserve_capacity() {
        let Ok(syx) = std::fs::read("../../../firmware/Digitakt_II_OS1.17.syx") else {
            return;
        };
        let mut runtime = Emulator::new(&syx, None).unwrap();
        runtime.button(1, true).unwrap();
        runtime.button(1, true).unwrap();
        runtime.button(2, true).unwrap();
        runtime.turn(1, 130).unwrap();
        assert_eq!(
            runtime.input_packets,
            [0x20, 1, 0x20, 3, 0x30, 127, 0x30, 3]
        );
        runtime.input_packets = VecDeque::from(vec![0; 1024]);
        assert!(runtime.button(3, true).is_err());
        assert_eq!(runtime.held_masks[0], 3);

        let before = runtime.input_packets.clone();
        assert!(runtime.turn(1, i32::MIN).is_err());
        assert_eq!(runtime.input_packets, before);
        assert!(runtime.turn(1, i32::MAX).is_err());
        assert_eq!(runtime.input_packets, before);
    }
}

/// `DIGI_PANEL_TX_LOG=<path>`: append one line `<icount> <hex bytes>` per UART8 drain
/// (front-panel LED stream), and `<icount> @button <code> <d|u>` when a panel button is injected.
/// The path is read once; unset costs one atomic load per drain.
fn panel_tx_write(icount: u64, text: &str) {
    use std::io::Write;
    use std::sync::{Mutex, OnceLock};
    static SINK: OnceLock<Option<Mutex<std::io::BufWriter<std::fs::File>>>> = OnceLock::new();
    let sink = SINK.get_or_init(|| {
        let path = std::env::var_os("DIGI_PANEL_TX_LOG")?;
        std::fs::File::create(path)
            .ok()
            .map(|f| Mutex::new(std::io::BufWriter::new(f)))
    });
    if let Some(sink) = sink {
        let mut w = sink.lock().unwrap();
        let _ = writeln!(w, "{icount} {text}");
        let _ = w.flush();
    }
}

fn panel_tx_log(icount: u64, bytes: &[u8]) {
    let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    panel_tx_write(icount, &hex);
}

/// The RAM ranges a DNFW area (dn2_firmware_explore's `src/dnfw/patch/area.py`)
/// declares as code: `[load, load + image length)` of each `CODE` chunk. The
/// area is the last word-aligned `'DNFW'` in MAIN whose length fits; its chunk
/// directory is `id, offset, length` per chunk (big-endian u32), and a `CODE`
/// chunk starts with its load address and image length. `None` when MAIN has
/// no such area; `Some(empty)` when it has one with no `CODE` chunk.
fn dnfw_code_ranges(main: &[u8]) -> Option<Vec<(u32, u32)>> {
    let be32 = |at: usize| -> Option<u32> {
        main.get(at..at.checked_add(4)?)
            .map(|b| u32::from_be_bytes([b[0], b[1], b[2], b[3]]))
    };
    let start = (0..main.len().saturating_sub(12))
        .step_by(4)
        .rev()
        .find(|&at| {
            &main[at..at + 4] == b"DNFW"
                && be32(at + 4).is_some_and(|total| {
                    total >= 12 && at.saturating_add(total as usize) <= main.len()
                })
        })?;
    let end = start + be32(start + 4)? as usize;
    let count = be32(start + 8)? as usize;
    let mut ranges = Vec::new();
    for k in 0..count.min(256) {
        let entry = start + 12 + 12 * k;
        if entry + 12 > end {
            break;
        }
        let (Some(offset), Some(length)) = (be32(entry + 4), be32(entry + 8)) else {
            break;
        };
        if &main[entry..entry + 4] != b"CODE" || length < 16 {
            continue;
        }
        let chunk = start.saturating_add(offset as usize);
        if chunk.saturating_add(16) > end {
            continue;
        }
        if let (Some(load), Some(image)) = (be32(chunk), be32(chunk + 4)) {
            ranges.push((load, load.saturating_add(image)));
        }
    }
    Some(ranges)
}

#[cfg(test)]
mod dnfw_area_tests {
    use super::dnfw_code_ranges;

    /// An area as `src/dnfw/patch/area.py` builds it.
    fn area(chunks: &[(&[u8; 4], Vec<u8>)]) -> Vec<u8> {
        let head = 12 + 12 * chunks.len();
        let (mut directory, mut body) = (Vec::new(), Vec::new());
        for (id, data) in chunks {
            directory.extend_from_slice(*id);
            directory.extend_from_slice(&((head + body.len()) as u32).to_be_bytes());
            directory.extend_from_slice(&(data.len() as u32).to_be_bytes());
            body.extend_from_slice(data);
            body.resize(body.len().next_multiple_of(4), 0);
        }
        let mut out = b"DNFW".to_vec();
        out.extend_from_slice(&((head + body.len()) as u32).to_be_bytes());
        out.extend_from_slice(&(chunks.len() as u32).to_be_bytes());
        out.extend(directory);
        out.extend(body);
        out
    }

    fn code(load: u32, image: u32) -> Vec<u8> {
        let mut out = Vec::new();
        for word in [load, image, 0, 0] {
            out.extend_from_slice(&word.to_be_bytes());
        }
        out.resize(16 + image as usize, 0x4e);
        out
    }

    #[test]
    fn code_chunks_are_the_ranges_and_data_chunks_are_not() {
        let mut main = vec![0u8; 64];
        main.extend(area(&[
            (b"BOOT", vec![1; 10]),
            (b"CODE", code(0x4670_c000, 0x40)),
            (b"CODE", code(0x4680_0000, 0x10)),
        ]));
        assert_eq!(
            dnfw_code_ranges(&main),
            Some(vec![(0x4670_c000, 0x4670_c040), (0x4680_0000, 0x4680_0010)])
        );
    }

    #[test]
    fn no_area_and_an_area_without_code_differ() {
        assert_eq!(dnfw_code_ranges(&[0u8; 64]), None);
        let mut main = vec![0u8; 8];
        main.extend(area(&[(b"BOOT", vec![1; 4])]));
        assert_eq!(dnfw_code_ranges(&main), Some(Vec::new()));
    }

    #[test]
    fn an_area_that_claims_more_than_main_holds_is_not_one() {
        let mut main = vec![0u8; 8];
        let mut bad = area(&[(b"CODE", code(0x4670_c000, 0x40))]);
        bad[4..8].copy_from_slice(&0x1000u32.to_be_bytes());
        main.extend(bad);
        assert_eq!(dnfw_code_ranges(&main), None);
    }
}
