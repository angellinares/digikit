import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { type Device, repoRoot, type RuntimeBaseline } from '@digi/test-support';
import { aggregate } from '../aggregate-error.ts';
import { withReusablePatchedSession } from '../reusable-session.ts';
import { record } from './artifacts.ts';
import { cachedCard, cardKey, fileSha } from './card-cache.ts';
import { plusdriveBinary } from './card-store.ts';
import { installSystemPackage } from './system-package.ts';
import { FIRMWARE, claimRunDir } from './devices.ts';
import { moduleArtifact } from './module-artifact.ts';
import { neededServices, portFile } from './service-files.ts';
import { bounded } from './guest-access.ts';
import { evidence, evidenceCollector, type RequireAudible } from './fx-evidence.ts';
import { options } from './devices.ts';
import { RuntimeClaims } from './runtime-claims.ts';
import { expectLifetimeSafety } from './lifetime-safety.ts';
import { planSymbol, prepareRuntimePlanListedOffline, type PreparedRuntimePlan } from './runtime-plan.ts';
import { fxProfile, type FxProfile } from './device-data.ts';
import { seedSettingsCard } from './project-kit.ts';
import { runtimeWatchEnv } from './write-safety.ts';
import { renderShots } from '@digi/test-support';

import { dropsService } from './fx-service-drop.ts';

export type { FxProfile };
// The helpers moved to files of their own; importers still reach them here.
export { dropsService } from './fx-service-drop.ts';
export { drainInputs } from './input-drain.ts';
export { shot } from './fx-shot.ts';
export { readTextRows } from './text-rows.ts';
export { withPausedFxProtocol } from './paused-fx-protocol.ts';
export { inspectFxBoot } from './fx-boot-inspection.ts';
export { selectSine } from './sine-selection.ts';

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
