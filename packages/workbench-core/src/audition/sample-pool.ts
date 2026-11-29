import type { Storage } from '@digi/devices';
import { poll, type DkSession } from '@digi/dk-session';
import { prepareUpload, Sample } from '@digi/dk-session/dksample';
import { openSamples } from '@digi/dk-session/samples';
import { floatWav } from './wav.ts';

const rate = 48_000;
const channels = 2;
const folder = 'target-test';
const name = 'target-pulse.wav';

// test/track-select addresses the first loaded module with a pool table.
const handle = 1;
const slot = 0;
const change = 0x3e;
const status = 0x3f;
const ready = 3;

/** A one-second stereo tone with a short attack, exponential decay, and a fade to zero. */
function samplePoolWav(): Uint8Array {
  const samples = new Float32Array(rate * channels);
  for (let frame = 0; frame < rate; frame++) {
    const time = frame / rate;
    const envelope = 0.65 * Math.min(1, time / 0.005, (rate - 1 - frame) / 960) * Math.exp(-5 * time);
    samples[frame * 2] = envelope * Math.sin(2 * Math.PI * 440 * time);
    samples[frame * 2 + 1] = envelope * Math.sin(2 * Math.PI * 660 * time);
  }
  return floatWav(samples, rate, channels);
}

export type FileBackedSamples = 'stock-rpc' | 'digikit';

/** The file-backed sample location of a profile (the first of its locations the fixture can stage into), if any. */
export function fileBackedSamples(samples: Storage['samples'] | undefined): FileBackedSamples | undefined {
  return samples?.find((kind): kind is FileBackedSamples => kind === 'stock-rpc' || kind === 'digikit');
}

export interface SamplePoolStage {
  /** `dksample.wasm`, the sample converter. */
  wasm: BufferSource;
  session: DkSession;
  storage: FileBackedSamples | undefined;
  signal?: AbortSignal;
}

/** Stage the fixture before capture. Requires an emulator with test/track-select and an empty slot 0 of pool handle 1. */
export async function stageSamplePool({ wasm, session, storage, signal }: SamplePoolStage) {
  if (storage !== 'stock-rpc' && storage !== 'digikit') {
    throw new Error('The sample-pool fixture requires a file-backed sample store.');
  }

  async function request(command: number, body: Uint8Array, operation: string) {
    signal?.throwIfAborted();
    const reply = await session.request(command, body, signal ? { signal } : false);
    if (reply.status !== 0) throw new Error(`Sample-pool fixture ${operation} failed with status ${reply.status}.`);
    return new DataView(reply.body.buffer, reply.body.byteOffset, reply.body.byteLength);
  }

  async function readSlot() {
    const body = await request(status, Uint8Array.of(handle, slot), 'status');
    if (body.byteLength < 4) throw new Error('Sample-pool fixture status reply is truncated.');
    return body;
  }

  const initial = (await readSlot()).getInt32(0);
  if (initial !== 0) throw new Error(`Sample-pool fixture needs an empty slot ${slot} (status ${initial}).`);

  const sample = await Sample.create(wasm);
  const file = prepareUpload(sample, name, samplePoolWav());
  if (!file.info || file.info.channels !== channels || file.info.frames !== rate) {
    throw new Error('Sample-pool fixture conversion gave unexpected sample metadata.');
  }
  const backend = openSamples(storage, { session, hashOf: (bytes) => sample.hash(bytes) });
  signal?.throwIfAborted();
  await backend.mkdir(folder);
  signal?.throwIfAborted();
  await backend.put(folder, file);
  signal?.throwIfAborted();
  const verification = await backend.verify(folder, file);
  if (!verification.ok) throw new Error(`Sample-pool fixture readback failed: ${verification.message}.`);

  // The pool uses absolute paths for the stock +Drive and paths relative to samples/ for the digikit store.
  const path = (storage === 'stock-rpc' ? '/' : '') + folder + '/' + file.name;
  const add = new Uint8Array([handle, 0x61, ...new TextEncoder().encode(path)]);
  const added = await request(change, add, 'add');
  if (added.byteLength !== 4 || added.getInt32(0) !== slot) {
    throw new Error(
      `Sample-pool fixture did not take slot ${slot}${added.byteLength >= 4 ? ` (the pool answered ${added.getInt32(0)} in ${added.byteLength} bytes)` : ` (the reply has ${added.byteLength} bytes)`}.`,
    );
  }

  const loaded = await poll(
    session.clock,
    readSlot,
    (body) => {
      const state = body.getInt32(0);
      return state === ready || state < 0;
    },
    { withinMs: 120_000, intervalMs: 20, message: 'Sample-pool fixture ready' },
  );
  const state = loaded.getInt32(0);
  if (state !== ready) throw new Error(`Sample-pool fixture load failed with status ${state}.`);
  if (
    loaded.byteLength !== 20 ||
    loaded.getUint32(4) !== file.info.frames ||
    loaded.getUint32(8) !== rate ||
    loaded.getUint32(12) !== channels ||
    loaded.getUint32(16) === 0
  ) {
    throw new Error('Sample-pool fixture loaded with unexpected sample metadata.');
  }
  return { path, slot, frames: file.info.frames, sampleRate: rate, channels };
}
