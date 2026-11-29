//! Python's integer-seeded Mersenne Twister used by the rig's test signals.

const N: usize = 624;
const M: usize = 397;

pub(super) struct PyRandom {
    state: [u32; N],
    index: usize,
}

impl PyRandom {
    pub(super) fn new(seed: u64) -> Self {
        let mut state = [0_u32; N];
        state[0] = 19650218;
        for i in 1..N {
            let prev = state[i - 1];
            state[i] = (prev ^ (prev >> 30))
                .wrapping_mul(1812433253)
                .wrapping_add(i as u32);
        }

        let words = [seed as u32, (seed >> 32) as u32];
        let key = if words[1] == 0 {
            &words[..1]
        } else {
            &words[..]
        };
        let mut i = 1;
        for j in (0..key.len()).cycle().take(N) {
            let prev = state[i - 1];
            state[i] = (state[i] ^ (prev ^ (prev >> 30)).wrapping_mul(1664525))
                .wrapping_add(key[j])
                .wrapping_add(j as u32);
            i = Self::advance(&mut state, i);
        }
        for _ in 0..N - 1 {
            let prev = state[i - 1];
            state[i] =
                (state[i] ^ (prev ^ (prev >> 30)).wrapping_mul(1566083941)).wrapping_sub(i as u32);
            i = Self::advance(&mut state, i);
        }
        state[0] = 0x80000000;
        Self { state, index: N }
    }

    fn advance(state: &mut [u32; N], i: usize) -> usize {
        if i == N - 1 {
            state[0] = state[N - 1];
            1
        } else {
            i + 1
        }
    }

    fn next(&mut self) -> u32 {
        if self.index == N {
            for i in 0..N {
                let y = (self.state[i] & 0x80000000) | (self.state[(i + 1) % N] & 0x7fffffff);
                let mask = if y & 1 != 0 { 0x9908b0df } else { 0 };
                self.state[i] = self.state[(i + M) % N] ^ (y >> 1) ^ mask;
            }
            self.index = 0;
        }
        let mut y = self.state[self.index];
        self.index += 1;
        y ^= y >> 11;
        y ^= (y << 7) & 0x9d2c5680;
        y ^= (y << 15) & 0xefc60000;
        y ^ (y >> 18)
    }

    pub(super) fn random(&mut self) -> f64 {
        let a = u64::from(self.next() >> 5);
        let b = u64::from(self.next() >> 6);
        ((a << 26) + b) as f64 / 9_007_199_254_740_992.0
    }

    pub(super) fn rand_below(&mut self, limit: u32) -> u32 {
        let shift = limit.leading_zeros();
        loop {
            let value = self.next() >> shift;
            if value < limit {
                return value;
            }
        }
    }

    pub(super) fn choice<const N: usize>(&mut self, items: [u32; N]) -> u32 {
        items[self.rand_below(N as u32) as usize]
    }

    pub(super) fn sign(&mut self) -> f64 {
        if self.rand_below(2) == 0 { -1.0 } else { 1.0 }
    }
}
