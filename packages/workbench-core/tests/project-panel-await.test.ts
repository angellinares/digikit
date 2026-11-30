import { describe, expect, it } from 'vitest';
import type { Clock, RuntimeEvent } from '@digi/dk-session';
import { ProjectPanel, ProjectRefusedError, type ProjectPanelDeps } from '../src/audition/project-panel.ts';

const VIEWS = { popup: 7, main: 1 };

/** A device that shows `popup` (or nothing) and emits `emit` once its clock reaches `at` ms. */
function fakeDevice(options: { popup?: string; emit?: { at: number; event: RuntimeEvent } }) {
  let now = 0;
  let popupOpen = options.popup !== undefined;
  const clock: Clock = {
    now: async () => now,
    pause: async (ms) => void (now += ms),
    pauseEmulated: async (ms) => void (now += ms),
  };
  const events = {
    until: async () => {
      throw new Error('unused');
    },
    tryUntil: async (kind: string, _match: unknown, { withinMs }: { withinMs: number }) => {
      now += withinMs;
      const emit = options.emit;
      return emit && emit.event.kind === kind && now >= emit.at ? emit.event : undefined;
    },
  };
  const state = {
    topView: async () => (popupOpen ? VIEWS.popup : VIEWS.main),
    popupText: async () => options.popup,
  };
  const session = {
    remoteKey: async (_code: number, down: boolean) => {
      if (!down) popupOpen = false;
    },
  };
  const keys = { NO: 3 };
  const panel = new ProjectPanel({ session, events, clock, state, views: VIEWS, keys } as unknown as ProjectPanelDeps);
  const awaitEvent = (withinMs?: number) =>
    (
      panel as unknown as {
        awaitEvent(kind: string, what: string, o?: { withinMs?: number }): Promise<RuntimeEvent | undefined>;
      }
    ).awaitEvent('PROJECT_LOADED', 'LOAD PROJECT', { withinMs });
  return { awaitEvent };
}

describe('ProjectPanel waiting for a project event', () => {
  it('returns the event when the project service sends it', async () => {
    const loaded = { kind: 'PROJECT_LOADED', args: [2] } as unknown as RuntimeEvent;
    const { awaitEvent } = fakeDevice({ emit: { at: 1000, event: loaded } });
    expect(await awaitEvent()).toBe(loaded);
  });

  it('reports a result popup without an event as a refusal carrying the popup text', async () => {
    const { awaitEvent } = fakeDevice({ popup: 'LOAD ERROR' });
    const error = await awaitEvent().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProjectRefusedError);
    expect((error as ProjectRefusedError).reason).toBe('LOAD ERROR');
  });

  it('gives up when neither an event nor a popup comes', async () => {
    const { awaitEvent } = fakeDevice({});
    const error = await awaitEvent(5000).catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(ProjectRefusedError);
    expect(String(error)).toMatch(/no PROJECT_LOADED within 5 s/);
  });
});
