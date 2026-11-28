import { For, Show, batch, createMemo, createResource, createSignal, onCleanup, type JSX } from 'solid-js';
import type { CaptureSource, EffectTake } from '@digi/workbench-core/audition/capture.ts';
import { runEffectTargetTest } from '@digi/workbench-core/audition/effect-target-test.ts';
import { currentProjectSlot, restorePendingProject } from '@digi/workbench-core/audition/test-project.ts';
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
  const [testSlot, setTestSlot] = createSignal('');
  const [pending, { refetch: recheckPending }] = createResource(() => props.target.journal.read());
  // The original project is the one the device has loaded: shown, never typed.
  const [original, { refetch: recheckOriginal }] = createResource(
    () => props.target,
    async (target) => {
      try {
        return await currentProjectSlot(await target.binding.session(), registry);
      } catch {
        return undefined;
      }
    },
  );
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
  const chosenSlot = createMemo(() => slot(testSlot()));
  const canRun = () =>
    !!scenario()?.parsed && chosenSlot() !== undefined && saved() && !pending() && !props.busy && !reading();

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
    const release = props.beginOperation();
    if (!release) return;
    const chosen = chosenSlot();
    if (chosen === undefined) return;
    cancelWait = new AbortController();
    batch(() => {
      setRunning(true);
      setSaved(false);
      setResults([]);
      setReport(undefined);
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
        project: {
          plan: { testSlot: chosen, unsavedConfirmed: true },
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

  async function restore() {
    const release = props.beginOperation();
    if (!release) return;
    setRestoring(true);
    setError('');
    cancelWait = new AbortController();
    try {
      await restorePendingProject(await props.target.binding.session(), registry, props.target.journal, {
        // The emulator knows its slots; on a device the user loads the original project.
        restore: props.target.binding.target.kind === 'emulator' ? 'panel' : 'user',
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
      <Show when={pending()}>
        {(left) => (
          <div class="dsp-actions dsp-run">
            <p role="alert" class="dsp-fail">
              An earlier run left the test project (slot {left().testSlot + 1}) on a {left().device}. Your original
              project is slot {left().originalSlot + 1}.
            </p>
            <button type="button" class="btn sm" disabled={props.busy || restoring()} onClick={() => void restore()}>
              Restore original project {left().originalSlot + 1}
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
        The test creates a new project on the target and runs in it. Afterwards you load your original project again on
        the device, and the test waits for it. The test stops the transport.
      </p>
      <div class="dsp-actions dsp-run">
        <label>
          Test slot
          <input
            type="number"
            min="1"
            max="128"
            value={testSlot()}
            disabled={props.busy || reading()}
            onInput={(event) => setTestSlot(event.currentTarget.value)}
          />
        </label>
        <p>
          Original project (loaded on the device):{' '}
          {original.loading
            ? '…'
            : original() === undefined
              ? 'not readable'
              : original()! < 0
                ? 'none saved'
                : `slot ${original()! + 1}`}
        </p>
      </div>
      <p>
        The test project is saved in the test slot: choose a slot that is empty on the device. The test refuses a slot
        that holds a project.
      </p>
      <div class="dsp-actions dsp-run">
        <label>
          <input
            type="checkbox"
            checked={saved()}
            disabled={!scenario()?.parsed || props.busy || reading()}
            onChange={(event) => setSaved(event.currentTarget.checked)}
          />
          I have saved my current project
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
                    Test project saved in slot {project().testSlot + 1}
                    {project().testName ? ` (${project().testName})` : ''}: delete it when done.
                  </p>
                  <Show
                    when={project().restoration.outcome === 'fail'}
                    fallback={
                      <p>
                        Original project {project().originalSlot + 1} loaded again and verified (current slot read
                        back).
                      </p>
                    }
                  >
                    <p role="alert" class="dsp-fail">
                      Could not load the original project {project().originalSlot + 1}. {project().restoration.error}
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
