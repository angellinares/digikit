import { For, Show, batch, createEffect, createMemo, createResource, createSignal, on, onCleanup } from 'solid-js';
import { deviceNameOf, registry } from '@digi/workbench-core/data/device-profiles.ts';
import type { FsHost, Host } from '@digi/workbench-core/host/host.ts';
import type { TargetFixtureOutcome } from '@digi/workbench-core/host/target-fixture.ts';
import type { DspReportSource, SavedSession } from '@digi/workbench-core/host/session.ts';
import { readQualityReport, type QualityReport } from './quality-report';
import ComparisonView from './ComparisonView';
import FixtureAudio from './FixtureAudio';
import RigCaseList from './RigCaseList';
import LiveRigReport from './LiveRigReport';
import { createRigProgress, type RigProgress } from './rig-progress';
import Audition, { createAuditionState, type AuditionTarget } from './Audition';
import './dsp-page.css';

type OpenedReport = { root: string; folder?: string; report: QualityReport; sha256: string };

const fixtureDevices = registry.devices.filter((profile) => profile.acceptance?.readyDir);
type FixtureSelection = { module: string; device: string };
type FixtureResult = FixtureSelection &
  ({ folder: string; outcome: 'pass' | 'fail'; detail?: string | null } | { error: string });

const sourceName = (path: string) => path.split(/[\\/]/).slice(-2).join('/');
const reportFolder = (report: OpenedReport) => (report.folder ? `${report.root}/${report.folder}` : report.root);
const status = {
  open: 'Opening report…',
  history: 'Opening report…',
  run: 'Running SHARC rig checks…',
  restore: 'Opening saved DSP report…',
  save: 'Saving DSP to session…',
};
const failure = {
  open: 'Could not open the DSP report.',
  history: 'Could not open the DSP report.',
  run: 'Could not run the rig report.',
  restore: 'Could not open the saved DSP report.',
  save: 'Could not save DSP to the session.',
};

export default function DspPage(props: {
  active: boolean;
  fs: Pick<FsHost, 'pickFolder' | 'read'> & Partial<Pick<FsHost, 'saveLog'>>;
  rig?: Host['dspQuality'];
  /** Runs the prepared target fixture; absent when the host has no native fixture port. */
  runFixture?(
    module: string,
    device: string,
    control: { signal: AbortSignal; onProgress(line: string): void },
  ): Promise<TargetFixtureOutcome>;
  audition?: AuditionTarget | string;
  fixtureEmulator?: boolean;
  fixtureDevice?: string;
  session?: SavedSession;
  sessionBusy?: boolean;
  saveDsp?(module: string, source?: DspReportSource): Promise<void>;
  openTransfer(): void;
}) {
  const [reports, setReports] = createSignal(new Map<string, OpenedReport>());
  const [operation, setOperation] = createSignal<keyof typeof status>();
  const [liveRun, setLiveRun] = createSignal<RigProgress>();
  const [moduleId, setModuleId] = createSignal('');
  const [error, setError] = createSignal('');
  const [runErrors, setRunErrors] = createSignal(new Map<string, string>());
  const [latestError, setLatestError] = createSignal('');
  const [loadingLatest, setLoadingLatest] = createSignal(false);
  const [savedNote, setSavedNote] = createSignal('');
  const [selection, setSelection] = createSignal(0);
  const [catalog, { refetch: refreshCatalog }] = createResource(
    () => (props.active ? props.rig : undefined),
    async (rig) => {
      try {
        return { modules: await rig.listModules() };
      } catch (cause) {
        return { error: `Could not load modules. ${cause instanceof Error ? cause.message : String(cause)}` };
      }
    },
  );
  const choices = () => catalog()?.modules ?? [];
  const moduleChoice = () => choices().find((choice) => choice.id === moduleId());
  const canRun = () => !!props.rig && !catalog.loading && !!moduleChoice() && moduleChoice()?.hasRigCases !== false;
  const otherChoices = createMemo(() => {
    const ids = new Set([...reports().keys(), props.session?.document.dsp?.module, moduleId()]);
    return [...ids].filter((id): id is string => !!id && !choices().some((choice) => choice.id === id));
  });
  const opened = () => reports().get(moduleId());
  const selectedRun = () => {
    const run = liveRun();
    return run?.module === moduleId() ? run : undefined;
  };
  const visibleOperation = () => (operation() === 'run' && !selectedRun() ? undefined : operation());
  const [history, { refetch: refreshHistory }] = createResource(
    () => {
      const rig = props.rig;
      const module = moduleId();
      return props.active && rig && module ? { rig, module, session: props.session } : undefined;
    },
    async ({ rig, module }) => {
      try {
        return { reports: await rig.listReports(module) };
      } catch (cause) {
        return { error: `Could not find DSP reports. ${cause instanceof Error ? cause.message : String(cause)}` };
      }
    },
  );
  const historyReports = () => (history.loading ? [] : (history()?.reports ?? []));
  const openedFolder = () => {
    const current = opened();
    return current ? reportFolder(current) : '';
  };
  const [chosenFixtureDevice, setChosenFixtureDevice] = createSignal('');
  const [fixtureRun, setFixtureRun] = createSignal<FixtureSelection>();
  const [fixtureResult, setFixtureResult] = createSignal<FixtureResult>();
  const [fixtureProgress, setFixtureProgress] = createSignal<string[]>([]);
  let fixtureAbort: AbortController | undefined;
  const fixtureVisible = () => props.fixtureEmulator && !!props.runFixture;
  const loadedFixtureDevice = () => fixtureDevices.find(({ id }) => id === props.fixtureDevice);
  const fixtureDevice = () => loadedFixtureDevice()?.id ?? chosenFixtureDevice();
  const selectedFixtureResult = () => {
    const result = fixtureResult();
    if (result?.module === moduleId() && result.device === fixtureDevice()) return result;
  };
  const auditionBusy = createSignal(false);
  const audition = createMemo(
    on(
      () => [props.audition, moduleId(), props.session] as const,
      ([target, module]) =>
        target && typeof target !== 'string' && module ? createAuditionState(target, module, auditionBusy) : undefined,
    ),
  );
  const report = () => (selectedRun() ? undefined : opened()?.report);
  const reader = (folder?: string): Pick<FsHost, 'read'> =>
    folder ? { read: (root, file, head) => props.fs.read(root, `${folder}/${file}`, head) } : props.fs;
  const comparison = createMemo(() => {
    const current = opened();
    const pair = current?.report.comparisons[selection()];
    if (current && pair) return { root: current.root, fs: reader(current.folder), pair };
  });
  const totals = createMemo(() => {
    const cases = report()?.files.flatMap((file) => file.cases) ?? [];
    const checks = cases.flatMap((entry) => entry.checks);
    return {
      cases: cases.length,
      passedCases: cases.filter((entry) => entry.status === 'pass').length,
      checks: checks.length,
      passedChecks: checks.filter((check) => check.ok).length,
    };
  });
  let request = 0;
  let savedDsp: SavedSession['document']['dsp'];
  onCleanup(() => ++request);

  async function perform(kind: keyof typeof status, work: (current: () => boolean) => Promise<void>) {
    if (operation()) return;
    const id = ++request;
    const session = props.session;
    const module = moduleId();
    const current = () => id === request && session === props.session;
    setOperation(kind);
    setError('');
    setSavedNote('');
    try {
      await work(current);
    } catch (cause) {
      if (current()) {
        const message = `${failure[kind]} ${cause instanceof Error ? cause.message : String(cause)}`;
        if (kind === 'run') setRunErrors((previous) => new Map(previous).set(module, message));
        else if (kind === 'open' || moduleId() === module) setError(message);
      }
    } finally {
      if (current()) {
        batch(() => {
          if (kind === 'run') setLiveRun(undefined);
          setOperation(undefined);
        });
      }
    }
  }

  async function load(root: string, current: () => boolean, folder?: string, module?: string) {
    if (!current()) return;
    const next = await readQualityReport(reader(folder), root, folder?.slice('dsp/'.length));
    if (!current()) return;
    if (module && next.report.module !== module) throw new Error(`Expected a report for ${module}.`);
    const id = next.report.module;
    batch(() => {
      if (!moduleId() || (!props.rig && !props.session)) setModuleId(id);
      if (moduleId() === id) setSelection(0);
      setReports((previous) => new Map(previous).set(id, { root, folder, ...next }));
    });
  }

  createEffect(
    on(
      () => props.session,
      (session) => {
        ++request;
        const dsp = session?.document.dsp;
        savedDsp = dsp;
        batch(() => {
          setReports(new Map());
          setModuleId(dsp?.module ?? '');
          setSelection(0);
          setLiveRun(undefined);
          setOperation(undefined);
          setError('');
          setRunErrors(new Map());
          setSavedNote('');
        });
        if (session && dsp?.reportFolder)
          void perform('restore', (current) => load(session.root, current, dsp.reportFolder, dsp.module));
      },
    ),
  );

  onCleanup(() => fixtureAbort?.abort());

  createEffect(
    on(
      () => [props.active, historyReports(), opened(), visibleOperation()] as const,
      ([active, candidates, currentReport, busy]) => {
        setLoadingLatest(false);
        setLatestError('');
        if (!active || !candidates.length || currentReport || busy) return;
        const module = moduleId();
        const session = props.session;
        let cancelled = false;
        onCleanup(() => {
          cancelled = true;
        });
        const current = () =>
          !cancelled &&
          props.active &&
          moduleId() === module &&
          props.session === session &&
          !opened() &&
          !visibleOperation();
        setLoadingLatest(true);
        async function loadLatest() {
          let lastError = '';
          for (const candidate of candidates) {
            if (!current()) return;
            try {
              await load(candidate.folder, current, undefined, module);
              return;
            } catch (cause) {
              lastError = cause instanceof Error ? cause.message : String(cause);
            }
          }
          if (current()) setLatestError(`Could not open a DSP report. ${lastError}`);
        }
        void loadLatest().finally(() => {
          if (!cancelled) setLoadingLatest(false);
        });
      },
    ),
  );

  function openHistory(folder: string) {
    const module = moduleId();
    return perform('history', (current) => load(folder, () => current() && moduleId() === module, undefined, module));
  }

  async function runFixture() {
    const run = props.runFixture;
    const module = moduleId();
    const device = fixtureDevice();
    if (!fixtureVisible() || !run || !module || !device || fixtureRun()) return;
    const selection = { module, device };
    const abort = new AbortController();
    fixtureAbort = abort;
    batch(() => {
      setFixtureRun(selection);
      setFixtureResult(undefined);
      setFixtureProgress([]);
    });
    try {
      const outcome = await run(module, device, {
        signal: abort.signal,
        onProgress: (line) => setFixtureProgress((lines) => [...lines.slice(-4), line]),
      });
      setFixtureResult({ ...selection, ...outcome });
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setFixtureResult({ ...selection, error: `Could not run the target fixture. ${message}` });
    } finally {
      fixtureAbort = undefined;
      setFixtureRun(undefined);
    }
  }

  function openReport() {
    const visible = opened();
    return perform('open', async (current) => {
      const root = await props.fs.pickFolder({
        start: visible ? reportFolder(visible) : null,
        title: 'Choose a DSP quality report folder',
      });
      if (root) await load(root, current);
    });
  }

  function runReport() {
    const rig = props.rig;
    const module = moduleId();
    if (!rig || !module) return;
    return perform('run', async (current) => {
      if (runErrors().has(module)) {
        const next = new Map(runErrors());
        next.delete(module);
        setRunErrors(next);
      }
      const run = createRigProgress(module);
      setLiveRun(run);
      let receiving = true;
      let folder: string;
      try {
        ({ folder } = await rig.run(module, (event) => {
          if (receiving && current()) run.receive(event);
        }));
      } finally {
        receiving = false;
      }
      if (folder) {
        await load(folder, current, undefined, module);
        if (current() && moduleId() === module) void refreshHistory();
      }
    });
  }

  function saveToSession() {
    const save = props.saveDsp;
    const module = moduleId();
    if (!save || !module || props.sessionBusy) return;
    const report = opened();
    const existingFolder = savedDsp?.module === module ? savedDsp.reportFolder : undefined;
    const source =
      report && (!report.folder || report.folder !== existingFolder)
        ? { folder: reportFolder(report), sha256: report.sha256 }
        : undefined;
    return perform('save', async (current) => {
      await save(module, source);
      if (current()) {
        savedDsp = { module, reportFolder: source ? `dsp/${source.sha256}` : existingFolder };
        if (moduleId() === module)
          setSavedNote(report ? 'DSP report saved to session.' : 'DSP selection saved to session.');
      }
    });
  }

  return (
    <Show when={props.active}>
      <main class="dsp-page" aria-label="DSP quality">
        <header class="dsp-heading">
          <h2>DSP quality</h2>
          <div class="dsp-actions">
            <button type="button" class="btn primary sm" disabled={!!operation()} onClick={() => void openReport()}>
              Open report folder
            </button>
            <button type="button" class="btn sm" onClick={() => props.openTransfer()}>
              Install .dkm in Transfer
            </button>
          </div>
        </header>
        <Show when={props.rig || props.session}>
          <form
            class="dsp-run dsp-actions"
            onSubmit={(event) => {
              event.preventDefault();
              if (canRun()) void runReport();
            }}
          >
            <label>
              Module
              <select
                value={moduleId()}
                onChange={(event) => {
                  const module = event.currentTarget.value;
                  batch(() => {
                    setModuleId(module);
                    setSelection(0);
                    setError('');
                    setSavedNote('');
                  });
                }}
              >
                <option value="" disabled selected={!moduleId()}>
                  Choose a module
                </option>
                <For each={otherChoices()}>
                  {(id) => (
                    <option value={id} selected={id === moduleId()}>
                      {id}
                      {catalog.state === 'ready' && !catalog()?.error ? ' (unavailable)' : ''}
                    </option>
                  )}
                </For>
                <For each={choices()}>
                  {(choice) => (
                    <option value={choice.id} selected={choice.id === moduleId()}>
                      {choice.name} ({choice.id})
                    </option>
                  )}
                </For>
              </select>
            </label>
            <Show when={props.rig}>
              <button type="submit" class="btn sm" disabled={!!operation() || !canRun()}>
                Run rig report
              </button>
              <button type="button" class="btn sm" disabled={catalog.loading} onClick={() => void refreshCatalog()}>
                Refresh modules
              </button>
            </Show>
            <Show when={props.session && props.saveDsp}>
              <button
                type="button"
                class="btn sm"
                disabled={!!operation() || !!props.sessionBusy || !moduleId()}
                onClick={() => void saveToSession()}
              >
                Save to session
              </button>
            </Show>
          </form>
        </Show>
        <Show when={historyReports().length}>
          <div class="dsp-run dsp-actions">
            <label>
              Report history
              <select
                value={openedFolder()}
                disabled={!!operation()}
                onChange={(event) => {
                  const folder = event.currentTarget.value;
                  event.currentTarget.value = openedFolder();
                  if (historyReports().some((entry) => entry.folder === folder)) void openHistory(folder);
                }}
              >
                <Show when={!openedFolder()}>
                  <option value="" selected disabled>
                    Choose a report
                  </option>
                </Show>
                <Show when={openedFolder() && !historyReports().some((entry) => entry.folder === openedFolder())}>
                  <option value={openedFolder()} selected>
                    {opened()?.folder ? 'Saved session report' : sourceName(openedFolder())}
                  </option>
                </Show>
                <For each={historyReports()}>
                  {(entry) => (
                    <option value={entry.folder} selected={entry.folder === openedFolder()}>
                      {new Date(entry.modifiedAtMs).toLocaleString()} · {entry.outcome.toUpperCase()} ·{' '}
                      {sourceName(entry.folder)}
                    </option>
                  )}
                </For>
              </select>
            </label>
          </div>
        </Show>
        <Show when={props.rig}>
          <Show when={catalog.loading}>
            <p role="status">Loading modules…</p>
          </Show>
          <Show when={!catalog.loading && catalog()?.error}>
            <p class="dsp-fail" role="alert">
              {catalog()?.error}
            </p>
          </Show>
          <Show when={!catalog.loading && catalog()?.modules?.length === 0}>
            <p role="status">No source machines or effects found.</p>
          </Show>
          <Show when={moduleChoice()?.hasRigCases === false}>
            <p role="status">This module has no declarative rig cases.</p>
          </Show>
        </Show>
        <Show when={history.loading && moduleId()}>
          <p role="status">Finding DSP reports…</p>
        </Show>
        <Show when={loadingLatest()}>
          <p role="status">Opening latest DSP report…</p>
        </Show>
        <Show when={(!history.loading && moduleId() && history()?.error) || latestError()}>
          {(message) => (
            <p class="dsp-fail" role="alert">
              {message()}
            </p>
          )}
        </Show>
        <Show when={!selectedRun()?.state.stage && visibleOperation()}>
          {(kind) => <p role="status">{status[kind()]}</p>}
        </Show>
        <Show when={!selectedRun() && liveRun()}>{(run) => <p role="status">Running rig for {run().module}…</p>}</Show>
        <Show when={savedNote()}>
          <p role="status">{savedNote()}</p>
        </Show>
        <Show when={error() || runErrors().get(moduleId())}>
          {(message) => (
            <p class="dsp-fail" role="alert">
              {message()}
            </p>
          )}
        </Show>
        <Show when={fixtureVisible()}>
          <section class="dsp-card" aria-label="Target fixture">
            <h3>Target fixture</h3>
            <p>Runs in a separate emulator using the device's acceptance firmware.</p>
            <div class="dsp-actions dsp-run">
              <Show
                when={loadedFixtureDevice()}
                fallback={
                  <label>
                    Device
                    <select
                      value={fixtureDevice()}
                      onChange={(event) => setChosenFixtureDevice(event.currentTarget.value)}
                    >
                      <option value="" disabled selected={!fixtureDevice()}>
                        Choose a device
                      </option>
                      <For each={fixtureDevices}>
                        {({ id, name }) => (
                          <option value={id} selected={fixtureDevice() === id}>
                            {name}
                          </option>
                        )}
                      </For>
                    </select>
                  </label>
                }
              >
                {(profile) => <span>{profile().name}</span>}
              </Show>
              <button
                type="button"
                class="btn sm"
                disabled={!moduleChoice() || !fixtureDevice() || !!fixtureRun()}
                onClick={() => void runFixture()}
              >
                Run target test
              </button>
            </div>
            <Show when={fixtureRun()}>
              {(run) => (
                <p role="status">
                  Running {run().module} on {deviceNameOf(run().device)}…
                  <button type="button" class="btn sm" onClick={() => fixtureAbort?.abort()}>
                    Cancel
                  </button>
                </p>
              )}
            </Show>
            <Show when={fixtureRun() && fixtureProgress().length}>
              <ul class="dsp-progress" aria-label="Target test progress">
                <For each={fixtureProgress()}>{(line) => <li>{line}</li>}</For>
              </ul>
            </Show>
            <Show when={selectedFixtureResult()} keyed>
              {(result) =>
                'error' in result ? (
                  <p class="dsp-fail" role="alert">
                    {result.error}
                  </p>
                ) : (
                  <>
                    <p role="status">
                      <strong class={`dsp-${result.outcome}`}>{result.outcome.toUpperCase()}</strong>
                    </p>
                    <Show when={result.detail}>
                      <p class="dsp-fail" role="alert">
                        {result.detail}
                      </p>
                    </Show>
                    <p>
                      Artifacts <code>{result.folder}</code>
                    </p>
                    <FixtureAudio fs={props.fs} folder={result.folder} passed={result.outcome === 'pass'} />
                  </>
                )
              }
            </Show>
          </section>
        </Show>
        <Show when={props.audition}>
          <section class="dsp-card" aria-label="Selected target audition">
            <h3>Selected target audition</h3>
            <Show
              when={audition()}
              keyed
              fallback={<p>{typeof props.audition === 'string' ? props.audition : 'Choose a loaded send effect.'}</p>}
            >
              {(state) => <Audition state={state} showEmulatorTest={!fixtureVisible()} />}
            </Show>
          </section>
        </Show>
        <Show when={selectedRun()?.state.stage && selectedRun()} keyed>
          {(run) => <LiveRigReport run={run} />}
        </Show>
        <Show
          when={report()}
          keyed
          fallback={
            <Show when={!selectedRun()}>
              <Show when={moduleId()} fallback={<p>Choose a module or open a report folder.</p>}>
                <section class="dsp-card" aria-label="Module report">
                  <h3>{moduleId()}</h3>
                  <Show when={!history.loading && !loadingLatest()}>
                    <p>No DSP report open for this module.</p>
                  </Show>
                </section>
              </Show>
            </Show>
          }
        >
          {(quality) => (
            <>
              <section class="dsp-card" aria-label="Report summary">
                <div class="dsp-heading">
                  <h3>{quality.module}</h3>
                  <strong class={`dsp-${quality.outcome}`}>{quality.outcome.toUpperCase()}</strong>
                </div>
                <p>
                  {quality.scope} · {quality.sampleRate} Hz
                </p>
                <Show when={quality.diagnostics.length || quality.mediaDiagnostics?.length}>
                  <ul aria-label="Report diagnostics">
                    <For each={quality.diagnostics}>{(line) => <li>{line}</li>}</For>
                    <For each={quality.mediaDiagnostics}>{(line) => <li>{line}</li>}</For>
                  </ul>
                </Show>
              </section>
              <section class="dsp-card dsp-checks" aria-label="Baseline conformance">
                <h3>Baseline conformance</h3>
                <Show when={quality.baseline} keyed fallback={<p>Baseline conformance was not run in this report.</p>}>
                  {(baseline) => (
                    <>
                      <p>
                        <strong class={`dsp-${baseline.status}`}>{baseline.status.toUpperCase()}</strong>
                        {' · '}
                        {baseline.cases.filter((entry) => entry.status === 'pass').length} / {baseline.cases.length}{' '}
                        cases passed
                        {baseline.device ? ` · ${baseline.device.toUpperCase()} rig` : ''}
                      </p>
                      <Show when={baseline.message}>
                        <p>{baseline.message}</p>
                      </Show>
                      <Show when={baseline.cases.length}>
                        <details open={baseline.status !== 'pass'}>
                          <summary>Show baseline cases</summary>
                          <RigCaseList cases={baseline.cases} />
                        </details>
                      </Show>
                    </>
                  )}
                </Show>
              </section>
              <section class="dsp-card dsp-checks" aria-label="Module-specific checks">
                <h3>Module-specific checks</h3>
                <Show when={quality.files.length} fallback={<p>No module-specific checks in this report.</p>}>
                  <p>
                    {totals().passedCases} / {totals().cases} cases passed · {totals().passedChecks} / {totals().checks}{' '}
                    checks passed
                  </p>
                  <For each={quality.files}>
                    {(file) => (
                      <section>
                        <h4>{file.file}</h4>
                        <Show when={file.message}>
                          <p class="dsp-fail">{file.message}</p>
                        </Show>
                        <RigCaseList cases={file.cases} />
                      </section>
                    )}
                  </For>
                </Show>
              </section>
              <section class="dsp-card" aria-label="Listening comparisons">
                <h3>Listening comparisons</h3>
                <Show when={quality.comparisons.length} fallback={<p>No listening comparison in this report.</p>}>
                  <label class="dsp-select">
                    Comparison
                    <select value={selection()} onChange={(event) => setSelection(Number(event.currentTarget.value))}>
                      <For each={quality.comparisons}>
                        {(pair, index) => (
                          <option value={index()}>
                            {index() + 1}. {sourceName(pair.baseline.file)} → {sourceName(pair.candidate.file)}
                          </option>
                        )}
                      </For>
                    </select>
                  </label>
                  <Show when={comparison()} keyed>
                    {({ root, fs, pair }) => (
                      <ComparisonView fs={fs} root={root} comparison={pair} saveWav={props.fs.saveLog} />
                    )}
                  </Show>
                </Show>
              </section>
            </>
          )}
        </Show>
      </main>
    </Show>
  );
}
