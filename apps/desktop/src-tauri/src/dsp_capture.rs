//! Capture one audition at a time. The worker owns the CPAL stream and the
//! emulator capture file until the caller finishes, cancels, or times out.

use std::fs::File;
use std::io::Read;
use std::sync::{Mutex, mpsc};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use cpal::traits::StreamTrait;
use digi_control::Handle;
use dkaudio::{LIMIT, RATE, Recorder, exact_device, open_input, stereo_config};
use serde::Deserialize;
use serde_json::{Value, json};
use tauri::State;
use tauri::async_runtime::{Sender, channel};
use tauri::ipc::Response;
use tempfile::TempDir;

use crate::call_method;

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub(crate) enum Source {
    Emulator { session: u64 },
    Usb { input: String },
}

type Reply<T> = Sender<Result<T, String>>;

enum Command {
    Start(Source, Reply<u64>),
    Finish(u64, bool, Reply<Vec<u8>>),
    Exit,
}

pub(crate) struct DspCapture {
    send: mpsc::Sender<Command>,
    join: Mutex<Option<JoinHandle<()>>>,
}

impl DspCapture {
    pub(crate) fn new(handle: Handle) -> std::io::Result<Self> {
        let (send, receive) = mpsc::channel();
        let join = thread::Builder::new()
            .name("dsp-capture".into())
            .spawn(move || run(receive, handle))?;
        Ok(Self {
            send,
            join: Mutex::new(Some(join)),
        })
    }

    async fn request<T>(&self, command: impl FnOnce(Reply<T>) -> Command) -> Result<T, String> {
        let (reply, mut receive) = channel(1);
        let stopped = || "DSP capture worker stopped".to_owned();
        self.send.send(command(reply)).map_err(|_| stopped())?;
        receive.recv().await.ok_or_else(stopped)?
    }

    pub(crate) fn shutdown(&self) {
        if let Some(join) = self.join.lock().unwrap().take() {
            let _ = self.send.send(Command::Exit);
            let _ = join.join();
        }
    }
}

impl Drop for DspCapture {
    fn drop(&mut self) {
        self.shutdown();
    }
}

struct Active {
    id: u64,
    deadline: Instant,
    capture: Capture,
}

fn run(receive: mpsc::Receiver<Command>, handle: Handle) {
    let mut active: Option<Active> = None;
    let mut next_id = 1;
    let mut timed_out = None;
    loop {
        if active
            .as_ref()
            .is_some_and(|a| Instant::now() >= a.deadline)
        {
            let expired = active.take().unwrap();
            timed_out = Some(expired.id);
            let _ = expired.capture.finish(true);
        }
        let command = match &active {
            Some(a) => receive.recv_timeout(a.deadline.saturating_duration_since(Instant::now())),
            None => receive
                .recv()
                .map_err(|_| mpsc::RecvTimeoutError::Disconnected),
        };
        match command {
            Ok(Command::Start(source, reply)) => {
                if active.is_some() {
                    let _ = reply.try_send(Err("A DSP capture is already running.".into()));
                    continue;
                }
                match Capture::start(source, &handle) {
                    Ok(capture) => {
                        let id = next_id;
                        next_id += 1;
                        let deadline = Instant::now() + LIMIT;
                        if reply.try_send(Ok(id)).is_ok() {
                            active = Some(Active {
                                id,
                                deadline,
                                capture,
                            });
                        } else {
                            let _ = capture.finish(true);
                        }
                    }
                    Err(error) => {
                        let _ = reply.try_send(Err(error));
                    }
                }
            }
            Ok(Command::Finish(id, cancel, reply)) => {
                let result = if active.as_ref().is_some_and(|a| a.id == id) {
                    active.take().unwrap().capture.finish(cancel)
                } else if timed_out == Some(id) {
                    Err("DSP capture timed out.".into())
                } else {
                    Err("DSP capture is no longer active.".into())
                };
                let _ = reply.try_send(result);
            }
            Ok(Command::Exit) | Err(mpsc::RecvTimeoutError::Disconnected) => {
                if let Some(a) = active {
                    let _ = a.capture.finish(true);
                }
                return;
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
        }
    }
}

enum Capture {
    Emulator(EmulatorCapture),
    Usb(UsbCapture),
}

impl Capture {
    fn start(source: Source, handle: &Handle) -> Result<Self, String> {
        match source {
            Source::Emulator { session } => {
                EmulatorCapture::start(handle, session).map(Self::Emulator)
            }
            Source::Usb { input } => UsbCapture::start(&input).map(Self::Usb),
        }
    }

    fn finish(self, cancel: bool) -> Result<Vec<u8>, String> {
        match self {
            Self::Emulator(capture) => capture.finish(cancel),
            Self::Usb(capture) => capture.finish(cancel),
        }
    }
}

struct EmulatorCapture {
    handle: Handle,
    session: u64,
    _dir: TempDir,
    path: String,
}

impl EmulatorCapture {
    fn start(handle: &Handle, session: u64) -> Result<Self, String> {
        let report = call_method(handle, "audio.report", None, Some(session))?;
        let audio = &report["audio"];
        if audio.is_null() {
            return Err("The emulator has no DSP audio session.".into());
        }
        if !audio["pcm_capture_path"].is_null() {
            return Err("An emulator PCM capture is already running.".into());
        }
        let mut builder = tempfile::Builder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            builder.permissions(std::fs::Permissions::from_mode(0o700));
        }
        let dir = builder
            .prefix("digikit-dsp-")
            .tempdir()
            .map_err(|e| e.to_string())?;
        let path = dir.path().join("master.f32le");
        let path = path
            .to_str()
            .ok_or("Invalid emulator PCM capture path.")?
            .to_owned();
        call_method(
            handle,
            "pcm.tap",
            Some(json!({"action": "capture", "path": path})),
            Some(session),
        )?;
        Ok(Self {
            handle: handle.clone(),
            session,
            _dir: dir,
            path,
        })
    }

    fn call(&self, method: &str, params: Option<Value>) -> Result<Value, String> {
        call_method(&self.handle, method, params, Some(self.session))
    }

    fn finish(self, cancel: bool) -> Result<Vec<u8>, String> {
        let report = self.call("audio.report", None)?;
        let audio = &report["audio"];
        if audio["pcm_capture_path"].as_str() != Some(&self.path) {
            return Err("The emulator PCM capture was interrupted.".into());
        }
        self.call("pcm.tap", Some(json!({"action": "capture_stop"})))?;
        if cancel {
            return Ok(Vec::new());
        }
        if let Some(error) = audio["pcm_capture_error"].as_str() {
            return Err(error.to_owned());
        }
        let sample_count = audio["pcm_capture_count"].as_u64().unwrap_or(0);
        let max_bytes = LIMIT.as_secs() * u64::from(RATE) * 8;
        let mut bytes = Vec::new();
        File::open(&self.path)
            .and_then(|file| file.take(max_bytes + 1).read_to_end(&mut bytes))
            .map_err(|e| format!("Read emulator PCM: {e}"))?;
        let length = bytes.len() as u64;
        if length == 0 || length % 8 != 0 || length / 4 < sample_count || length > max_bytes {
            return Err("The emulator returned incomplete or oversized stereo PCM.".into());
        }
        Ok(bytes)
    }
}

struct UsbCapture {
    stream: cpal::Stream,
    recorder: Recorder,
    started: Instant,
}

impl UsbCapture {
    fn start(input: &str) -> Result<Self, String> {
        let id = input
            .parse::<cpal::DeviceId>()
            .map_err(|e| format!("Invalid audio input ID: {e}"))?;
        let device = exact_device(&cpal::default_host(), &id)?;
        let supported = stereo_config(&device, true, Some(RATE))?;
        #[cfg(target_os = "macos")]
        crate::remote_audio::check_input_permission()?;

        let recorder = Recorder::new();
        let (tx, ready) = mpsc::sync_channel(1);
        let stream = open_input(&device, supported, recorder.sink(tx), recorder.errors())?;
        let started = Instant::now();
        stream
            .play()
            .map_err(|e| format!("Start audio input: {e}"))?;
        ready
            .recv_timeout(Duration::from_secs(3))
            .map_err(|_| "The audio input did not deliver PCM.")?;
        Ok(Self {
            stream,
            recorder,
            started,
        })
    }

    fn finish(self, cancel: bool) -> Result<Vec<u8>, String> {
        let elapsed = self.started.elapsed();
        self.stream
            .pause()
            .map_err(|e| format!("Stop audio input: {e}"))?;
        drop(self.stream);
        if cancel {
            return Ok(Vec::new());
        }
        self.recorder.finish_bytes(elapsed)
    }
}

#[tauri::command]
pub(crate) async fn dsp_capture_start(
    state: State<'_, DspCapture>,
    source: Source,
) -> Result<u64, String> {
    state.request(|reply| Command::Start(source, reply)).await
}

#[tauri::command]
pub(crate) async fn dsp_capture_finish(
    state: State<'_, DspCapture>,
    id: u64,
    cancel: bool,
) -> Result<Response, String> {
    state
        .request(|reply| Command::Finish(id, cancel, reply))
        .await
        .map(Response::new)
}
