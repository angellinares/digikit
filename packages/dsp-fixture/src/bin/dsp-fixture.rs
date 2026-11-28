//! JSON-lines front of the prepared target fixtures. Request `{"id":N,"method":M,"params":{...}}` on stdin, reply
//! `{"id":N,"ok":V}` or `{"id":N,"error":"text"}` on stdout. Requests run concurrently, so replies may arrive out of
//! order and `release` can interrupt a long `open`. Logs go to stderr. SIGTERM releases everything and exits 0 at once; stdin EOF first waits (at most 30 s) for the requests in flight,
//! so their replies are written, then releases everything and exits 0.
use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use dsp_fixture::{Fixtures, handle_request};
use serde_json::{Value, json};

type Out = Arc<Mutex<std::io::Stdout>>;
/// The count of requests being served, with a signal for when it drops.
type InFlight = Arc<(Mutex<usize>, Condvar)>;

const DRAIN_LIMIT: Duration = Duration::from_secs(30);

/// Wait until no request is in flight, or until `limit` has passed.
fn drain(in_flight: &InFlight, limit: Duration) {
    let (count, signal) = &**in_flight;
    let deadline = Instant::now() + limit;
    let mut count = count.lock().unwrap_or_else(|e| e.into_inner());
    while *count > 0 {
        let Some(left) = deadline.checked_duration_since(Instant::now()) else {
            return;
        };
        count = match signal.wait_timeout(count, left) {
            Ok((count, _)) => count,
            Err(e) => e.into_inner().0,
        };
    }
}

/// Counts a request out of flight when it drops, after its reply is written.
struct Done(InFlight);

impl Drop for Done {
    fn drop(&mut self) {
        *self.0.0.lock().unwrap_or_else(|e| e.into_inner()) -= 1;
        self.0.1.notify_all();
    }
}

fn reply(out: &Out, value: &Value) {
    let mut line = value.to_string();
    line.push('\n');
    if let Ok(mut out) = out.lock() {
        let _ = out.write_all(line.as_bytes()).and_then(|()| out.flush());
    }
}

fn serve(fixtures: &Fixtures, out: &Out, in_flight: &InFlight, line: &str) {
    let request: Value = match serde_json::from_str(line) {
        Ok(request) => request,
        Err(e) => {
            reply(
                out,
                &json!({"id": null, "error": format!("Invalid request: {e}")}),
            );
            return;
        }
    };
    let id = request["id"].clone();
    let method = request["method"].as_str().unwrap_or_default().to_owned();
    let params = request.get("params").cloned().unwrap_or_else(|| json!({}));
    let fixtures = fixtures.clone();
    let out = Arc::clone(out);
    let in_flight = Arc::clone(in_flight);
    *in_flight.0.lock().unwrap_or_else(|e| e.into_inner()) += 1;
    std::thread::spawn(move || {
        let _done = Done(in_flight);
        // A panicking handler still answers, so the caller never waits for a reply that cannot come.
        let handled = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            handle_request(&fixtures, &method, &params)
        }));
        let value = match handled {
            Ok(Ok(ok)) => json!({"id": id, "ok": ok}),
            Ok(Err(error)) => json!({"id": id, "error": error}),
            Err(_) => {
                json!({"id": id, "error": format!("The fixture binary failed while serving {method}.")})
            }
        };
        reply(&out, &value);
    });
}

#[cfg(unix)]
fn on_sigterm(fixtures: Fixtures) {
    use std::sync::atomic::{AtomicI32, Ordering};
    static WRITE_FD: AtomicI32 = AtomicI32::new(-1);
    extern "C" fn handler(_: libc::c_int) {
        let fd = WRITE_FD.load(Ordering::Relaxed);
        // SAFETY: write(2) is async-signal-safe and the descriptor stays open.
        unsafe { libc::write(fd, [1u8].as_ptr().cast(), 1) };
    }
    let mut fds = [0; 2];
    // SAFETY: plain pipe and signal setup before any request runs.
    unsafe {
        if libc::pipe(fds.as_mut_ptr()) != 0 {
            return;
        }
        WRITE_FD.store(fds[1], Ordering::Relaxed);
        libc::signal(libc::SIGTERM, handler as *const () as libc::sighandler_t);
    }
    std::thread::spawn(move || {
        let mut byte = [0u8; 1];
        // SAFETY: reads one byte from the pipe this function created.
        while unsafe { libc::read(fds[0], byte.as_mut_ptr().cast(), 1) } < 0 {}
        eprintln!("dsp-fixture: SIGTERM, releasing");
        fixtures.shutdown();
        std::process::exit(0);
    });
}

fn main() {
    let mut root = None;
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--root" => match args.next() {
                Some(path) => root = Some(PathBuf::from(path)),
                None => {
                    eprintln!("dsp-fixture: --root needs a path");
                    std::process::exit(2);
                }
            },
            other => {
                eprintln!(
                    "dsp-fixture: unknown argument {other}\nusage: dsp-fixture [--root PATH]"
                );
                std::process::exit(2);
            }
        }
    }
    let fixtures = Fixtures::with_root(root);
    #[cfg(unix)]
    on_sigterm(fixtures.clone());
    let out: Out = Arc::new(Mutex::new(std::io::stdout()));
    let in_flight: InFlight = Arc::default();
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        if !line.trim().is_empty() {
            serve(&fixtures, &out, &in_flight, &line);
        }
    }
    eprintln!("dsp-fixture: stdin closed, finishing requests in flight");
    drain(&in_flight, DRAIN_LIMIT);
    eprintln!("dsp-fixture: releasing");
    fixtures.shutdown();
    std::process::exit(0);
}
