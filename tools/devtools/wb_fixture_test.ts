import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import type { Registry } from '../../packages/devices/src/index.ts';
import { RuntimeEvents, waitClock } from '../../packages/dk-session/src/index.ts';
import { moduleDir } from '../../packages/sharc-rig-kit/src/spec.ts';
import { runEffectTargetTest } from '../../packages/workbench-core/src/audition/effect-target-test.ts';
import {
  DEFAULT_TARGET_AUDIO_CHECK,
  defaultSendScenario,
  parseTargetScenario,
  type TargetScenario,
} from '../../packages/workbench-core/src/audition/target-scenario.ts';
import { checkFixtureAudio } from '../../packages/workbench-core/src/audition/target-test.ts';
import { sessionEffects } from '../../packages/workbench-core/src/calibration/effects.ts';
import { sessionSetup } from '../../packages/workbench-core/src/calibration/rigsetup.ts';
import { emulatorAudio } from './reference_capture.ts';
import { withTargetFixture, type TargetFixture } from './target_test_fixture.ts';
import { stageSamplePool } from './target_test_sample.ts';
import { captureHost, panelControls, saveResult } from './wb_target_test.ts';

const probeMachine = 'test/sine';
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

interface Command {
  root: string;
  devices: Registry;
  module: string;
  device: string;
  out: string;
  format?: string;
  progress?: boolean;
}

async function setMachine({ session }: TargetFixture, machine: string) {
  const events = new RuntimeEvents(session, session.clock);
  await events.listen();
  await sessionSetup(session, events, session.clock)('machine', 1, machine);
  return { track: 1, machine };
}

function captureOn(fixture: TargetFixture, temp: string) {
  return captureHost(emulatorAudio(fixture.client.call.bind(fixture.client)), temp);
}

async function captureNote(fixture: TargetFixture, trigger: number, temp: string, signal: AbortSignal) {
  const { client, session } = fixture;
  const capture = captureOn(fixture, temp);
  const wait = async (ms: number) => {
    signal.throwIfAborted();
    await waitClock(session.clock, ms, { hangMs: 20_000 });
    signal.throwIfAborted();
  };
  const id = await capture.start({ kind: 'emulator', session: 0 });
  let complete = false;
  try {
    await wait(180);
    try {
      await client.inputButton(trigger, true);
      await wait(150);
    } finally {
      await client.inputButton(trigger, false);
    }
    await wait(1450);
    complete = true;
  } finally {
    if (!complete) await capture.finish(id, true);
  }
  return { pcm: await capture.finish(id, false), sampleRate: 48_000 as const };
}

function sendScenario(module: string, dir: string): TargetScenario {
  const target = path.join(dir, 'tests', 'target');
  const scripts = existsSync(target) ? readdirSync(target).filter((name) => name.endsWith('.toml')) : [];
  if (scripts.length > 1) throw new Error('The prepared fixture needs at most one target scenario under tests/target.');
  if (scripts.length === 1) {
    const scenario = parseTargetScenario(readFileSync(path.join(target, scripts[0]), 'utf8'));
    if (scenario.module !== module) throw new Error('The target scenario names a different module.');
    return scenario;
  }
  return defaultSendScenario(module);
}

export async function fixtureTestCommand(options: Command) {
  const { root, devices, module, device, format, progress } = options;
  const out = path.resolve(options.out);
  const abort = new AbortController();
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(13 * 60_000)]);
  const interrupt = () => abort.abort(new Error('Target fixture interrupted.'));
  const announce = (line: string) => {
    if (progress) console.error(line);
  };
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  try {
    const profile = devices.devices.find(({ id }) => id === device);
    if (!profile?.acceptance) throw new Error('Select a device with an acceptance firmware profile.');
    const os = profile.acceptance.firmware;
    const dir = moduleDir(module);
    const manifest = parseToml(readFileSync(path.join(dir, 'module.toml'), 'utf8')) as {
      module: { type: string; ports: string[] };
      conformance?: { fixtures: string[] };
    };
    const { type, ports } = manifest.module;
    if (type !== 'fx' && type !== 'machine') throw new Error('Target fixtures support machines and effects.');
    if (!ports.includes(`${device}-${os}`)) throw new Error(`${module} has no port for ${device} ${os}.`);
    const panel = panelControls(root, devices, device);
    if (!panel) throw new Error('This device has no compatible test panel controls.');

    mkdirSync(path.dirname(out), { recursive: true });
    mkdirSync(out);
    const temp = mkdtempSync(path.join(tmpdir(), 'digikit-target-capture-'));
    const samplePool = manifest.conformance?.fixtures?.includes('sample-pool') ?? false;
    const fixture = {
      root,
      module,
      device,
      out,
      signal,
      remote: type === 'fx',
      supportStore: [
        ...(module === probeMachine ? [] : [probeMachine + '*']),
        ...(samplePool ? ['test/track-select*'] : []),
      ],
    };
    type Step = {
      index: number;
      step: { action: string };
      outcome: 'pass' | 'fail';
      evidence?: object;
      error?: string;
    };
    type Take = Awaited<ReturnType<typeof captureNote>>;
    const result = {
      schema: 'dk.target-test/1',
      module,
      name: 'Prepared emulator fixture',
      outcome: 'pass' as 'pass' | 'fail',
      fixture: 'prepared-emulator',
      target: { device, os },
      steps: [] as Step[],
      takes: {} as Partial<Record<'dry' | 'wet', Take>>,
      error: undefined as string | undefined,
    };
    async function step<T extends object>(action: string, run: () => Promise<T>, evidence = true) {
      signal.throwIfAborted();
      announce(`${action}…`);
      const report: Step = { index: result.steps.length + 1, step: { action }, outcome: 'pass' };
      result.steps.push(report);
      try {
        const value = await run();
        if (evidence) report.evidence = value;
        announce(`${action} PASS`);
        return value;
      } catch (error) {
        report.outcome = 'fail';
        report.error = message(error);
        announce(`${action} FAIL · ${report.error}`);
        throw error;
      }
    }
    let send: Awaited<ReturnType<typeof runEffectTargetTest>> | undefined;
    try {
      announce(`Booting a private ${device} ${os} fixture`);
      const needsMasterBaseline = await withTargetFixture(fixture, async (link) => {
        const info = await link.session.info();
        if (info.safe_mode) throw new Error('The fixture boot entered safe mode.');
        await step('prepare-probe-machine', () => setMachine(link, probeMachine));
        const take = (kind: 'dry' | 'wet') =>
          step(`capture-${kind}`, () => captureNote(link, panel.trigger, temp, signal), false);
        if (type === 'machine') {
          result.takes.dry = await take('dry');
          await step('select-machine', () => setMachine(link, module));
          if (samplePool) {
            const storage = profile.storage?.samples;
            if (storage !== 'stock-rpc' && storage !== 'digikit') throw new Error('No compatible sample pool backend.');
            await step('prepare-sample-pool', () => stageSamplePool({ root, session: link.session, storage, signal }));
          }
          result.takes.wet = await take('wet');
          return false;
        }
        const effect = await step('verify-effect-route', () => sessionEffects(link.session)(module, 'default'));
        if (effect.route === 'master') {
          result.takes.wet = await take('wet');
          return true;
        }
        await step('open-track-send-page', async () => {
          if (panel.amp === undefined || panel.fx === undefined)
            throw new Error('The fixture panel needs AMP and FX keys.');
          for (const key of [panel.amp, panel.fx, panel.fx]) {
            signal.throwIfAborted();
            await link.client.inputButton(key, true);
            try {
              await waitClock(link.session.clock, 20, { hangMs: 20_000 });
            } finally {
              await link.client.inputButton(key, false);
            }
            await waitClock(link.session.clock, 350, { hangMs: 20_000 });
          }
          return { track: 1 };
        });
        send = await runEffectTargetTest(sendScenario(module, dir), {
          binding: {
            target: { kind: 'emulator' },
            check: () => {},
            beforeLeave: () => () => true,
            session: async () => link.session,
          },
          capture: captureOn(link, temp),
          source: { kind: 'emulator', session: 0 },
          devices,
          controls: () => panel,
          signal,
          onStep: ({ step, outcome, error }) =>
            announce(`${step.action} ${outcome.toUpperCase()}${error ? ' · ' + error : ''}`),
        });
        if (send.outcome === 'fail') {
          const screen = await link.client.framebufferGet().catch(() => undefined);
          if (screen?.data_b64) {
            writeFileSync(path.join(out, 'failure.oled'), Buffer.from(screen.data_b64, 'base64'), { flag: 'wx' });
          }
        }
        return false;
      });

      if (needsMasterBaseline) {
        announce(`Booting a private ${device} baseline fixture`);
        await withTargetFixture(
          fixture,
          async (link) => {
            await step('prepare-baseline-machine', () => setMachine(link, probeMachine));
            result.takes.dry = await step('capture-dry', () => captureNote(link, panel.trigger, temp, signal), false);
          },
          'baseline',
        );
      }

      if (!send) {
        const { dry, wet } = result.takes;
        if (!dry || !wet) throw new Error('The target fixture did not complete both captures.');
        await step('check-audio', async () => {
          const { evidence, error } = checkFixtureAudio(DEFAULT_TARGET_AUDIO_CHECK, dry, wet, type === 'fx');
          result.steps.at(-1)!.evidence = evidence;
          if (error) throw new Error(error);
          return evidence;
        });
      }
    } catch (error) {
      result.outcome = 'fail';
      result.error = message(error);
      announce(result.error);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }

    const report = send
      ? {
          ...result,
          ...send,
          outcome: result.error ? result.outcome : send.outcome,
          steps: [...result.steps, ...send.steps.map((step) => ({ ...step, index: step.index + result.steps.length }))],
        }
      : result;
    const { file, json } = saveResult(out, report);
    console.log(format === 'json' ? json : `${report.module} ${report.name}: ${report.outcome}\n${file}`);
    return report.outcome === 'pass' ? 0 : 1;
  } catch (error) {
    console.error('wb: ' + message(error));
    return 1;
  } finally {
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
  }
}
