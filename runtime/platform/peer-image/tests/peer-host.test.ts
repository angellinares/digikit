import fs from 'node:fs';
import path from 'node:path';
import { buildCHarness } from '@digi/test-support/c-harness';
import { test } from 'vitest';

const module = path.join(import.meta.dirname, '..');
const root = path.join(module, '../../..');

// The stock section 7 and its SHA-256: the firmware file is not in the repository, so that part runs only when `out/sections` has it.
const section = path.join(root, 'out/sections/st-1.42/section_7_BLOB.bin');
const hash = /sha256 = "([0-9a-f]{64})"/.exec(fs.readFileSync(path.join(module, 'module.toml'), 'utf8'))?.[1];

test.each(['stock', 'extended'])('the adapter C code in %s mode: SHA-256, the section 6 pass-through, the section 7 unpack and every refusal', (mode) => {
  const program = buildCHarness({
    sources: ['runtime/platform/peer-image/tests/peer-host.c'],
    includes: ['ports/bindings/include', 'runtime/platform/peer-image/src/cf', 'runtime/platform/peer-image/build/gen'],
    defines: mode === 'extended' ? ['PEER_TEST_EXTENDER'] : [],
  });
  program.run({ args: fs.existsSync(section) && hash ? [section, hash] : [], timeoutMs: 20_000 });
}, 40_000);
