import type { Device } from '@digi/test-support';
import { runtimeRig as packageRig, type RigSteps, type RuntimeRig } from '@digi/test-support/rig/runtime-rig';
import { replayRuntime } from '../trace-replay.ts';
import type { RigOptions } from './rig-options.ts';

export * from '@digi/test-support/rig/runtime-rig';

/** The rig of the package with the trace replay of tests/regression, which the package cannot import. */
export function runtimeRig(device: Device, scope: string, o: RigOptions = {}, steps?: RigSteps): RuntimeRig {
  return packageRig(device, scope, o, steps, { replayRuntime });
}
