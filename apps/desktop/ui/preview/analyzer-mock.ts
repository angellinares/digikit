// Distinct pitches make a stale frame after a target switch visible in the preview.
import type { AnalyzerHost } from '@digi/workbench-core/host/host.ts';

export function createPreviewAnalyzer(): AnalyzerHost {
  const rate = 48000;
  let token = 0;
  let pitch = 0;
  let offset = 0;
  return {
    async open(source) {
      pitch = source === 'remote' ? 880 : 440;
      offset = 0;
      return ++token;
    },
    async read(id) {
      if (id !== token || !pitch) return null;
      // a fundamental with decaying harmonics under a slow amplitude envelope
      const left = Array.from({ length: 2048 }, (_, i) => {
        const n = i + offset;
        const w = (2 * Math.PI * pitch * n) / rate;
        const envelope = 0.85 + 0.15 * Math.sin((2 * Math.PI * 3 * n) / rate);
        return (
          envelope *
          (0.42 * Math.sin(w) + 0.18 * Math.sin(2 * w + 0.6) + 0.09 * Math.sin(3 * w + 1.3) + 0.04 * Math.sin(4 * w))
        );
      });
      if (!new URLSearchParams(location.search).has('seed')) offset += left.length; // seeded: the same frame every read
      return { generation: id, rate, left, right: left.map((sample) => sample * 0.5) };
    },
    async close(id) {
      if (id === token) pitch = 0;
    },
  };
}
