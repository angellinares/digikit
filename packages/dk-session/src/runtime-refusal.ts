// The loader's E_CONTRACT in words. The one place of this text. E_CONTRACT has three causes (runtime/core/package): the module's runtime word
// fails the runtime's rule (module-header.ts), a hard need names a service that needs a newer runtime, or the header's table or format does not fit.
// Only the first is named by versions; the others get a neutral reason.
import { fmtVersion } from './dkupload-core.ts';
import { runtimeAccepts } from './module-header.ts';

/** The load status of a module refused by contract (`E_CONTRACT`, sdk/sdk.toml). */
export const E_CONTRACT = -48;

/** The two versions of a refusal, packed major << 16 | minor << 8 | patch: what the module was built for and what the device runs. */
export interface RuntimeWords {
  built: number;
  device: number;
}

/** Why the loader refused the module with E_CONTRACT; `words` is absent when the header could not be read. */
export function contractRefusal(words?: RuntimeWords): string {
  if (!words)
    return 'refused by contract: the module header could not be read, so the runtime it was built for is unknown';
  const built = words.built & 0x7fffffff;
  const device = words.device & 0x7fffffff;
  if (runtimeAccepts(device, built))
    return "refused by contract: a needed service or the module's table does not match this runtime";
  const lead = `built for runtime ${fmtVersion(built)}, device runs ${fmtVersion(device)}`;
  return built >>> 8 < device >>> 8 ? `${lead}: rebuild the module` : `${lead}: update the device runtime`;
}
