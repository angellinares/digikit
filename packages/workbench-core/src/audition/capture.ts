import type { Clock, DkInfoFull, DkSession } from '@digi/dk-session';
import { sessionEffects } from '../calibration/effects.ts';
import type { TargetBinding } from '../transfer/target';
import type { StimulusPlayer } from './stimulus.ts';

export type CaptureSource = { kind: 'emulator'; session: number } | { kind: 'usb'; input: string };

export interface CaptureHost {
  /** Resolves when capture is ready for playback. */
  start(source: CaptureSource): Promise<number>;
  /** Consumes the capture handle and returns interleaved stereo PCM at 48 kHz, as little-endian float32. */
  finish(id: number, cancel: boolean): Promise<ArrayBuffer>;
}

type CaptureSession = Pick<DkSession, 'info' | 'modules' | 'clock' | 'remoteState' | 'remoteKey' | 'remoteRelease'>;
type CaptureBinding = Pick<TargetBinding, 'target' | 'check'> & {
  beforeLeave(release: () => Promise<void>): () => void;
  session(): Promise<CaptureSession>;
};

export interface EffectTake {
  pcm: ArrayBuffer;
  sampleRate: 48_000;
  source: CaptureSource;
  module: string;
  port: string;
  fw_id: string | null;
  image_id: string | null;
  route: 'send';
  row: number;
}

/**
 * Capture one trigger in a stopped scratch project, with the send amount already set by the operator. With a `stimulus` the take is its MIDI note
 * (note-on to `captureMs` later) instead of a tap of the trigger key.
 */
export async function captureEffectTake(
  binding: CaptureBinding,
  capture: CaptureHost,
  source: CaptureSource,
  module: string,
  resolveTrigger: (info: DkInfoFull, name: string) => number | undefined,
  signal?: AbortSignal,
  playbackClock?: Clock,
  stimulus?: StimulusPlayer,
): Promise<EffectTake> {
  const leave = new AbortController();
  const playback = signal ? AbortSignal.any([signal, leave.signal]) : leave.signal;
  let stop!: () => void;
  const stopped = new Promise<void>((resolve) => (stop = resolve));
  const check = () => {
    playback.throwIfAborted();
    binding.check();
  };
  check();
  if (binding.target.kind !== (source.kind === 'emulator' ? 'emulator' : 'midi')) {
    throw new Error('The audio capture source must match the selected target.');
  }

  const unbind = binding.beforeLeave(async () => {
    leave.abort(new Error('The selected target changed.'));
    stop();
    await take.catch(() => {});
  });
  signal?.addEventListener('abort', stop, { once: true });
  // Defer the first request so the leave handler can always join the work it cancels.
  const take = Promise.resolve().then(async (): Promise<EffectTake> => {
    check();
    const session = await binding.session();
    check();
    const info = await session.info();
    check();
    if (info.safe_mode) throw new Error('Leave safe mode before recording an audition.');
    const effect = await sessionEffects(session)(module, 'send');
    check();
    const remote = await session.remoteState();
    check();
    if (!remote.enabled) throw new Error('Enable Remote Control on the selected target to record an audition.');
    const key = stimulus ? undefined : resolveTrigger(info, 'TRIG 1');
    if (!stimulus && (typeof key !== 'number' || !Number.isInteger(key) || key < 0 || key > 127)) {
      throw new Error('TRIG 1 is unavailable on the selected target.');
    }
    check();

    const clock = playbackClock ?? session.clock;
    const pause = (ms: number) => Promise.race([clock.pauseEmulated?.(ms, 4_000) ?? clock.pause(ms), stopped]);
    const releaseKey = async () => {
      try {
        await session.remoteKey(key!, false);
      } catch (error) {
        try {
          await session.remoteRelease();
        } catch {
          // Keep the key-up error if the fallback also fails.
        }
        throw error;
      }
    };
    await stimulus?.prepare();
    const id = await capture.start(source);
    try {
      check();
      await pause(180);
      check();
      if (stimulus) {
        await stimulus.play(pause);
        check();
      } else {
        // A failed key-down reply can still mean the device received it.
        try {
          await session.remoteKey(key!, true, { signal: playback, ms: 2000 });
          check();
          await pause(150);
          check();
        } catch (error) {
          try {
            await releaseKey();
          } catch {
            // Keep the playback error if the release also fails.
          }
          throw error;
        }
        await releaseKey();
        check();
        await pause(1450);
        check();
      }
    } catch (error) {
      try {
        await capture.finish(id, true);
      } catch {
        // Keep the original failure if the capture has already stopped.
      }
      throw error;
    }
    const pcm = await capture.finish(id, false);
    check();
    return {
      pcm,
      sampleRate: 48_000,
      source,
      module: effect.module,
      port: info.port,
      fw_id: info.fw_id,
      image_id: info.image_id,
      route: 'send',
      row: effect.row,
    };
  });
  try {
    const result = await take;
    check();
    return result;
  } finally {
    signal?.removeEventListener('abort', stop);
    unbind();
  }
}
