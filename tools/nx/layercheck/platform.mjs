// Rule `platform`: no firmware calls outside the L1 files (`platform.rs`, an adapter's `fw.rs`), no branch on a device id, only own hooks patched.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import {
  RT_SRC,
  comparesDevice,
  isFile,
  namesFirmware,
  rustFiles,
  rustLines,
  rustWithoutComments,
} from './rust-text.mjs';
import { lineOf, violation } from './violation.mjs';

const PLATFORM_FILE = 'platform.rs';
const ADAPTER_FILE = 'fw.rs';
const ADAPTER_IMPL = /\bimpl\s+(?:dkrt_abi::fw::)?Fw\s+for\b/;
// The firmware hooks that the runtime module patches in itself: none. Every hook belongs to the platform adapter.
const OWN_HOOKS = new Set();
const MANIFEST = 'runtime/core/module.toml';

export function checkPlatform(root) {
  const files = rustFiles(root, RT_SRC);
  if (files.length === 0) return [];
  const out = [];
  const manifest = join(root, MANIFEST);
  if (isFile(manifest)) {
    const text = readFileSync(manifest, 'utf8');
    for (const op of parse(text).op ?? []) {
      const hook = op.hook ?? '';
      if (hook && !OWN_HOOKS.has(hook)) {
        out.push(
          violation(
            `${MANIFEST}:${lineOf(text, hook)}`,
            'platform',
            `the runtime installs the firmware hook ${hook} itself`,
            'put the hook and its trampoline in the platform adapter (runtime/platform/platform); the runtime exports the function it calls',
          ),
        );
      }
    }
  }
  for (const { path, r } of files) {
    const l1 = r === ADAPTER_FILE || r === PLATFORM_FILE;
    const name = r.split('/').pop();
    if (name === ADAPTER_FILE && r !== ADAPTER_FILE) {
      out.push(
        violation(
          `${RT_SRC}/${r}:1`,
          'platform',
          'an adapter file fw.rs below the source root of the runtime',
          'the only firmware adapter is src/fw.rs (the implementation of dkrt_abi::fw::Fw)',
        ),
      );
    }
    if (r === ADAPTER_FILE && !ADAPTER_IMPL.test(rustWithoutComments(readFileSync(path, 'utf8')))) {
      out.push(
        violation(
          `${RT_SRC}/${r}:1`,
          'platform',
          'fw.rs does not implement dkrt_abi::fw::Fw',
          'fw.rs is exempt from the dkfw rule only as the declared adapter of that interface',
        ),
      );
    }
    rustLines(path).forEach((line, i) => {
      const where = `${RT_SRC}/${r}:${i + 1}`;
      if (!l1 && namesFirmware(line)) {
        out.push(
          violation(
            where,
            'platform',
            'the runtime names the firmware crate dkfw outside platform.rs',
            'call it through the Platform trait or the Fw trait (dkrt-abi); the implementation of Fw is src/fw.rs',
          ),
        );
      }
      if (r !== PLATFORM_FILE && comparesDevice(line)) {
        out.push(
          violation(
            where,
            'platform',
            'the runtime compares the device id outside platform.rs',
            'ask the device profile (Platform::samples_in_store, sample_path_max ...); add the fact to the device files and `patchkit gen`',
          ),
        );
      }
    });
  }
  return out;
}
