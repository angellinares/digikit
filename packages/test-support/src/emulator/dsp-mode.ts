import { closureOf, readManifest, type ModuleManifest } from './module-manifests.ts';

/** What the emulator runs: `sharc` is `digi-emud` with the SHARC+ peer (about three cores), `zero` the daemon without a DSP (one core). */
export type EmulatorDsp = 'zero' | 'sharc';

/**
 * Patch sets whose runtime and menu work with a zero DSP peer although they carry the optional DSP adapters of the core framework modules (sample pool,
 * DSP link, voices, effect slots): the adapters are inert while nothing loads DSP code. It is a property of the set, not of the objects: `sample-tracks`
 * has the same closure and needs the peer for the sample audio, so a flag on those objects could not tell the two apart.
 */
export const ZERO_DSP_PATCH_SETS: readonly string[] = ['emulator'];

/** Object places that need no DSP: ColdFire code and data. */
const COLDFIRE_PLACES = new Set(['cf.expansion', 'cf.flash_cave']);

export interface DspModeInput {
  /** The base patch set of the image: its name decides whether the framework adapters are allowed, its roots are classified. */
  patchSet?: { name: string; roots: readonly string[] };
  /** Modules that go on the card or are named by the caller (never allowed to bring DSP code). */
  modules?: readonly string[];
  /** The `--store` entries: `ID`, `ID*`, `synth:NAME:BSS` (no DSP code), `file:SRC=DEST` (unknown content: needs the peer). */
  store?: readonly string[];
}

/**
 * The emulator a module set needs, from the manifests. A machine or effect module, or any object placed outside the ColdFire areas, needs the SHARC+ peer;
 * so does an unknown module or a store entry that is a host file (its content is unknown). Synthetic BSS-only store modules hold no DSP code. The optional
 * DSP adapters of core framework modules are allowed only in the roots of a patch set of `ZERO_DSP_PATCH_SETS`. Tests, the dev loop and the workbench ask here.
 */
export function dspModeOf(input: DspModeInput, read: (id: string) => ModuleManifest = readManifest): EmulatorDsp {
  const stored: string[] = [];
  for (const entry of input.store ?? []) {
    const id = entry.replace(/\*+$/, '');
    if (id.startsWith('file:')) return 'sharc';
    if (!id.startsWith('synth:')) stored.push(id);
  }
  const groups: { roots: readonly string[]; adapters: boolean }[] = [
    {
      roots: input.patchSet?.roots ?? [],
      adapters: input.patchSet !== undefined && ZERO_DSP_PATCH_SETS.includes(input.patchSet.name),
    },
    { roots: [...(input.modules ?? []), ...stored], adapters: false },
  ];
  try {
    for (const { roots, adapters } of groups) {
      for (const id of closureOf(roots, read)) {
        const m = read(id);
        if (m.type === 'machine' || m.type === 'fx') return 'sharc';
        for (const object of m.objects) {
          if (object.place !== undefined && COLDFIRE_PLACES.has(object.place)) continue;
          if (adapters && id.startsWith('core/') && m.type === 'framework' && object.place === 'dsp.l2') continue;
          return 'sharc';
        }
      }
    }
  } catch {
    return 'sharc'; // an unknown module: the safe answer
  }
  return 'zero';
}
