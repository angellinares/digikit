import { type Device, renderShots } from '@digi/test-support';
import { aggregate } from '../aggregate-error.ts';
import { record } from './artifacts.ts';
import { evidence, evidenceCollector, type RequireAudible } from './fx-evidence.ts';
import { fxProfile, type FxProfile } from './device-data.ts';
import { expectSafetyReport } from './lifetime-safety.ts';
import { runtimeRig } from './rig/runtime-rig.ts';

export type { FxProfile };
// The helpers moved to files of their own; importers still reach them here.
export { dropsService } from './fx-service-drop.ts';
export { drainInputs } from './input-drain.ts';
export { shot } from './fx-shot.ts';
export { readTextRows } from './text-rows.ts';
export { withPausedFxProtocol } from './paused-fx-protocol.ts';
export { inspectFxBoot } from './fx-boot-inspection.ts';
export { selectSine } from './sine-selection.ts';

export interface FxCardPreset {
  /** Store paths (modules/m0.dkm, etc.) in boot order; every card contains the complete scenario inventory. */
  selection: string[];
  /** UTF-8 settings keys and hex-encoded byte values. */
  settings?: [string, string][];
  /**
   * `true`: no service files on the card, so every module that needs one is refused (machines need machines.dks too). A list of service names (`['fx']`): only
   * those files are left off the card: an effect module in the selection is refused (the fx service is missing), the FX pages stay stock, and the machines load.
   */
  noServices?: boolean | string[];
}

export interface PreparedFxSessionOptions {
  image: {
    name: string;
    modules: string[];
    inventory: string[];
    symbols: string[];
    policy: 'default' | 'fx-kit' | 'fx-routes';
  };
  initial: string;
  presets: Record<string, FxCardPreset>;
  requireAudible?: RequireAudible;
}

/** One exact image/plan/write-watch policy per owned fixture. Independent cards reload in the same daemon. */
export function withPreparedFxSession(device: Device, scope: string, config: PreparedFxSessionOptions) {
  if (!Object.hasOwn(config.presets, config.initial)) throw new Error(`unknown initial route preset ${config.initial}`);
  const { inventory, modules, symbols, policy } = config.image;
  if (policy !== 'default' && policy !== 'fx-kit' && policy !== 'fx-routes')
    throw new Error('prepared FX image requires an explicit safety policy');
  let profile: FxProfile;
  const parts = () => reusable.parts();
  const rig = runtimeRig(device, scope, {
    image: { kind: 'listed', roots: modules, symbols: [...symbols, 'DKRT_MEM'] },
    dsp: 'sharc', // effects run on the DSP
    cards: {
      presets: config.presets,
      inventory: { modules: inventory, kind: 'fx-route-preset', pinImage: true },
      initialPreset: config.initial,
    },
    safety: { policy },
    evidence: {
      caseEnd: (runtime, tag) => collectEvidence(runtime, tag),
      afterClose: async () => {
        const { artifacts, watch } = parts();
        const results = await Promise.allSettled([
          (async () => expectSafetyReport(watch!.afterClose()))(),
          (async () => record(artifacts, 'rendered-shots', renderShots(artifacts)))(),
        ]);
        const errors = results.filter((result) => result.status === 'rejected').map((result) => result.reason);
        if (errors.length === 1) throw errors[0];
        if (errors.length > 1) throw aggregate(errors, 'route lifetime safety and screenshot rendering failed');
      },
    },
  });
  const collectEvidence = evidenceCollector(config, () => parts().artifacts, rig.overlays, rig.rememberEpoch, evidence);
  const reusable = rig.reusable({
    afterPrepare: ({ artifacts }) => {
      profile = fxProfile(device);
      record(artifacts, 'profile', profile);
    },
  });
  return {
    fixture: reusable.fixture,
    get plan() {
      return parts().prepared!.plan;
    },
    get artifacts() {
      return parts().artifacts;
    },
    get profile() {
      return profile;
    },
    get slots() {
      return profile.fx_slots;
    },
    get sendSlots() {
      return profile.send_slots;
    },
    baseline: reusable.baseline,
    rememberEpoch: rig.rememberEpoch,
    evidence: collectEvidence,
  };
}
