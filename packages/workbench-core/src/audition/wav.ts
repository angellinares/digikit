/** A float32 WAV (format 3). `samples` holds the channels interleaved. */
export function floatWav(samples: ArrayLike<number>, rate: number, channels: number): Uint8Array {
  const data = samples.length * 4;
  const out = new Uint8Array(44 + data);
  const view = new DataView(out.buffer);
  const tag = (at: number, text: string) => [...text].forEach((c, i) => (out[at + i] = c.charCodeAt(0)));
  tag(0, 'RIFF');
  view.setUint32(4, 36 + data, true);
  tag(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 3, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 4 * channels, true);
  view.setUint16(32, 4 * channels, true);
  view.setUint16(34, 32, true);
  tag(36, 'data');
  view.setUint32(40, data, true);
  for (let i = 0; i < samples.length; i++) view.setFloat32(44 + i * 4, samples[i], true);
  return out;
}

/** A float32 WAV of interleaved stereo little-endian float32 PCM, as the capture host returns it. */
export function stereoPcmWav(pcm: ArrayBuffer, rate: number): Uint8Array {
  const view = new DataView(pcm);
  const samples = new Float32Array(view.byteLength / 4);
  for (let i = 0; i < samples.length; i++) samples[i] = view.getFloat32(i * 4, true);
  return floatWav(samples, rate, 2);
}
