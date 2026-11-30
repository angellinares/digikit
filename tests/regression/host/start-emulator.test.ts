import { expect, test, vi } from 'vitest';
import type { Device, Session } from '@digi/test-support';
import { startEmulator, type EmulatorSteps } from '../runtime/emulator/start-emulator.ts';
import type { Watchdog } from '../watchdog.ts';

/** A placeholder device id: the steps are fakes, so no device data is read. */
const DEVICE = 'dev' as Device;

interface FakeSession {
  close: ReturnType<typeof vi.fn>;
  keepDiagnostics: ReturnType<typeof vi.fn>;
  dsp: string;
}

function fakes(over: Partial<EmulatorSteps> = {}) {
  const session: FakeSession = {
    close: vi.fn(async () => undefined),
    keepDiagnostics: vi.fn(),
    dsp: 'zero',
  };
  const watchdog = { stop: vi.fn(), tripped: undefined } satisfies Watchdog;
  const steps: EmulatorSteps = {
    env: () => ({}),
    start: vi.fn(async (options) => {
      options.onSession?.(session as unknown as Session);
      return session as unknown as Session;
    }),
    startWatchdog: vi.fn(() => watchdog),
    ...over,
  };
  return { session, watchdog, steps };
}

test('a trace replay refuses before any daemon starts', async () => {
  const { steps } = fakes({ env: () => ({ DIGI_REPLAY: '/t/x.ndjson' }) });
  await expect(startEmulator(DEVICE, { firmware: '1.12' }, steps)).rejects.toThrow(/DIGI_REPLAY/);
  expect(steps.start).not.toHaveBeenCalled();
});

test('the watchdog starts at the connection and stops with the close, which runs once', async () => {
  const { steps, watchdog, session } = fakes();
  const emulator = await startEmulator(DEVICE, { firmware: '1.12', dsp: 'zero' }, steps);
  expect(steps.startWatchdog).toHaveBeenCalledTimes(1);
  expect(watchdog.stop).not.toHaveBeenCalled();
  await Promise.all([emulator.close(), emulator.close({ keepDiagnostics: true })]);
  await emulator.close();
  expect(watchdog.stop).toHaveBeenCalled();
  expect(session.close).toHaveBeenCalledTimes(1);
});

test('a failed start after the connection stops the watchdog and closes the daemon keeping its diagnostics', async () => {
  const base = fakes();
  const steps: EmulatorSteps = {
    ...base.steps,
    start: vi.fn(async (options) => {
      options.onSession?.(base.session as unknown as Session);
      throw new Error('load failed');
    }),
  };
  await expect(startEmulator(DEVICE, { firmware: '1.12' }, steps)).rejects.toThrow('load failed');
  expect(base.watchdog.stop).toHaveBeenCalled();
  expect(base.session.close).toHaveBeenCalledTimes(1);
  expect(base.session.close).toHaveBeenCalledWith({ preserveDiagnostics: true });
});

test('a start that outlives its bound fails, and the daemon that connects late is closed', async () => {
  const late = { close: vi.fn(async () => undefined), keepDiagnostics: vi.fn(), dsp: 'zero' };
  let finish!: (s: Session) => void;
  const { steps } = fakes({
    start: vi.fn(() => new Promise<Session>((resolve) => (finish = resolve))),
  });
  await expect(startEmulator(DEVICE, { firmware: '1.12', startDeadlineMs: 20 }, steps)).rejects.toThrow(/deadline/);
  finish(late as unknown as Session);
  await vi.waitFor(() => expect(late.close).toHaveBeenCalledWith({ preserveDiagnostics: true }));
});
