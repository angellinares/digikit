import type { EffectTake } from '@digi/workbench-core/audition/capture.ts';
import { SPECTRUM_FLOOR, dbfs, type EnvelopeTrace } from '../analyzer/frame';

export function auditionMedia({ pcm, sampleRate }: EffectTake) {
  const frameBytes = 8;
  if (!pcm.byteLength || pcm.byteLength % frameBytes) throw new Error('Capture did not return complete stereo frames.');
  const frames = pcm.byteLength / frameBytes;
  const samples = new DataView(pcm);
  const windowFrames = Math.round(sampleRate * 0.02);
  const levels = new Float32Array(Math.floor(frames / windowFrames));
  let peak = 0;
  let power = 0;
  let windowPower = 0;
  for (let frame = 0; frame < frames; frame++) {
    const left = samples.getFloat32(frame * frameBytes, true);
    const right = samples.getFloat32(frame * frameBytes + 4, true);
    if (!Number.isFinite(left) || !Number.isFinite(right)) throw new Error('Capture contains invalid audio samples.');
    peak = Math.max(peak, Math.abs(left), Math.abs(right));
    const framePower = (left * left + right * right) / 2;
    power += framePower;
    windowPower += framePower;
    if ((frame + 1) % windowFrames === 0) {
      levels[(frame + 1) / windowFrames - 1] = Math.max(SPECTRUM_FLOOR, dbfs(Math.sqrt(windowPower / windowFrames)));
      windowPower = 0;
    }
  }
  const duration = frames / sampleRate;
  const envelope: EnvelopeTrace = { levels, secondsPerWindow: windowFrames / sampleRate, duration };

  // Match the rig's IEEE float WAV and copy the original little-endian samples verbatim.
  const wav = new Uint8Array(44 + pcm.byteLength);
  const header = new DataView(wav.buffer);
  const tags = new TextEncoder();
  wav.set(tags.encode('RIFF'), 0);
  header.setUint32(4, wav.length - 8, true);
  wav.set(tags.encode('WAVEfmt '), 8);
  header.setUint32(16, 16, true);
  header.setUint16(20, 3, true);
  header.setUint16(22, 2, true);
  header.setUint32(24, sampleRate, true);
  header.setUint32(28, sampleRate * frameBytes, true);
  header.setUint16(32, frameBytes, true);
  header.setUint16(34, 32, true);
  wav.set(tags.encode('data'), 36);
  header.setUint32(40, pcm.byteLength, true);
  wav.set(new Uint8Array(pcm), 44);
  return { wav, duration, frames, peak, rms: Math.sqrt(power / frames), envelope };
}
