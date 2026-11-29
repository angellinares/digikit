import { For, Show } from 'solid-js';
import type { RigCheckResult } from '@digi/workbench-core/host/dsp-quality.ts';
import type { QualityCase } from './quality-report';

const valueText = (value: unknown) => (value === undefined ? 'Unavailable' : JSON.stringify(value, null, 2));

export function RigCheckDetails(props: { check: RigCheckResult }) {
  return (
    <details open={!props.check.ok}>
      <summary>
        <strong class={props.check.ok ? 'dsp-pass' : 'dsp-fail'}>{props.check.ok ? 'PASS' : 'FAIL'}</strong>
        {props.check.kind}
      </summary>
      <Show when={props.check.message}>
        <p>{props.check.message}</p>
      </Show>
      <dl class="dsp-measurements">
        <div>
          <dt>Observed</dt>
          <dd>
            <pre>{valueText(props.check.observed)}</pre>
          </dd>
        </div>
        <div>
          <dt>Expected</dt>
          <dd>
            <pre>{valueText(props.check.expected)}</pre>
          </dd>
        </div>
      </dl>
    </details>
  );
}

export default function RigCaseList(props: { cases: QualityCase[] }) {
  return (
    <For each={props.cases}>
      {(entry) => (
        <details open={entry.status === 'fail' || entry.status === 'error'}>
          <summary>
            <strong class={`dsp-${entry.status}`}>{entry.status.toUpperCase()}</strong>
            <span>
              {entry.case} · {entry.device ?? 'shared rig'} · {entry.tap}
            </span>
            <span class="dsp-count">{entry.checks.length} checks</span>
          </summary>
          <Show when={entry.message}>
            <p>{entry.message}</p>
          </Show>
          <For each={entry.checks}>{(check) => <RigCheckDetails check={check} />}</For>
        </details>
      )}
    </For>
  );
}
