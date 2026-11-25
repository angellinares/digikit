import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Sample, prepareUpload } from '@digi/dk-session/dksample';
import { buildCard } from '@digi/regression/runtime/card-store.ts';
import { deviceProfile } from '@digi/regression/runtime/device-data.ts';
import { FIRMWARE, selectDevices, skipEmptyHalf } from '@digi/regression/runtime/devices.ts';
import { sampleWav } from '@digi/regression/runtime/fixtures.ts';
import { moduleArtifact, moduleStorePath } from '@digi/regression/runtime/install.ts';
import { liveOptions } from '@digi/regression/runtime/live-options.ts';
import { neededServices, portFile, servicePath } from '@digi/regression/runtime/service-files.ts';
import { expectRuntimeBoot, withPatchedSession } from '@digi/regression/support.ts';
import { repoRoot, type Device } from '@digi/test-support';
import { afterAll, describe, expect, test } from 'vitest';

const fixture = 'test/peer-pool-client';
const debug = 'digikit/debug';
const proof = 'the samples service publishes a card sample on the peer';
const targets = (Object.keys(FIRMWARE) as Device[]).filter((id) => deviceProfile(id).capabilities.peer_audio);
const selected = selectDevices(targets);
skipEmptyHalf(selected, proof);

for (const device of selected) {
  describe('Syntakt peer sample pool', () => {
    let directory: string | undefined;
    afterAll(() => {
      if (directory) fs.rmSync(directory, { recursive: true, force: true });
    });
    const handle = withPatchedSession(
      {
        ...liveOptions(device, { patchSet: 'emulator-peer', fresh: true }),
        dsp: 'cold',
        async cardImage() {
          directory = fs.mkdtempSync(path.join(os.tmpdir(), 'peer-pool-card-'));
          const sample = await Sample.create(new Uint8Array(fs.readFileSync(path.join(repoRoot(), 'apps/web/public/dksample.wasm'))));
          const sound = prepareUpload(sample, 'peer-hit.wav', sampleWav(1));
          const native = path.join(directory, 'peer-hit');
          fs.writeFileSync(native, sound.stored);
          const clients = [debug, fixture].map((id) => ({ name: moduleStorePath(device, id), file: moduleArtifact(device, id) }));
          const services = neededServices(clients.map((client) => client.file)).map(({ service, moduleId }) => ({
            name: servicePath(service),
            file: moduleArtifact(device, moduleId),
          }));
          return buildCard(device, {
            dir: directory,
            modules: [portFile(device), ...services, ...clients, { name: 'samples/peer-hit', file: native }],
            selection: clients.map((client) => client.name),
          });
        },
      },
      proof,
    );

    test(proof, async () => {
      await expectRuntimeBoot(handle.runtime);
      const events = await handle.runtime.listen({ fromBoot: true });
      // Start the stock audio engine. The load queued at boot must survive
      // until the receiver can acknowledge it on its first audio frame.
      await handle.runtime.ui.tap(1, { holdMs: 60, until: { drained: true } });
      await handle.runtime.ui.tap(37, { holdMs: 60, until: { drained: true } });
      const e = await events.until('POOL_LOAD', undefined, { withinMs: 12_000 });
      expect(e.args[1]! | 0, 'the peer acknowledged publication').toBe(0);
      expect(e.args[2], 'the short file was published in full').toBe(4_800);
      expect(e.args[4], 'the peer published a generation').toBeGreaterThan(0);
    });
  });
}
