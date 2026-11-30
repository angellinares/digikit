import type { Device } from '@digi/test-support';
import { hasDsp } from '@digi/test-support';
import { deviceProfile } from '../device-data.ts';
import { IMAGE_FACTS, resolveImage, type ImageFacts, type ResolvedImage } from './image.ts';
import type { RigCards, RigEvidence, RigOptions, RigSafety } from './rig-options.ts';

/** The device facts the defaults read (`[capabilities]` and `[limits]` of the device file, never a device name). */
export interface RigFacts extends ImageFacts {
  hasDsp(device: Device): boolean;
  /** The effect slots of the device. */
  fxSlots(device: Device): number;
}

export const RIG_FACTS: RigFacts = {
  ...IMAGE_FACTS,
  hasDsp,
  fxSlots: (device) => deviceProfile(device).limits.fx_slots,
};

/** A reusable rig claims a persistent run dir (wiped of all but the daemon's caches); every other rig starts in a temporary one. */
export type RunDirPolicy = 'claimed' | 'temporary';

/** The options of a rig with every default filled from the device data. */
export interface ResolvedRigOptions {
  device: Device;
  image: ResolvedImage;
  dsp: 'zero' | 'sharc' | 'cold';
  cards: RigCards;
  safety: Required<Pick<RigSafety, 'policy' | 'storeExtra' | 'uploads' | 'faults'>> & Pick<RigSafety, 'onClose'>;
  lifecycle: 'fresh' | 'reusable';
  runDir: RunDirPolicy;
  /** The rig answers the boot window itself: a held rig keeps the daemon's press (its baseline is paused). */
  answerBootWindow: boolean;
  fxSlots: number;
  hold: boolean;
  relaxFs: boolean;
  startEmpty: boolean;
  deliverExceptions: boolean;
  initialButtons: RigOptions['initialButtons'];
  stallMs: number | undefined;
  env: RigOptions['env'];
  mirror: boolean;
  evidence: RigEvidence;
  replay: 'refuse' | 'serve';
}

/**
 * Fills the options of a rig. The DSP mode defaults to the ColdFire-only one (as `rigDsp`: a device without a DSP runs cold whatever was asked,
 * and a blank `small` first card runs cold too); the run dir follows the lifecycle (a mirror or `fresh` rig always gets a temporary one,
 * the mirror folder must start empty). Pure.
 */
export function resolveRigOptions(device: Device, o: RigOptions = {}, facts: RigFacts = RIG_FACTS): ResolvedRigOptions {
  const lifecycle = o.lifecycle ?? 'reusable';
  const own = o.mirror === true || o.fresh === true;
  const asked = o.cards?.initial === 'small' ? 'cold' : (o.dsp ?? 'zero');
  return {
    device,
    image: resolveImage(device, o.image, facts),
    dsp: facts.hasDsp(device) ? asked : 'cold',
    cards: o.cards ?? {},
    safety: {
      policy: o.safety?.policy ?? 'default',
      storeExtra: o.safety?.storeExtra ?? [],
      uploads: o.safety?.uploads ?? false,
      faults: o.safety?.faults ?? false,
      onClose: o.safety?.onClose,
    },
    lifecycle,
    runDir: lifecycle === 'reusable' && !own ? 'claimed' : 'temporary',
    answerBootWindow: o.hold !== true,
    fxSlots: facts.fxSlots(device),
    hold: o.hold ?? false,
    relaxFs: o.relaxFs ?? false,
    startEmpty: o.startEmpty ?? false,
    deliverExceptions: o.deliverExceptions ?? false,
    initialButtons: o.initialButtons,
    stallMs: o.stallMs,
    env: o.env,
    mirror: o.mirror ?? false,
    evidence: o.evidence ?? {},
    replay: o.replay ?? 'refuse',
  };
}
