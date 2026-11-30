// The loader's E_CONTRACT in words: the module's runtime word (header 0x30) against the runtime the device runs. The one place of this text; the runtime's rule is
// `runtime_accepts` (runtime/core/abi/src/runtime_state.rs): the same major and minor, and a patch not above the runtime's.
import { fmtVersion } from './dkupload-core.ts';

/** The load status of a module built for another runtime (`E_CONTRACT`, sdk/sdk.toml). */
export const E_CONTRACT = -48;

/** The trace flag of the header word: not part of the version. */
const TRACE_FLAG = 0x80000000;

/** The two versions of a refusal, packed major << 16 | minor << 8 | patch: what the module was built for and what the device runs. */
export interface RuntimeWords {
  built: number;
  device: number;
}

/** Why the loader refused the module with E_CONTRACT: `built for runtime 0.13.5, device runs 0.14.1: rebuild the module`. */
export function contractRefusal({ built, device }: RuntimeWords): string {
  const b = (built & ~TRACE_FLAG) >>> 0;
  const d = (device & ~TRACE_FLAG) >>> 0;
  const lead = `built for runtime ${fmtVersion(b)}, device runs ${fmtVersion(d)}`;
  return b >>> 8 < d >>> 8 ? `${lead}: rebuild the module` : `${lead}: update the device runtime`;
}
