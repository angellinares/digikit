import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect } from 'vitest';
import { DkSession, EmuUsbTransport, steppedClock } from '@digi/dk-session';
import {
  type Device,
  PROGRESS_HANG_S,
  repoRoot,
  type RuntimeBaseline,
  type Session,
  withinRuntimeDeadline,
  word,
} from '@digi/test-support';
import { aggregate } from '../aggregate-error.ts';
import { withReusablePatchedSession } from '../reusable-session.ts';
import { type PatchedSession } from '../test-runtime.ts';
import { record } from './artifacts.ts';
import { cachedCard, cardKey, fileSha } from './card-cache.ts';
import { plusdriveBinary } from './card-store.ts';
import { installSystemPackage } from './system-package.ts';
import { FIRMWARE, claimRunDir } from './devices.ts';
import { moduleArtifact } from './module-artifact.ts';
import { neededServices, portFile } from './service-files.ts';
import { bindServiceSymbols } from './service-symbols.ts';
import { expectRuntimeUi } from './ready.ts';
import { moduleResultsNote } from './runtime-menu.ts';
import { pollEmulated } from './waits.ts';
import { bounded } from './guest-access.ts';
import { evidence, evidenceCollector, type RequireAudible } from './fx-evidence.ts';
import { options } from './devices.ts';
import { RuntimeClaims } from './runtime-claims.ts';
import { expectLifetimeSafety } from './lifetime-safety.ts';
import { pickSine, type Rt } from './panel-waits.ts';
import {
  planSymbol,
  prepareRuntimePlanListedOffline,
  validateRuntimePlan,
  type PreparedRuntimePlan,
  type RuntimePlan,
} from './runtime-plan.ts';
import { fxProfile, type FxProfile } from './device-data.ts';
import { seedSettingsCard } from './project-kit.ts';
import { runtimeWatchEnv } from './write-safety.ts';
import { renderShots } from '@digi/test-support';

export type { FxProfile };

const exec = promisify(execFile);
const root = repoRoot();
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

/** True when a preset or readiness `noServices` leaves the service file `name` off the card. */
export const dropsService = (noServices: boolean | string[] | undefined, name: string): boolean =>
  noServices === true || (Array.isArray(noServices) && noServices.includes(name));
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

/** Wait until the boot input has finished, so the run can pause. */
export async function drainInputs(session: Session, emulatedMs = 30_000): Promise<void> {
  await pollEmulated(
    session,
    async () => {
      const status = await bounded(() => session.status());
      return { pending: status.cf.input_pending, scheduled: status.scheduled_inputs };
    },
    (state) => state.pending === 0 && state.scheduled === 0,
    { emulatedMs, intervalMs: 100, message: 'boot input has finished before pausing' },
  );
}

/** Preserve the exact decoded OLED image and hash for pixel comparisons. */
export async function shot(session: Session, artifacts: string, tag: string): Promise<string> {
  const frame = await bounded(() => session.client.framebufferGet({ hash: true, data: true }));
  if (!frame.sha256 || !frame.data_b64) throw new Error('route screenshot lacks OLED bytes or hash');
  const bytes = Buffer.from(frame.data_b64, 'base64');
  if (bytes.length !== 1024) throw new Error('route screenshot has an invalid OLED byte count');
  fs.writeFileSync(path.join(artifacts, `${tag}.oled`), bytes);
  record(artifacts, `${tag}-frame`, frame);
  return frame.sha256;
}

export async function readTextRows(session: Session, address: number, count: number, width: number): Promise<string[]> {
  if (!Number.isInteger(count) || count < 0 || !Number.isInteger(width) || width <= 0 || width % 4) {
    throw new Error('route text rows require a nonnegative count and a positive word-aligned width');
  }
  const result: string[] = [];
  for (let row = 0; row < count; row++) {
    const bytes = Buffer.alloc(width);
    for (let offset = 0; offset < width; offset += 4)
      bytes.writeUInt32BE(await word(session, address + row * width + offset), offset);
    result.push(bytes.toString('latin1').split('\0')[0]!);
  }
  return result;
}

/**
 * Read protocol state while paused using the existing USB transport's legacy 400,000-instruction poll step.
 * Wall time only guards a hang: each control call (a status read, one step) must answer within `hangMs`, so an operation of any emulated length
 * (a closure reload with logging raised steps for minutes) ends when it ends, and a daemon that stops answering fails after one `hangMs`.
 */
export async function withPausedFxProtocol<T>(
  runtime: Pick<PatchedSession, 'session'>,
  operation: (dk: DkSession) => Promise<T>,
  { hangMs = PROGRESS_HANG_S * 1000 }: { hangMs?: number } = {},
): Promise<T> {
  const call = <R>(run: () => Promise<R>) => withinRuntimeDeadline(Date.now() + hangMs, run);
  const status = await call(() => runtime.session.status());
  if (status.mode !== 'paused') throw new Error('route protocol reads require a paused runtime');
  let active = true;
  // The daemon is paused: its emulated clock moves only by the transport's steps.
  const guarded = async <R>(method: string, params?: Record<string, unknown>) => {
    if (!active) throw new Error('route protocol is no longer active');
    const result = await call(() => runtime.session.client.call<R>(method, params));
    if (!active) throw new Error('route protocol is no longer active');
    return result;
  };
  const dk = new DkSession(new EmuUsbTransport(guarded, { stepInstructions: 400_000 }), {
    clock: steppedClock(
      () => call(() => runtime.session.status()),
      (instructions, limit) => guarded('step', { instructions, ...limit }),
      { hangMs: PROGRESS_HANG_S * 1000 },
    ),
  });
  try {
    return await operation(dk);
  } finally {
    active = false;
    dk.cancelPending();
  }
}

/** Shared ready/boot observations; scenario assertions retain their own capacity and routing expectations. */
export async function inspectFxBoot(
  runtime: PatchedSession,
  plan: RuntimePlan,
  expectedNames: string[],
  artifacts: string,
  tag: string,
  expectedResults = expectedNames.map(() => 0),
  readiness: { afterEpoch?: number; noServices?: boolean | string[] } = {},
) {
  const { session, dk } = runtime;
  validateRuntimePlan(plan, session);
  await bounded(() => session.client.call('pcm.tap', { action: 'start' }));
  await bounded(() => session.client.call('run.mode', { mode: 'free' }));
  await expectRuntimeUi(session, plan, artifacts, readiness);
  const boot = planSymbol(plan, 'DKRT_BOOT');
  let modules = await bounded(() => dk.modules());
  let results: number[] = [];
  try {
    await pollEmulated(
      session,
      async () => {
        modules = await bounded(() => dk.modules());
        results = await Promise.all(expectedResults.map(async (_, i) => (await word(session, boot + 40 + i * 4)) | 0));
        return { names: modules.map((module) => module.name), results };
      },
      (state) => JSON.stringify(state) === JSON.stringify({ names: expectedNames, results: expectedResults }),
      { emulatedMs: 30_000, intervalMs: 500, message: 'the expected modules and results' },
    );
  } catch (error) {
    throw new Error(`${(error as Error).message}${await moduleResultsNote(session, plan, results)}`);
  }
  const capacity = await bounded(() => dk.capacity());
  await drainInputs(session);
  await bounded(() => session.client.call('run.mode', { mode: 'paused' }));
  const fields = await Promise.all(Array.from({ length: 10 }, (_, i) => word(session, boot + i * 4)));
  // the symbols of the fx service file for this boot (`symbolsOf`): the runtime loads the file only when a selected module needs it, so a boot of machines
  // alone (or a preset with `noServices`) has none; any other boot without them fails here
  const needsFx = neededServices(expectedNames.map((id) => moduleArtifact(session.options.device, id))).some(
    (s) => s.service === 'fx',
  );
  await bindServiceSymbols(runtime, plan, 'fx', { expected: !dropsService(readiness.noServices, 'fx') && needsFx });
  expect(fields.slice(0, 4)).toEqual([0x444b4254, 1, 0, 0]);
  expect(fields.slice(7, 10)).toEqual([expectedResults.length, expectedNames.length, 1]);
  const status = await bounded(() => session.status());
  expect(status.mode).toBe('paused');
  expect(status.cf.input_pending).toBe(0);
  expect(status.scheduled_inputs).toBe(0);
  record(artifacts, tag, { fields, modules, results, capacity, status, load: session.loadResult });
  return { fields, modules, results, capacity, epoch: status.epoch };
}

/** DT2 retains the legacy selected-type readback and adjacent-list-position retries. */
export async function selectSine(runtime: Rt, profile: FxProfile): Promise<void> {
  const hint = runtime.session.options.device === 'dt2' ? 7 : 5;
  const sine = (await withPausedFxProtocol(runtime, (dk) => dk.modules())).find(
    (module) => module.name === 'test/sine',
  );
  expect(sine, 'sine is registered').toBeDefined();
  const want = sine!.types[0];
  expect(want).toBeDefined();
  for (const downs of runtime.session.options.device === 'dt2'
    ? [hint, hint + 1, hint - 1, hint + 2, hint + 3]
    : [hint]) {
    await pickSine(runtime, downs);
    if (runtime.session.options.device !== 'dt2') return;
    if ((((await word(runtime.session, profile.track_type_word)) >>> 8) & 0xff) === want) return;
  }
  expect(((await word(runtime.session, profile.track_type_word)) >>> 8) & 0xff, 'selected DT2 sine type').toBe(want);
}

/** One exact image/plan/write-watch policy per owned fixture. Independent cards reload in the same daemon. */
export function withPreparedFxSession(device: Device, scope: string, config: PreparedFxSessionOptions) {
  if (!Object.hasOwn(config.presets, config.initial)) throw new Error(`unknown initial route preset ${config.initial}`);
  const { name, inventory, modules, symbols, policy } = config.image;
  if (policy !== 'default' && policy !== 'fx-kit' && policy !== 'fx-routes')
    throw new Error('prepared FX image requires an explicit safety policy');
  let prepared: PreparedRuntimePlan;
  let profile: FxProfile;
  let artifacts: string;
  let watchOutput: string;
  let closed = 0;
  const baselines = new Map<string, RuntimeBaseline>();
  const overlays: string[] = [];
  const cardServices = new Set<string>();
  const epochs = new Set<number>();
  const claims = new RuntimeClaims();
  const rememberEpoch = (epoch: unknown) => {
    if (typeof epoch !== 'number') throw new Error('route status lacks epoch');
    epochs.add(epoch);
  };
  const collectEvidence = evidenceCollector(config, () => artifacts, overlays, rememberEpoch, evidence);
  const fixture = withReusablePatchedSession(
    {
      ...options(device),
      dsp: 'sharc', // effects run on the DSP
      runDirClaim: () => claimRunDir(device),
      env: async () => {
        artifacts = fs.mkdtempSync(path.join(os.tmpdir(), `digi-fx-${name}-${device}-`));
        console.info('FX route safety artifacts:', artifacts);
        prepared = await prepareRuntimePlanListedOffline(
          { device, firmware: FIRMWARE[device] },
          artifacts,
          artifacts,
          [...new Set([...symbols, 'DKRT_MEM'])],
          { modules },
        );
        planSymbol(prepared.plan, 'DKRT_BOOT');
        profile = fxProfile(device);
        record(artifacts, 'profile', profile);
        watchOutput = path.join(artifacts, 'writewatch.jsonl');
        const env = runtimeWatchEnv(prepared.planFile, watchOutput);
        record(artifacts, 'watch-environment', env);
        return env;
      },
    },
    {
      prepareBaseline: async (session) => {
        rememberEpoch((await bounded(() => session.status())).epoch);
        const binary = plusdriveBinary();
        if (!fs.existsSync(binary)) throw new Error(`prepare prebuilt plusdrive separately: ${binary}`);
        for (const [tag, preset] of Object.entries(config.presets)) {
          if (!/^[a-zA-Z0-9_-]+$/.test(tag)) throw new Error(`invalid route preset directory ${tag}`);
          if (
            new Set(preset.selection).size !== preset.selection.length ||
            preset.selection.some((file) => !inventory.some((_, index) => file === `modules/m${index}.dkm`))
          )
            throw new Error(`invalid route preset selection ${tag}`);
          const files = inventory.map((id, index) => ({ name: `m${index}.dkm`, file: moduleArtifact(device, id) }));
          // the services the inventory needs (fx.dks), go to digikit/services as packed, with the port file in digikit/ports; a preset with `noServices` leaves out all (`true`) or the named ones (the effect is refused)
          const services = neededServices(files.map((f) => f.file))
            .filter((needed) => !dropsService(preset.noServices, needed.service))
            .map((needed) => (cardServices.add(needed.service), needed))
            .map((needed) => ({ name: `${needed.service}.dks`, file: moduleArtifact(device, needed.moduleId) }));
          const port = services.length ? portFile(device) : undefined;
          // The card is built in WORK (`<work>/card/card.img`).
          const produce = async (work: string) => {
            // The seed stays in the card dir: tests read the built modules from it.
            const seed = path.join(work, 'card', 'seed');
            const destination = path.join(seed, 'digikit', 'modules');
            fs.mkdirSync(destination, { recursive: true });
            installSystemPackage(seed);
            for (const f of files) fs.copyFileSync(f.file, path.join(destination, f.name));
            const serviceDir = path.join(seed, 'digikit', 'services');
            fs.mkdirSync(serviceDir, { recursive: true });
            for (const f of services) fs.copyFileSync(f.file, path.join(serviceDir, f.name));
            if (port) {
              const portDir = path.join(seed, 'digikit', 'ports');
              fs.mkdirSync(portDir, { recursive: true });
              fs.copyFileSync(port.file, path.join(portDir, path.basename(port.name)));
            }
            fs.writeFileSync(path.join(seed, 'digikit', 'selection.txt'), preset.selection.join('\n') + '\n');
            const out = path.join(work, 'card', 'card.img');
            fs.mkdirSync(path.dirname(out), { recursive: true });
            const built = await exec(binary, ['build', seed, '-o', out, '--device', device], {
              cwd: root,
              timeout: 30_000, // host work is invisible to the emulator watchdog
            });
            record(artifacts, `card-${tag}`, { stdout: built.stdout, stderr: built.stderr });
            if (preset.settings?.length) {
              record(artifacts, `settings-${tag}`, seedSettingsCard(out, device, preset.settings));
            }
            return out;
          };
          // Every preset is built once into the card cache: equal inputs (the files, the selection and the seeded settings; the code that seeds them is among the
          // builder sources of the key) give the same card (and snapshot).
          const key = cardKey(device, {
            kind: 'fx-route-preset',
            modules: files.map((f) => ({ name: f.name, sha: fileSha(f.file) })),
            services: services.map((f) => ({ name: f.name, sha: fileSha(f.file) })),
            port: port ? fileSha(port.file) : undefined,
            selection: preset.selection,
            settings: preset.settings?.length ? preset.settings : undefined,
          });
          const cardImage = await cachedCard(key, produce);
          const boot = planSymbol(prepared.plan, 'DKRT_BOOT');
          if (!prepared.preparedImage) throw new Error('explicit route plan lacks prepared image identity');
          baselines.set(tag, {
            cardImage,
            preparedImage: prepared.preparedImage,
            guard: { protect: [{ lo: boot, hi: boot + 8, label: 'runtime boot identity' }], allow_pc: [] },
          });
        }
        return baselines.get(config.initial)!;
      },
      finishCase: async (runtime) => {
        await claims.note(runtime.session, prepared.plan);
        await collectEvidence(runtime, `case-${++closed}`);
      },
      tempDirs: () => [artifacts],
      afterClose: async () => {
        const results = await Promise.allSettled([
          (async () => {
            expectLifetimeSafety({ device, watchOutput, overlays, epochs, artifacts, policy, cardServices, claims });
          })(),
          (async () => record(artifacts, 'rendered-shots', renderShots(artifacts)))(),
        ]);
        const errors = results.filter((result) => result.status === 'rejected').map((result) => result.reason);
        if (errors.length === 1) throw errors[0];
        if (errors.length > 1) throw aggregate(errors, 'route lifetime safety and screenshot rendering failed');
      },
    },
    scope,
  );
  return {
    fixture,
    get plan() {
      return prepared.plan;
    },
    get artifacts() {
      return artifacts;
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
    baseline(tag: string): RuntimeBaseline {
      const baseline = baselines.get(tag);
      if (!baseline) throw new Error(`unknown or unprepared route preset ${tag}`);
      return baseline;
    },
    rememberEpoch,
    evidence: collectEvidence,
  };
}
