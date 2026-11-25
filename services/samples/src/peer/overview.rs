//! A bounded min/max overview of the mono frames sent to the peer.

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

    pub(super) fn feed(&mut self, first: u32, pcm: &[u8]) {
        let mut col = first / self.width;
        let mut left = self.width - first % self.width;
        for bytes in pcm.chunks_exact(2) {
            let value = i16::from_be_bytes([bytes[0], bytes[1]]);
            let pair = &mut self.bins[col as usize];
            pair[0] = pair[0].min(value);
            pair[1] = pair[1].max(value);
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
