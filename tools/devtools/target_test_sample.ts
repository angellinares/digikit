import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Storage } from '../../packages/devices/src/index.ts';
import { poll, type DkSession } from '../../packages/dk-session/src/index.ts';
import { prepareUpload, Sample } from '../../packages/dk-session/src/dksample.ts';
import { openSamples } from '../../packages/dk-session/src/samples.ts';
import { wavBytes } from '../../packages/sharc-rig-kit/src/plot.ts';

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
function samplePoolWav(): Buffer {
  const samples: number[] = [];
  for (let frame = 0; frame < rate; frame++) {
    const time = frame / rate;
    const envelope = 0.65 * Math.min(1, time / 0.005, (rate - 1 - frame) / 960) * Math.exp(-5 * time);
    samples.push(envelope * Math.sin(2 * Math.PI * 440 * time), envelope * Math.sin(2 * Math.PI * 660 * time));
  }
  return wavBytes(samples, rate, channels);
}

interface SamplePoolStage {
  root: string;
  session: DkSession;
  storage: Storage['samples'];
  signal?: AbortSignal;
}

/** Stage the fixture before capture. Requires an emulator with test/track-select and an empty slot 0 of pool handle 1. */
export async function stageSamplePool({ root, session, storage, signal }: SamplePoolStage) {
  if (storage !== 'stock-rpc' && storage !== 'digikit') {
    throw new Error('The sample-pool fixture requires a file-backed sample store.');
  }

  async function request(command: number, body: Uint8Array, operation: string) {
    signal?.throwIfAborted();
    const reply = await session.request(command, body, signal ? { signal } : false);
    if (reply.status !== 0) throw new Error(`Sample-pool fixture ${operation} failed with status ${reply.status}.`);
    return Buffer.from(reply.body);
  }

  async function readSlot() {
    const body = await request(status, Uint8Array.of(handle, slot), 'status');
    if (body.length < 4) throw new Error('Sample-pool fixture status reply is truncated.');
    return body;
  }

  const initial = (await readSlot()).readInt32BE(0);
  if (initial !== 0) throw new Error(`Sample-pool fixture needs an empty slot ${slot} (status ${initial}).`);

  const wasm = join(root, 'apps/web/public/dksample.wasm');
  const sample = await Sample.create(Uint8Array.from(await readFile(wasm)));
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
  const added = await request(change, Buffer.concat([Buffer.from([handle, 0x61]), Buffer.from(path)]), 'add');
  if (added.length !== 4 || added.readInt32BE(0) !== slot) {
    throw new Error(`Sample-pool fixture did not take slot ${slot}.`);
  }

  const loaded = await poll(
    session.clock,
    readSlot,
    (body) => {
      const state = body.readInt32BE(0);
      return state === ready || state < 0;
    },
    { withinMs: 120_000, intervalMs: 20, message: 'Sample-pool fixture ready' },
  );
  const state = loaded.readInt32BE(0);
  if (state !== ready) throw new Error(`Sample-pool fixture load failed with status ${state}.`);
  if (
    loaded.length !== 20 ||
    loaded.readUInt32BE(4) !== file.info.frames ||
    loaded.readUInt32BE(8) !== rate ||
    loaded.readUInt32BE(12) !== channels ||
    loaded.readUInt32BE(16) === 0
  ) {
    throw new Error('Sample-pool fixture loaded with unexpected sample metadata.');
  }
  return { path, slot, frames: file.info.frames, sampleRate: rate, channels };
}
