import { For, Show, batch, createMemo, createResource, createSignal, onCleanup, type JSX } from 'solid-js';
import type { CaptureSource, EffectTake } from '@digi/workbench-core/audition/capture.ts';
import {
  flowModules,
  planProvision,
  provision,
  provisionText,
  type ProvisionNeed,
  type ProvisionPort,
} from '@digi/workbench-core/audition/provision.ts';
import { runEffectTargetTest, type TargetArtifacts } from '@digi/workbench-core/audition/effect-target-test.ts';
import { projectLabel } from '@digi/workbench-core/audition/project-panel.ts';
import { currentProject, restorePendingProject } from '@digi/workbench-core/audition/test-project.ts';
import {
  TARGET_SCRIPT_LIMIT,
  defaultSendScenario,
  parseTargetScenario,
  type TargetStep,
} from '@digi/workbench-core/audition/target-scenario.ts';
import { registry } from '@digi/workbench-core/data/device-profiles.ts';
import { panels } from '@digi/workbench-core/data/faceplates.ts';
import type { AuditionTarget } from './Audition';

type Script = { name: string; text: string };
type TargetReport = Awaited<ReturnType<typeof runEffectTargetTest>>;
type StepResult = TargetReport['steps'][number];
type Takes = NonNullable<TargetReport['takes']>;
/** The name the journal recorded for the original project's slot. */
const originalName = (left: { originalSlot: number; slots: { slot: number; name: string }[] }) =>
  left.slots.find((entry) => entry.slot === left.originalSlot)?.name;
const message = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

function stepLabel(step: TargetStep): string {
  switch (step.action) {
    case 'verify-effect':
      return 'Verify active send effect';
    case 'set-send':
      return `Set Track 1 send to ${step.value}`;
    case 'capture':
      return `Capture ${step.take}`;
    case 'check':
      return `Check ${step.kind} of ${step.take}`;
  }
}

function withoutPcm(take: EffectTake | undefined) {
  if (!take) return;
  const { pcm, ...metadata } = take;
  return { ...metadata, frames: pcm.byteLength / 8 };
}

export default function TargetTest(props: {
  target: AuditionTarget;
  source: CaptureSource;
  module: string;
  busy: boolean;
  beginOperation(): (() => void) | undefined;
  renderTakes(takes: Takes): JSX.Element;
  /** Transfer's view and install of the connected device; without it the device's setup is not checked. */
  provision?: ProvisionPort;
}) {
  const lifetime = new AbortController();
  onCleanup(() => lifetime.abort());
  const [catalog] = createResource(async () => {
    try {
      return { scripts: (await props.target.listScenarios?.(props.module)) ?? [] };
    } catch (cause) {
      return { scripts: [], error: `Could not list target scripts. ${message(cause)}` };
    }
  });
  const [selected, setSelected] = createSignal('0');
  const [opened, setOpened] = createSignal<Script>();
  const [saved, setSaved] = createSignal(false);
  const [keep, setKeep] = createSignal(false);
  const [testSlot, setTestSlot] = createSignal('');
  const [pending, { refetch: recheckPending }] = createResource(() => props.target.journal.read());
  // The original project is the one the device has loaded: shown with its name, never typed.
  const [original, { refetch: recheckOriginal }] = createResource(
    () => props.target,
    async (target) => {
      try {
        return await currentProject(await target.binding.session(), registry);
      } catch {
        return undefined;
      }
    },
  );
  // The flow's modules and the module under test: current and loaded, or the user is asked before they are installed.
  const [setup, { refetch: recheckSetup }] = createResource(
    () => props.provision,
    async (port) => {
      try {
        const rows = await port.rows();
        const flow = flowModules(rows);
        if (!flow.ok) return flow;
        const plan = planProvision(rows, [...flow.ids, props.module]);
        return plan.ok ? { ...plan, ids: flow.ids, carrier: flow.carrier } : plan;
      } catch (cause) {
        return { ok: false as const, error: `Could not read the device's modules. ${message(cause)}` };
      }
    },
  );
  const [provisioning, setProvisioning] = createSignal(false);
  const setupReady = () =>
    !props.provision ||
    (() => {
      const plan = setup();
      return !!plan?.ok && plan.needed.length === 0;
    })();
  const [artifacts, setArtifacts] = createSignal<TargetArtifacts>();
  const [restoring, setRestoring] = createSignal(false);
  const [notice, setNotice] = createSignal<string>();
  let cancelWait: AbortController | undefined;
  const [reading, setReading] = createSignal(false);
  const [running, setRunning] = createSignal(false);
  const [results, setResults] = createSignal<StepResult[]>([]);
  const [report, setReport] = createSignal<TargetReport>();
  const [error, setError] = createSignal('');
  let input!: HTMLInputElement;

  const scripts = () => catalog()?.scripts ?? [];
  const scenario = createMemo(() => {
    const script = selected() === 'file' ? opened() : scripts()[Number(selected())];
    if (!script) {
      if (selected() !== 'file' && !catalog.loading && !catalog()?.error)
        return { parsed: defaultSendScenario(props.module) };
      return;
    }
    try {
      const parsed = parseTargetScenario(script.text);
      if (parsed.module !== props.module)
        throw new Error(`Select ${parsed.module} to run this script. The selected module is ${props.module}.`);
      return { parsed };
    } catch (cause) {
      return { error: `${script.name} · ${message(cause)}` };
    }
  });
  // Slots are 1 to 128 on the device's own screens; the flow takes them 0-based.
  const slot = (text: string) => (/^\d+$/.test(text) && +text >= 1 && +text <= 128 ? +text - 1 : undefined);
  // Empty: the flow picks the highest empty slot; a typed slot must be valid (the flow refuses an occupied one).
  const slotValid = () => !keep() || testSlot().trim() === '' || slot(testSlot().trim()) !== undefined;
  // The current project has a slot of its own that the flow can save to.
  const saveable = () => (original()?.slot ?? -1) >= 0;
  const canRun = () =>
    setupReady() &&
    !provisioning() &&
    !!scenario()?.parsed &&
    slotValid() &&
    saveable() &&
    saved() &&
    !pending() &&
    !props.busy &&
    !reading();

  function select(script: string) {
    batch(() => {
      setSelected(script);
      setResults([]);
      setReport(undefined);
      setError('');
    });
  }

  async function open(file: File) {
    if (props.busy || reading()) return;
    select('file');
    setOpened(undefined);
    setReading(true);
    try {
      if (!/\.toml$/i.test(file.name)) throw new Error('Choose a .toml target script.');
      if (file.size > TARGET_SCRIPT_LIMIT) throw new Error('Target scenario exceeds 64 KiB.');
      const text = await file.text();
      if (!lifetime.signal.aborted) setOpened({ name: file.name, text });
    } catch (cause) {
      if (!lifetime.signal.aborted) setError(`Could not open script. ${message(cause)}`);
    } finally {
      if (!lifetime.signal.aborted) setReading(false);
    }
  }

  async function run() {
    const parsed = scenario()?.parsed;
    if (!parsed || !canRun()) return;
    const checkTakes = props.target.checkTakes;
    if (!checkTakes) {
      setError('This host cannot evaluate the checks of a target test.');
      return;
    }
    const flow = setup();
    const projectCarrier = flow?.ok ? flow.carrier : undefined;
    if (!projectCarrier) {
      setError('The module that brings in the project service is unknown: the library is not readable here.');
      return;
    }
    const release = props.beginOperation();
    if (!release) return;
    const chosen = keep() ? slot(testSlot().trim()) : undefined;
    cancelWait = new AbortController();
    batch(() => {
      setRunning(true);
      setSaved(false);
      setResults([]);
      setReport(undefined);
      setArtifacts(undefined);
      setError('');
    });
    try {
      const signal = lifetime.signal;
      const result = await runEffectTargetTest(parsed, {
        binding: props.target.binding,
        capture: props.target.capture,
        source: props.source,
        devices: registry,
        checkTakes,
        midi: props.target.midi,
        publish: props.target.publishRun && { port: props.target.publishRun, onArtifacts: setArtifacts },
        project: {
          plan: { keep: keep(), testSlot: chosen, saveApproved: true, projectCarrier },
          journal: props.target.journal,
          onNotice: setNotice,
          cancelRestore: cancelWait.signal,
        },
        controls: (device) => {
          const panel = panels[device];
          const trigger = panel?.keys.find((key) => key.style === 'trig' && key.legend === '1')?.code;
          const sendEncoder = panel?.knobs.find((knob) => knob.label === 'A')?.encoder;
          if (trigger !== undefined && sendEncoder !== undefined) return { trigger, sendEncoder };
        },
        signal,
        playbackClock: props.target.playbackClock?.(signal),
        onStep(result) {
          if (!signal.aborted) setResults((prior) => [...prior, result]);
        },
      });
      if (!signal.aborted) setReport(result);
    } catch (cause) {
      if (!lifetime.signal.aborted) setError(message(cause));
    } finally {
      batch(() => {
        setRunning(false);
        setNotice(undefined);
        release();
      });
      void recheckPending();
      void recheckOriginal();
    }
  }

  async function install() {
    const port = props.provision;
    const plan = setup();
    if (!port || !plan?.ok || !plan.needed.length) return;
    const release = props.beginOperation();
    if (!release) return;
    setProvisioning(true);
    setError('');
    try {
      await provision(port, [...plan.ids, props.module], plan.needed);
    } catch (cause) {
      if (!lifetime.signal.aborted) setError(`Could not set up the device. ${message(cause)}`);
    } finally {
      batch(() => {
        setProvisioning(false);
        release();
      });
      void recheckSetup();
      void recheckPending();
      void recheckOriginal();
    }
  }

  async function restore() {
    const release = props.beginOperation();
    if (!release) return;
    setRestoring(true);
    setError('');
    cancelWait = new AbortController();
    try {
      await restorePendingProject(await props.target.binding.session(), registry, props.target.journal, {
        signal: AbortSignal.any([lifetime.signal, cancelWait.signal]),
        onNotice: setNotice,
      });
    } catch (cause) {
      if (!lifetime.signal.aborted) setError(`Could not restore the original project. ${message(cause)}`);
    } finally {
      batch(() => {
        setRestoring(false);
        setNotice(undefined);
        release();
      });
      void recheckPending();
      void recheckOriginal();
    }
  }

  async function save(current: TargetReport) {
    setError('');
    const { takes, ...body } = current;
    const summary = takes ? { ...body, takes: { dry: withoutPcm(takes.dry), wet: withoutPcm(takes.wet) } } : body;
    const stem = current.module.replace(/[^a-z0-9_-]+/gi, '-');
    try {
      await props.target.saveWav(
        new TextEncoder().encode(JSON.stringify(summary, null, 2) + '\n'),
        `${stem}-target-test.json`,
      );
    } catch (cause) {
      if (!lifetime.signal.aborted) setError(`Could not save target report. ${message(cause)}`);
    }
  }

  return (
    <section aria-label="Target test">
      <h4>Target test</h4>
      <div class="dsp-actions dsp-run">
        <Show when={scripts().length || opened()}>
          <label>
            Script
            <select
              value={selected()}
              disabled={props.busy || reading()}
              onChange={(event) => select(event.currentTarget.value)}
            >
              <For each={scripts()}>
                {(script, index) => (
                  <option value={index()} selected={selected() === String(index())}>
                    {script.name}
                  </option>
                )}
              </For>
              <Show
                when={opened()}
                fallback={
                  <option value="file" disabled selected={selected() === 'file'}>
                    Choose a script
                  </option>
                }
              >
                {(script) => (
                  <option value="file" selected={selected() === 'file'}>
                    {script().name}
                  </option>
                )}
              </Show>
            </select>
          </label>
        </Show>
        <input
          ref={input}
          type="file"
          accept=".toml"
          hidden
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = '';
            if (file) void open(file);
          }}
        />
        <button type="button" class="btn sm" disabled={props.busy || reading()} onClick={() => input.click()}>
          Open script…
        </button>
      </div>
      <Show when={scenario()?.parsed && selected() !== 'file' && !scripts().length}>
        <p>Using the default Track 1 send test.</p>
      </Show>
      <Show when={catalog.loading || reading()}>
        <p role="status">{reading() ? 'Opening target script…' : 'Finding module target scripts…'}</p>
      </Show>
      <Show when={catalog()?.error}>
        {(reason) => (
          <p class="dsp-fail" role="alert">
            {reason()}
          </p>
        )}
      </Show>
      <Show when={scenario()?.error || error()}>
        {(reason) => (
          <p class="dsp-fail" role="alert">
            {reason()}
          </p>
        )}
      </Show>
      <Show when={setup()}>
        {(plan) => (
          <Show
            when={plan().ok ? (plan() as { needed: ProvisionNeed[] }).needed : undefined}
            fallback={
              <p class="dsp-fail" role="alert">
                {(plan() as { error: string }).error}
              </p>
            }
          >
            {(needed) => (
              <Show when={needed().length}>
                <div class="dsp-actions dsp-run">
                  <p role="alert">
                    {provisionText(needed())} (
                    {needed()
                      .map((n) => `${n.id}: ${n.why}`)
                      .join('; ')}
                    )
                  </p>
                  <button
                    type="button"
                    class="btn sm"
                    disabled={props.busy || provisioning() || running()}
                    onClick={() => void install()}
                  >
                    {provisioning() ? 'Installing…' : 'Install and restart'}
                  </button>
                </div>
              </Show>
            )}
          </Show>
        )}
      </Show>
      <Show when={pending()}>
        {(left) => (
          <div class="dsp-actions dsp-run">
            <p role="alert" class="dsp-fail">
              An earlier run left{' '}
              {left().testSlot >= 0 ? `the test project (slot ${left().testSlot + 1})` : 'its new test project'} on a{' '}
              {left().device}. Your original project is {projectLabel(left().originalSlot, originalName(left()))}.
            </p>
            <button type="button" class="btn sm" disabled={props.busy || restoring()} onClick={() => void restore()}>
              Restore original project {projectLabel(left().originalSlot, originalName(left()))}
            </button>
          </div>
        )}
      </Show>
      <Show when={notice()}>
        {(text) => (
          <div class="dsp-actions dsp-run">
            <p role="status">{text()}</p>
            <button type="button" class="btn sm" onClick={() => cancelWait?.abort()}>
              Stop waiting
            </button>
          </div>
        )}
      </Show>
      <p>
        The test first saves your current project to its own slot, then creates a new project on the target and runs in
        it. Nothing is saved except your own project: Workbench then loads your original project back on the device and
        discards the test project (the device asks whether to proceed because the changes will be lost, and Workbench
        confirms, only for the project the test created). If the device does not allow that, it asks you to load your
        project yourself and waits. The test stops the transport.
      </p>
      <div class="dsp-actions dsp-run">
        <label>
          <input
            type="checkbox"
            checked={keep()}
            disabled={props.busy || reading()}
            onChange={(event) => setKeep(event.currentTarget.checked)}
          />
          Keep the test project (saved to the highest empty slot)
        </label>
        <Show when={keep()}>
          <label>
            Test slot (optional, empty: highest empty slot)
            <input
              type="number"
              min="1"
              max="128"
              value={testSlot()}
              disabled={props.busy || reading()}
              onInput={(event) => setTestSlot(event.currentTarget.value)}
            />
          </label>
        </Show>
        <p>
          Current project (loaded on the device):{' '}
          {original.loading
            ? '…'
            : original() === undefined
              ? 'not readable'
              : original()!.slot < 0
                ? 'none saved'
                : projectLabel(original()!.slot, original()!.name)}
        </p>
      </div>
      <Show when={keep()}>
        <p>The test slot must be empty on the device: the test refuses a slot that holds a project.</p>
      </Show>
      <div class="dsp-actions dsp-run">
        <label>
          <input
            type="checkbox"
            checked={saved()}
            disabled={!scenario()?.parsed || !saveable() || props.busy || reading()}
            onChange={(event) => setSaved(event.currentTarget.checked)}
          />
          {saveable()
            ? `Save project ${original()!.slot + 1} (${original()!.name ?? ''}) now, then run the test`
            : 'Save the current project now'}
        </label>
        <button type="button" class="btn sm" disabled={!canRun()} onClick={() => void run()}>
          Run target test
        </button>
      </div>
      <Show when={scenario()?.parsed}>
        {(parsed) => (
          <>
            <Show when={running()}>
              <p role="status">
                Running step {Math.min(results().length + 1, parsed().steps.length)} of {parsed().steps.length} ·{' '}
                {parsed().name}
              </p>
            </Show>
            <ol>
              <For each={parsed().steps}>
                {(step, index) => {
                  const result = () => results()[index()];
                  return (
                    <li>
                      {stepLabel(step)}
                      <Show when={result()}>
                        {(done) => (
                          <>
                            {' · '}
                            <strong class={`dsp-${done().outcome}`}>{done().outcome.toUpperCase()}</strong>
                            <Show when={done().error}>{(reason) => <p>{reason()}</p>}</Show>
                            <Show when={done().evidence}>
                              {(evidence) => (
                                <details>
                                  <summary>Step evidence</summary>
                                  <pre>{JSON.stringify(evidence(), null, 2)}</pre>
                                </details>
                              )}
                            </Show>
                          </>
                        )}
                      </Show>
                    </li>
                  );
                }}
              </For>
            </ol>
          </>
        )}
      </Show>
      <Show when={artifacts()}>
        {(saved) => (
          <>
            <Show when={saved().folder}>
              {(folder) => (
                <p role="status">
                  Takes and report saved in {folder()}{' '}
                  <Show when={props.target.openRunFolder}>
                    {(open) => (
                      <button
                        type="button"
                        onClick={() =>
                          void open()(folder().split(/[\\/]/).pop() ?? '').catch((cause) => setError(message(cause)))
                        }
                      >
                        Open report folder
                      </button>
                    )}
                  </Show>
                </p>
              )}
            </Show>
            <Show when={saved().error}>
              {(reason) => (
                <p class="dsp-fail" role="alert">
                  Could not save the takes and report. {reason()}
                </p>
              )}
            </Show>
          </>
        )}
      </Show>
      <Show when={report()} keyed>
        {(current) => (
          <>
            <div class="dsp-actions dsp-run">
              <p role="status">
                {current.name} · <strong class={`dsp-${current.outcome}`}>{current.outcome.toUpperCase()}</strong>
              </p>
              <button type="button" class="btn sm" onClick={() => void save(current)}>
                Save target report
              </button>
            </div>
            <Show when={current.project}>
              {(project) => (
                <>
                  <ol>
                    <For each={project().steps}>
                      {(step) => (
                        <li>
                          {step.action} · <strong class={`dsp-${step.outcome}`}>{step.outcome.toUpperCase()}</strong>
                          <Show when={step.error}>{(reason) => <p>{reason()}</p>}</Show>
                        </li>
                      )}
                    </For>
                  </ol>
                  <p>
                    {project().testSlot >= 0
                      ? `Test project saved in ${projectLabel(project().testSlot, project().testName)}: delete it when done.`
                      : 'The test project was discarded.'}
                  </p>
                  <Show
                    when={project().restoration.outcome === 'fail'}
                    fallback={
                      <p>
                        Original project {projectLabel(project().originalSlot, project().originalName)} loaded again and
                        verified (current slot read back).
                      </p>
                    }
                  >
                    <p role="alert" class="dsp-fail">
                      Could not load the original project {projectLabel(project().originalSlot, project().originalName)}
                      . {project().restoration.error}
                    </p>
                  </Show>
                </>
              )}
            </Show>
            <Show when={current.restoration.error}>
              {(error) => (
                <p role="alert" class="dsp-fail">
                  Could not restore send to {current.restoration.initial}. {error()}
                </p>
              )}
            </Show>
            <Show when={current.restoration.observed !== undefined}>
              <p>Track 1 send restored to {current.restoration.observed}.</p>
            </Show>
            <Show when={!props.busy && current.takes} keyed>
              {props.renderTakes}
            </Show>
          </>
        )}
      </Show>
    </section>
  );
}
