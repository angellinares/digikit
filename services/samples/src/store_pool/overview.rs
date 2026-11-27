//! A bounded min/max overview of the frames written to the SampleStore. Both channels of a stereo frame count, as on the SHARC backing; the extrema include zero.

const BINS: usize = 512;

pub(super) struct Overview {
    token: u32,
    frames: u32,
    width: u32,
    bins: [[i16; 2]; BINS],
}

impl Overview {
    pub(super) const fn new() -> Self {
        Self {
            token: 0,
            frames: 0,
            width: 1,
            bins: [[0; 2]; BINS],
        }
    }

    pub(super) fn begin(&mut self, token: u32, frames: u32) {
        self.token = token;
        self.frames = frames;
        self.width = frames.div_ceil(BINS as u32).max(1);
        self.bins.fill([0; 2]);
    }

    /// `pcm` is the interleaved PCM16 of `channels` channels from frame `first`.
    pub(super) fn feed(&mut self, first: u32, pcm: &[i16], channels: usize) {
        let mut col = first / self.width;
        let mut left = self.width - first % self.width;
        for frame in pcm.chunks_exact(channels) {
            let pair = &mut self.bins[col as usize];
            for &value in frame {
                pair[0] = pair[0].min(value);
                pair[1] = pair[1].max(value);
            }
            left -= 1;
            if left == 0 {
                col += 1;
                left = self.width;
            }
        }
    }

    pub(super) fn bins(&self, token: u32) -> Option<&[[i16; 2]]> {
        if token == 0 || token != self.token || self.frames == 0 {
            return None;
        }
        Some(&self.bins[..self.frames.div_ceil(self.width) as usize])
    }
}

#[cfg(test)]
mod tests;
