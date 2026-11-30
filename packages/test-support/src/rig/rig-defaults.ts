import type { Device } from '../index.ts';
import { deviceProfile } from '../emulator/device-data.ts';
import { rigPlan, type RigPlan } from '../emulator/devices.ts';
import { resolveImage, type ResolvedImage } from './image.ts';
import type { RigCards, RigEvidence, RigOptions, RigSafety } from './rig-options.ts';

/** The device facts the defaults read (`[capabilities]` and `[limits]` of the device file, never a device name). */
export interface RigFacts {
  /** The image source, patch set and DSP mode: `rigPlan`, the one rule. */
  plan(device: Device, requested: { dsp?: RigPlan['dsp']; patchSet?: string }): RigPlan;
  /** The effect slots of the device. */
  fxSlots(device: Device): number;
}

export const RIG_FACTS: RigFacts = {
  plan: rigPlan,
  fxSlots: (device) => deviceProfile(device).limits.fx_slots,
};

/**
 * A reusable rig claims a persistent run dir (wiped of all but the daemon's caches); a fresh one shares the cached run dir of its worker (not wiped);
 * a mirror or `fresh` rig starts in a temporary one (the mirror folder must start empty).
 */
export type RunDirPolicy = 'claimed' | 'cached' | 'temporary';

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
  autoNo: boolean | undefined;
  initialButtons: RigOptions['initialButtons'];
  stallMs: number | undefined;
  env: RigOptions['env'];
  mirror: boolean;
  evidence: RigEvidence;
  replay: 'refuse' | 'serve';
}

/**
 * Fills the options of a rig. The DSP mode defaults to the ColdFire-only one (`rigPlan` is the one rule: a device without a DSP runs cold whatever was asked,
 * and a blank `small` first card runs cold too); the run dir follows the lifecycle (a mirror or `fresh` rig always gets a temporary one). Pure.
 */
export function resolveRigOptions(device: Device, o: RigOptions = {}, facts: RigFacts = RIG_FACTS): ResolvedRigOptions {
  const lifecycle = o.lifecycle ?? 'reusable';
  if (lifecycle === 'fresh' && o.cards && (o.cards.presets || (o.cards.initial && o.cards.initial !== 'daemon')))
    throw new Error("a fresh rig starts on the live card or leaves it to the daemon (cards.initial: 'daemon')");
  const own = o.mirror === true || o.fresh === true;
  const asked = o.cards?.initial === 'small' ? 'cold' : (o.dsp ?? 'zero');
  const plan = facts.plan(device, {
    dsp: asked,
    patchSet: o.image && 'patchSet' in o.image ? o.image.patchSet : undefined,
  });
  return {
    device,
    image: resolveImage(device, o.image, plan),
    dsp: plan.dsp ?? 'zero',
    cards: o.cards ?? {},
    safety: {
      policy: o.safety?.policy ?? 'default',
      storeExtra: o.safety?.storeExtra ?? [],
      uploads: o.safety?.uploads ?? false,
      faults: o.safety?.faults ?? false,
      onClose: o.safety?.onClose,
    },
    lifecycle,
    runDir: own ? 'temporary' : lifecycle === 'reusable' ? 'claimed' : 'cached',
    answerBootWindow: o.hold !== true,
    fxSlots: facts.fxSlots(device),
    hold: o.hold ?? false,
    relaxFs: o.relaxFs ?? false,
    startEmpty: o.startEmpty ?? false,
    deliverExceptions: o.deliverExceptions ?? false,
    autoNo: o.autoNo,
    initialButtons: o.initialButtons,
    stallMs: o.stallMs,
    env: o.env,
    mirror: o.mirror ?? false,
    evidence: o.evidence ?? {},
    replay: o.replay ?? 'refuse',
  };
}
