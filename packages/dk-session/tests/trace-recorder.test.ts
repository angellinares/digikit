import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, test, vi } from 'vitest';

// The recorder reads DIGI_TRACE once at import: each case imports a fresh copy under its own env.
async function record(trace: string, testPath: string, device: string): Promise<void> {
  vi.stubEnv('DIGI_TRACE', trace);
  vi.stubEnv('DIGI_DEVICE', device);
  vi.resetModules();
  const rec = await import('../src/trace-recorder.ts');
  rec.traceBind({ test: () => 'a test', file: () => testPath });
  await rec.trace('input', { op: 'tap' });
}
afterEach(() => vi.unstubAllEnvs());

test('a folder gets one file per test file and device; a file path is appended as before', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-rec-'));
  const folder = path.join(dir, 'new', 'sub') + '/';
  await record(folder, '/x/tests/one.device.test.ts', 'deva');
  await record(folder, '/x/tests/one.device.test.ts', 'devb');
  await record(folder, '/x/tests/two.device.test.ts', 'deva');
  assert.deepEqual(fs.readdirSync(folder).sort(), [
    'x-tests--one--deva.ndjson',
    'x-tests--one--devb.ndjson',
    'x-tests--two--deva.ndjson',
  ]);
  const file = path.join(dir, 'one.ndjson');
  await record(file, '/x/tests/one.device.test.ts', 'deva');
  await record(file, '/x/tests/two.device.test.ts', 'devb');
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(lines.length, 4);
  assert.deepEqual(
    lines.map((l) => JSON.parse(l).kind),
    ['mark', 'input', 'mark', 'input'],
  );
});
