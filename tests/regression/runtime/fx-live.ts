import { type Device } from '@digi/test-support';
import { slotsFor } from './device-data.ts';
import { evidenceCollector, type RequireAudible } from './fx-evidence.ts';
import { GAIN, SINE } from './fixtures.ts';
import { expectSafetyReport } from './lifetime-safety.ts';
import { runtimeRig } from './rig/runtime-rig.ts';

export interface GainFxSessionOptions {
  initial?: 'dry' | 'wet';
  /** A patch set of the device file other than `emulator` (the sine and gain DKMs load as in any case). */
  patchSet?: string;
  /** Idle cases may be silent; guard, nonfinite, fault and overlay checks always remain mandatory. A suite that needs sound sets `true`. */
  requireAudible?: RequireAudible;
}

/** Fixed default-emulator sine/gain fixtures, sharing the existing owned Session lifecycle. */
export function withGainFxSession(device: Device, scope: string, config: GainFxSessionOptions = {}) {
  const slots = slotsFor(device);
  const parts = () => reusable.parts();
  const rig = runtimeRig(device, scope, {
    image: { kind: 'listed', symbols: ['DKRT_MEM', 'fx.rows', '_dl_area'], patchSet: config.patchSet },
    dsp: 'sharc', // effects run on the DSP
    cards: {
      inventory: {
        modules: [SINE, GAIN],
        kind: 'fx-live-reuse',
        pinImage: false,
        fileName: (id) => `${id.split('/')[1]}.dkm`,
      },
      presets: {
        dry: { selection: ['modules/sine.dkm'] },
        wet: { selection: ['modules/sine.dkm', 'modules/dyn-fx-gain.dkm'] },
      },
      initialPreset: config.initial === 'wet' ? 'wet' : 'dry',
    },
    safety: { policy: 'default', onClose: expectSafetyReport },
    evidence: { caseEnd: (runtime, tag) => collectEvidence(runtime, tag) },
  });
  const collectEvidence = evidenceCollector(config, () => parts().artifacts, rig.overlays, rig.rememberEpoch);
  const reusable = rig.reusable();
  return {
    fixture: reusable.fixture,
    get plan() {
      return parts().prepared!.plan;
    },
    get artifacts() {
      return parts().artifacts;
    },
    get slots() {
      return slots;
    },
    get dry() {
      return reusable.baseline('dry');
    },
    get wet() {
      return reusable.baseline('wet');
    },
    rememberEpoch: rig.rememberEpoch,
    evidence: collectEvidence,
  };
}
