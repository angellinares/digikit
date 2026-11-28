//! Native input device selection, CPAL stream setup and PCM capture.

mod capture;
mod device;
mod input;

pub use capture::{LIMIT, RATE, Recorder};
pub use device::{AudioInput, exact_device, inputs, stereo_config};
pub use input::{InputSink, open_input};
