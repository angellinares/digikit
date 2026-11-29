import { For, Show, Suspense, batch, createEffect, createMemo, createSignal, lazy, onCleanup } from 'solid-js';
import {
  captureEffectTake,
  type CaptureHost,
  type CaptureSource,
  type EffectTake,
} from '@digi/workbench-core/audition/capture.ts';
import { deviceOfInfoPort, registry } from '@digi/workbench-core/data/device-profiles.ts';
import { panels } from '@digi/workbench-core/data/faceplates.ts';
import type { FsHost } from '@digi/workbench-core/host/host.ts';
import type { CheckTakes, TargetRunPublisher } from '@digi/workbench-core/host/target-fixture.ts';
import type { Clock, MidiSink } from '@digi/dk-session';
import type { TestProjectJournal } from '@digi/workbench-core/audition/test-project.ts';
import type { ProvisionPort } from '@digi/workbench-core/audition/provision.ts';
import type { TargetBinding } from '@digi/workbench-core/transfer/target.ts';
import { SPECTRUM_FLOOR, dbfs } from '../analyzer/frame';
import type { MonitorState } from '../remote/audio';
import { auditionMedia } from './audition-media';
import ComparisonAudio from './ComparisonAudio';
import TargetTest from './TargetTest';
import '../analyzer/analyzer-panel.css';

const AnalyzerPlot = lazy(() => import('../analyzer/AnalyzerPlot'));

export interface AuditionTarget {
  binding: TargetBinding;
  source: Extract<CaptureSource, { kind: 'emulator' }> | { kind: 'usb'; selected(): MonitorState };
  capture: CaptureHost;
  playbackClock?(signal: AbortSignal): Clock;
  saveWav: FsHost['saveLog'];
  listScenarios?(module: string): Promise<{ name: string; text: string }[]>;
  /** The native checks of a target test's `check` steps; absent where the host has no `dsp-quality`. */
  checkTakes?: CheckTakes;
  /** Saves the takes and report of a USB target test into a reserved `out/runs` folder; absent where the host has no `dsp-fixture`. */
  publishRun?: TargetRunPublisher;
  /** Transfer's view and install of this device, for the modules a target test needs on it; absent where the target has no Transfer. */
  provision?: ProvisionPort;
  /** Opens a finished run's report folder (by its name) in the file manager. */
  openRunFolder?(run: string): Promise<void>;
  /** Where the target test records the project it will restore. */
  journal: TestProjectJournal;
  /** The target's MIDI input, for the notes of a target scenario's `[stimulus]`. */
  midi?: MidiSink;
}

const labels = ['A · Dry', 'B · Wet'] as const;
const message = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));
const level = (value: number) => (value ? dbfs(value).toFixed(1) : '−∞');
type Recording = { take: EffectTake; media: ReturnType<typeof auditionMedia> };

export function createAuditionState(target: AuditionTarget, module: string, [busy, setBusy] = createSignal(false)) {
  const [inputId, setInputId] = createSignal('');
  const [prepared, setPrepared] = createSignal(false);
  const [dry, setDry] = createSignal<Recording>();
  const [wet, setWet] = createSignal<Recording>();
  return {
    target,
    module,
    inputId,
    busy,
    beginOperation() {
      if (busy()) return;
      setBusy(true);
      return () => setBusy(false);
    },
    chooseInput(id: string) {
      if (id === inputId()) return;
      batch(() => {
        setInputId(id);
        setPrepared(false);
        setDry(undefined);
        setWet(undefined);
      });
    },
    prepared,
    setPrepared,
    dry,
    setDry,
    wet,
    setWet,
  };
}

type AuditionState = ReturnType<typeof createAuditionState>;

type EmulatorSource = Extract<AuditionTarget['source'], { kind: 'emulator' }>;
type UsbSource = Extract<AuditionTarget['source'], { kind: 'usb' }>;

export default function Audition(props: { state: AuditionState; showEmulatorTest?: boolean }) {
  const source = props.state.target.source;
  return (
    <Show
      when={source.kind === 'emulator' ? (source as EmulatorSource) : undefined}
      keyed
      fallback={<UsbTakes state={props.state} source={source as UsbSource} />}
    >
      {(emulator) => (
        <Takes
          state={props.state}
          source={emulator}
          sourceLabel="Emulator master PCM"
          showEmulatorTest={props.showEmulatorTest}
        />
      )}
    </Show>
  );
}

function UsbTakes(props: { state: AuditionState; source: UsbSource }) {
  const state = props.state;
  const source = props.source;
  // One audio source per target: the footer's USB audio selection (Auto: the input matching the MIDI port) is what the test records.
  const monitored = createMemo(() => source.selected().input, undefined, { equals: (a, b) => a?.id === b?.id });
  createEffect(() => state.chooseInput(monitored()?.id ?? ''));
  const unavailable = () => {
    const { choice, error } = source.selected();
    if (error) return error;
    if (choice === 'off') return 'USB audio is Off. Choose the input in the USB audio selector in the footer.';
    return `No USB audio input matches ${
      state.target.binding.target.kind === 'midi' ? state.target.binding.target.port : 'the target'
    }. Choose one in the USB audio selector in the footer.`;
  };
  return (
    <Show when={monitored()} keyed fallback={<p role="status">{unavailable()}</p>}>
      {(device) => (
        <Takes
          state={state}
          source={{ kind: 'usb', input: device.id }}
          sourceLabel={`Recording from: ${device.name} (USB audio)`}
        />
      )}
    </Show>
  );
}

function Takes(props: {
  state: AuditionState;
  source: CaptureSource;
  sourceLabel: string;
  showEmulatorTest?: boolean;
}) {
  const lifetime = new AbortController();
  onCleanup(() => lifetime.abort());
  const { target, module, prepared, setPrepared, dry, setDry, wet, setWet, busy, beginOperation } = props.state;
  // The target test creates its own project and records both takes: the manual scratch-project row stays only where that test is not offered.
  const flow = () => (props.source.kind === 'usb' || !!props.showEmulatorTest) && !!target.checkTakes;
  const [recording, setRecording] = createSignal<'dry' | 'wet'>();
  const [error, setError] = createSignal('');

  async function record(kind: 'dry' | 'wet') {
    if (!prepared()) return;
    const baseline = dry();
    if (kind === 'wet' && !baseline) return;
    const release = beginOperation();
    if (!release) return;
    setRecording(kind);
    setError('');
    try {
      const take = await captureEffectTake(
        target.binding,
        target.capture,
        props.source,
        module,
        (info, name) => {
          const device = deviceOfInfoPort(info.port);
          if (device && name === 'TRIG 1')
            return panels[registry.get(device).id]?.keys.find((key) => key.style === 'trig' && key.legend === '1')
              ?.code;
        },
        lifetime.signal,
        target.playbackClock?.(lifetime.signal),
      );
      target.binding.check();
      if (lifetime.signal.aborted) return;
      if (
        kind === 'wet' &&
        baseline &&
        (take.port !== baseline.take.port ||
          take.fw_id !== baseline.take.fw_id ||
          take.image_id !== baseline.take.image_id ||
          take.module !== baseline.take.module ||
          take.row !== baseline.take.row)
      ) {
        setDry(undefined);
        setWet(undefined);
        throw new Error('Firmware or send routing changed. Record dry again.');
      }
      const next = { take, media: auditionMedia(take) };
      if (kind === 'dry') {
        setWet(undefined);
        setDry(next);
      } else setWet(next);
    } catch (cause) {
      if (!lifetime.signal.aborted) setError(message(cause));
    } finally {
      batch(() => {
        setRecording(undefined);
        release();
      });
    }
  }

  async function save(recording: Recording, kind: 'dry' | 'wet') {
    setError('');
    const stem = recording.take.module.replace(/[^a-z0-9_-]+/gi, '-');
    try {
      await target.saveWav(recording.media.wav, `${stem}-${kind}.wav`);
    } catch (cause) {
      if (!lifetime.signal.aborted) setError(`Could not save WAV. ${message(cause)}`);
    }
  }

  return (
    <>
      <p>
        {module} · {props.sourceLabel}
      </p>
      <Show when={!flow()}>
        <p>
          Use the same Track 1 sound for both takes. Set its send to zero for Dry, then set the desired amount for Wet.
        </p>
        <div class="dsp-actions dsp-run">
          <label>
            <input
              type="checkbox"
              checked={prepared()}
              disabled={busy()}
              onChange={(event) => setPrepared(event.currentTarget.checked)}
            />
            Scratch project prepared, transport stopped, record off
          </label>
          <button type="button" class="btn sm" disabled={!prepared() || busy()} onClick={() => void record('dry')}>
            Record Dry
          </button>
          <button
            type="button"
            class="btn sm"
            disabled={!prepared() || !dry() || busy()}
            onClick={() => void record('wet')}
          >
            Record Wet
          </button>
        </div>
      </Show>
      <Show when={recording()}>{(kind) => <p role="status">Recording {kind()}…</p>}</Show>
      <Show when={error()}>
        {(error) => (
          <p class="dsp-fail" role="alert">
            {error()}
          </p>
        )}
      </Show>
      <Show when={!busy()}>
        <TakeReview dry={dry()} wet={wet()} save={(take, kind) => void save(take, kind)} />
      </Show>
      <Show when={props.source.kind === 'usb' || props.showEmulatorTest}>
        <TargetTest
          target={target}
          source={props.source}
          module={module}
          busy={busy()}
          beginOperation={beginOperation}
          provision={target.provision}
          renderTakes={(takes) => (
            <TakeReview
              dry={takes.dry && { take: takes.dry, media: auditionMedia(takes.dry) }}
              wet={takes.wet && { take: takes.wet, media: auditionMedia(takes.wet) }}
              save={(take, kind) => void save(take, kind)}
            />
          )}
        />
      </Show>
    </>
  );
}

function TakeReview(props: { dry?: Recording; wet?: Recording; save(take: Recording, kind: 'dry' | 'wet'): void }) {
  return (
    <Show when={props.dry ?? props.wet} keyed>
      {({ take }) => (
        <>
          <p>
            Send row {take.row} · Firmware {take.port} · ID {take.fw_id ?? 'unavailable'} · Image{' '}
            {take.image_id ?? 'unavailable'}
          </p>
          <dl class="dsp-sources">
            <For each={['dry', 'wet'] as const}>
              {(kind, index) => (
                <Show when={props[kind]} keyed>
                  {(recording) => (
                    <>
                      <dt>{labels[index()]}</dt>
                      <dd>
                        <TakeSummary recording={recording} save={() => props.save(recording, kind)} />
                      </dd>
                    </>
                  )}
                </Show>
              )}
            </For>
          </dl>
          <Show when={props.wet} keyed fallback={<Playback dry={props.dry} />}>
            {(wet) => <Playback dry={props.dry} wet={wet} />}
          </Show>
        </>
      )}
    </Show>
  );
}

function TakeSummary(props: { recording: Recording; save(): void }) {
  const { duration, peak, rms, frames } = props.recording.media;
  return (
    <>
      {duration.toFixed(3)} s · Peak {level(peak)} dBFS · RMS {level(rms)} dBFS{' '}
      <button type="button" class="btn sm" onClick={() => props.save()}>
        Save WAV
      </button>
      <details>
        <summary>Raw measurements</summary>
        {frames} frames at {props.recording.take.sampleRate} Hz · Linear peak {peak} · Linear RMS {rms}
      </details>
    </>
  );
}

function Playback(props: { dry?: Recording; wet?: Recording }) {
  const objectUrl = (recording: Recording) =>
    URL.createObjectURL(new Blob([recording.media.wav], { type: 'audio/wav' }));
  const dry = props.dry ? objectUrl(props.dry) : undefined;
  const wet = props.wet ? objectUrl(props.wet) : undefined;
  onCleanup(() => {
    if (dry) URL.revokeObjectURL(dry);
    if (wet) URL.revokeObjectURL(wet);
  });
  const [position, setPosition] = createSignal(0);
  const [plotError, setPlotError] = createSignal(false);
  const first = props.dry?.media.envelope;
  const second = props.wet?.media.envelope;
  const frame = first &&
    second && { traces: [first, second] as const, duration: Math.max(first.duration, second.duration) };
  return (
    <>
      <ComparisonAudio urls={[dry, wet]} labels={labels} position={setPosition} />
      <Show when={frame && frame.traces.some((trace) => trace.levels.length)}>
        <figure class="dsp-envelope">
          <figcaption>Stereo RMS envelope · dBFS</figcaption>
          <Show when={!plotError()} fallback={<p role="status">Interactive plot unavailable.</p>}>
            <div class="analyzer-chart" aria-hidden="true">
              <div class="analyzer-axis-y">
                <span>0</span>
                <span>{SPECTRUM_FLOOR / 2}</span>
                <span>{SPECTRUM_FLOOR}</span>
              </div>
              <div class="analyzer-plot">
                <Suspense>
                  <AnalyzerPlot
                    mode="Envelope"
                    frame={frame!}
                    cursor={Math.min(position() / frame!.duration, 1)}
                    unavailable={() => setPlotError(true)}
                  />
                </Suspense>
              </div>
              <div class="analyzer-axis-x">
                <span>0</span>
                <span>{(frame!.duration / 2).toFixed(2)}</span>
                <span>{frame!.duration.toFixed(2)} s</span>
              </div>
            </div>
            <ul class="dsp-legend">
              <li>
                <strong class="analyzer-left">A</strong> · Dry
              </li>
              <li>
                <strong class="analyzer-right">B</strong> · Wet
              </li>
            </ul>
          </Show>
        </figure>
      </Show>
    </>
  );
}
