/**
 * The DSP fingerprint: what `patchkit sharc asm` and `link` make of every module's DSP sources, as one small file per module.
 *
 *   node packages/sharc-rig-kit/src/dsp-fingerprint.ts [OUTDIR]     (default dist/dsp-fingerprint)
 *
 * It takes the path the rig tests take (`buildMachine`, `buildFx` of place.ts: the same wrapper objects, includes and deterministic
 * placement), and writes `<encodeURIComponent(module id)>.json` with the sha256 of each device's linked code and data, plus
 * `_shared.json` (the instruction budgets of `patchkit budget`) and `_fx-effects.json` (the test effects of tests/support/fx_effects.s on the
 * FX adapter). The rig targets of Nx take these files as inputs instead of the patchkit binary: a patchkit change that leaves the assembled
 * and linked output alone leaves every file, and so every key, as it was. Tests that place code at bases of their own do not use it.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'smol-toml';
import { conformanceKind, negativeVariantsOf } from './conformance-manifest.mjs';
import { buildFx, buildMachine, linkedSha256 } from './place.ts';
import { ROOT } from './rig.ts';
import { DEVICES, budget, fxBudget, fxSpec, machineSpec, moduleDirs } from './spec.ts';

const out = path.resolve(process.argv[2] ?? path.join(ROOT, 'dist/dsp-fingerprint'));
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const write = (name: string, value: unknown) =>
  writeFileSync(path.join(out, `${encodeURIComponent(name)}.json`), `${JSON.stringify(value, null, 2)}\n`);

/** Each build with and without the span marks (the cost baselines read both). */
const machineHash = (id: string, device: (typeof DEVICES)[number]) => {
  const sp = machineSpec(id, device);
  return sp && [linkedSha256(buildMachine(sp)), linkedSha256(buildMachine(sp, true))];
};
const fxHash = (sources: readonly string[], device: (typeof DEVICES)[number]) => [
  linkedSha256(buildFx(sources, device)),
  linkedSha256(buildFx(sources, device, true)),
];

write('_shared', {
  budgets: Object.fromEntries(DEVICES.map((d) => [d, budget(d)])),
  fxBudget: fxBudget(),
});
write('_fx-effects', {
  devices: Object.fromEntries(DEVICES.map((d) => [d, fxHash([path.join(ROOT, 'tests/support/fx_effects.s')], d)])),
});

for (const [id, dir] of moduleDirs()) {
  const manifest = parse(readFileSync(path.join(dir, 'module.toml'), 'utf8')) as Record<string, any>;
  const kind = conformanceKind(manifest);
  if (!kind) continue;
  const result: Record<string, unknown> = {};
  if (kind === 'machine') {
    const ids = [
      id,
      ...negativeVariantsOf(id),
      ...((manifest.machine ?? []) as { id: string }[]).slice(1).map((m) => `${id}#${m.id}`),
    ];
    for (const mid of ids)
      result[mid] = Object.fromEntries(DEVICES.flatMap((d) => (machineHash(mid, d) ? [[d, machineHash(mid, d)]] : [])));
  } else {
    const sp = fxSpec(id);
    if (sp) result[id] = Object.fromEntries(DEVICES.map((d) => [d, fxHash(sp.sources, d)]));
  }
  if (Object.keys(result).length) write(id, result);
}
