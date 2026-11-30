import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type Session, type Device, type RuntimeBaseline } from '@digi/test-support';
import { withReusablePatchedSession } from '../reusable-session.ts';
import { record } from './artifacts.ts';
import { bounded } from './guest-access.ts';
import { plusdriveBinary } from './card-store.ts';
import { seededCard, serviceEntries } from './card-builder.ts';
import { FIRMWARE, claimRunDir, options } from './devices.ts';
import { moduleArtifact } from './module-artifact.ts';
import { cardPortFile } from './service-files.ts';
import { slotsFor } from './device-data.ts';
import { evidenceCollector, type RequireAudible } from './fx-evidence.ts';
import { RuntimeClaims } from './runtime-claims.ts';
import { expectLifetimeSafety } from './lifetime-safety.ts';
import { planSymbol, prepareRuntimePlanOffline, type RuntimePlan } from './runtime-plan.ts';
import { runtimeWatchEnv } from './write-safety.ts';
import { GAIN, SINE } from './fixtures.ts';

/** Native plusdrive owns all card/store/selection encoding. The cards are built once into the card cache and reused by their inputs. */
async function baseline(
  session: Session,
  plan: RuntimePlan,
  wet: boolean,
  artifacts: string,
  cardServices: Set<string>,
): Promise<RuntimeBaseline> {
  const tag = wet ? 'wet' : 'dry';
  const binary = plusdriveBinary();
  if (!fs.existsSync(binary))
    throw new Error(
      `prepare prebuilt plusdrive separately: ${binary}; this fixture also needs prepared sine and gain DKMs`,
    );
  const device = session.options.device;
  const files = [SINE, GAIN].map((id) => {
    try {
      return { name: `${id.split('/')[1]}.dkm`, file: moduleArtifact(device, id) };
    } catch (error) {
      throw new Error(`FX reuse needs prepared ${id} and the prebuilt native plusdrive card builder; ${String(error)}`);
    }
  });
  const selection = ['modules/sine.dkm', ...(wet ? ['modules/dyn-fx-gain.dkm'] : [])];
  // the services the gain effect needs (fx.dks) go on the card as packed, with the port file
  const services = serviceEntries(
    device,
    files.map((f) => f.file),
  );
  for (const entry of services) cardServices.add(entry.service);
  const cardImage = await seededCard(device, {
    kind: 'fx-live-reuse',
    modules: files,
    services,
    port: services.length ? cardPortFile(device) : undefined,
    selection,
    onBuilt: (log) => record(artifacts, `card-${tag}`, log),
  });
  const boot = planSymbol(plan, 'DKRT_BOOT');
  return {
    cardImage,
    // A targeted run-time invariant guard, not the legacy launch-time expansion write-watch/flush proof.
    guard: { protect: [{ lo: boot, hi: boot + 8, label: 'runtime boot identity' }], allow_pc: [] },
  };
}

export interface GainFxSessionOptions {
  initial?: 'dry' | 'wet';
  /** A patch set of the device file other than `emulator` (the sine and gain DKMs load as in any case). */
  patchSet?: string;
  /** Idle cases may be silent; guard, nonfinite, fault and overlay checks always remain mandatory. A suite that needs sound sets `true`. */
  requireAudible?: RequireAudible;
}

/** Fixed default-emulator sine/gain fixtures, sharing the existing owned Session lifecycle. */
export function withGainFxSession(device: Device, scope: string, config: GainFxSessionOptions = {}) {
  let plan: RuntimePlan;
  let dry: RuntimeBaseline;
  let wet: RuntimeBaseline;
  let artifacts: string;
  let closed = 0;
  let watchOutput: string;
  const overlays: string[] = [];
  const cardServices = new Set<string>();
  const epochs = new Set<number>();
  const claims = new RuntimeClaims();
  const rememberEpoch = (epoch: unknown) => {
    if (typeof epoch !== 'number') throw new Error('runtime status lacks epoch');
    epochs.add(epoch);
  };
  const slots = slotsFor(device);
  const collectEvidence = evidenceCollector(config, () => artifacts, overlays, rememberEpoch);
  const fixture = withReusablePatchedSession(
    {
      ...options(device),
      dsp: 'sharc', // effects run on the DSP
      patchSet: config.patchSet,
      runDirClaim: () => claimRunDir(device),
      env: async () => {
        artifacts = fs.mkdtempSync(path.join(os.tmpdir(), `digi-fx-reuse-${device}-`));
        console.info('FX safety artifacts:', artifacts);
        const prepared = await prepareRuntimePlanOffline(
          { device, firmware: FIRMWARE[device], runtime: { patchSet: config.patchSet } },
          artifacts,
          artifacts,
          ['DKRT_BOOT', 'DKRT_MEM', 'fx.rows', '_dl_area'],
        );
        plan = prepared.plan;
        watchOutput = path.join(artifacts, 'writewatch.jsonl');
        const env = runtimeWatchEnv(prepared.planFile, watchOutput);
        record(artifacts, 'watch-environment', env);
        return env;
      },
    },
    {
      prepareBaseline: async (session) => {
        rememberEpoch((await bounded(() => session.status())).epoch);
        dry = await baseline(session, plan, false, artifacts, cardServices);
        wet = await baseline(session, plan, true, artifacts, cardServices);
        return config.initial === 'wet' ? wet : dry;
      },
      finishCase: async (runtime) => {
        await claims.note(runtime.session, plan);
        await collectEvidence(runtime, `case-${++closed}`);
      },
      tempDirs: () => [artifacts],
      afterClose: async () => {
        expectLifetimeSafety({
          device,
          watchOutput,
          overlays,
          epochs,
          artifacts,
          policy: 'default',
          cardServices,
          claims,
        });
      },
    },
    scope,
  );
  return {
    fixture,
    get plan() {
      return plan;
    },
    get artifacts() {
      return artifacts;
    },
    get slots() {
      return slots;
    },
    get dry() {
      return dry;
    },
    get wet() {
      return wet;
    },
    rememberEpoch,
    evidence: collectEvidence,
  };
}
