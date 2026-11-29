// @vitest-environment happy-dom

import { expect, test, vi } from 'vitest';
import { render } from 'solid-js/web';
import StatusBar from '../src/shell/StatusBar';

const bar = (over: Record<string, unknown>, onToggleDrawer = vi.fn()) => {
  const root = document.createElement('div');
  document.body.append(root);
  render(
    () => (
      <StatusBar
        isEmulator={false}
        inactive={false}
        label="Target"
        remoteAudio={null}
        dspOff={false}
        jobCount={1}
        reloadNote=""
        hasAnalyzer={false}
        logKey="L"
        unreadErrors={0}
        onToggleDrawer={onToggleDrawer}
        onShowMetrics={() => {}}
        {...(over as object)}
      />
    ),
    root,
  );
  return { root, onToggleDrawer };
};
const job = (progress?: number) => ({
  id: 1,
  group: 'library' as const,
  label: 'Importing hello.dkmod',
  started: 0,
  progress,
});

test('a job shows a meter, its percent and +N only; the label is the tooltip; a click opens the Log', () => {
  const { root, onToggleDrawer } = bar({ currentJob: job(0.42), jobCount: 3 });
  const el = root.querySelector('.job') as HTMLButtonElement;
  expect(el.textContent?.replace(/\s/g, '')).toBe('42%+2');
  expect(el.title).toBe('Importing hello.dkmod');
  expect(el.querySelector('.meter.indeterminate')).toBeNull();
  el.click();
  expect(onToggleDrawer).toHaveBeenCalledWith('Log');
});

test('a job without progress shows an indeterminate meter and no text', () => {
  const { root } = bar({ currentJob: job(undefined) });
  const el = root.querySelector('.job') as HTMLElement;
  expect(el.textContent).toBe('');
  expect(el.querySelector('.meter.indeterminate')).not.toBeNull();
});
