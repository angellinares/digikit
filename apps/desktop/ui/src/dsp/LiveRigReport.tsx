import { For, Index, Show, createMemo } from 'solid-js';
import type { RigSection, RigStage } from '@digi/workbench-core/host/dsp-quality.ts';
import { RigCheckDetails } from './RigCaseList';
import type { LiveRigCase, RigProgress } from './rig-progress';

const stageLabel: Record<RigStage, string> = {
  preparing: 'Preparing SHARC rig…',
  baseline: 'Running baseline conformance…',
  moduleChecks: 'Running module-specific checks…',
  listening: 'Rendering listening comparisons…',
  writing: 'Writing DSP report…',
};

const sections = [
  ['baseline', 'Baseline conformance'],
  ['moduleChecks', 'Module-specific checks'],
  ['listening', 'Listening comparisons'],
] as const;

function CaseRow(props: { entry: LiveRigCase; section: RigSection }) {
  const entry = props.entry;
  const status = () => entry.result?.status;
  const tap = () => entry.result?.tap ?? entry.plan.tap;
  const blockTotal = () => entry.blocks?.total ?? entry.plan.totalBlocks;
  const blocksCompleted = () =>
    entry.result?.counts?.blocks ?? (status() === 'pass' ? blockTotal() : entry.blocks?.completed) ?? 0;
  const checks = createMemo(() => {
    const names = entry.plan.checkNames ?? [];
    const results = entry.result?.checks ?? entry.checks;
    return Array.from({ length: Math.max(names.length, results.length) }, (_, index) => {
      const name = names[index];
      const result =
        props.section === 'baseline' && name ? results.find((check) => check?.kind === name) : results[index];
      return name || result ? { name, result } : undefined;
    });
  });
  return (
    <details open={status() ? status() === 'fail' || status() === 'error' : entry.started}>
      <summary>
        <strong class={`dsp-${status() ?? 'skip'}`}>
          {status()?.toUpperCase() ?? (entry.started ? 'Running' : 'Queued')}
        </strong>
        <span>
          {entry.plan.name} · {entry.plan.device ?? entry.result?.device ?? 'shared rig'}
          {tap() ? ` · ${tap()}` : ''}
        </span>
        <Show when={blockTotal() !== undefined}>
          <span class="dsp-count">
            {blocksCompleted()} / {blockTotal()} blocks
          </span>
        </Show>
      </summary>
      <Show when={entry.result?.message}>
        <p>{entry.result?.message}</p>
      </Show>
      <Index each={checks()}>
        {(check) => (
          <Show when={check()}>
            {(item) => (
              <Show
                when={item().result}
                fallback={
                  <p>
                    {item().name}{' '}
                    <span class="dsp-count">{entry.result ? 'Not run' : entry.started ? 'Pending' : 'Queued'}</span>
                  </p>
                }
              >
                {(result) => <RigCheckDetails check={result()} />}
              </Show>
            )}
          </Show>
        )}
      </Index>
    </details>
  );
}

export default function LiveRigReport(props: { run: RigProgress }) {
  const state = props.run.state;
  return (
    <section class="dsp-card dsp-checks" aria-label="Live rig report">
      <h3>{props.run.module}</h3>
      <p role="status">{stageLabel[state.stage ?? 'preparing']}</p>
      <For each={sections}>
        {([section, label]) => (
          <Show when={state.sections[section].length}>
            <section aria-label={label}>
              <h4>{label}</h4>
              <p>
                {state.sections[section].filter((id) => state.cases[id]?.result).length} /{' '}
                {state.sections[section].length} cases finished
              </p>
              <For each={state.sections[section]}>{(id) => <CaseRow entry={state.cases[id]!} section={section} />}</For>
            </section>
          </Show>
        )}
      </For>
    </section>
  );
}
