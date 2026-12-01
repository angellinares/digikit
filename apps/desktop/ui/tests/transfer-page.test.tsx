// @vitest-environment happy-dom

// The Transfer page rendered over the fake Transfer app (no Tauri): what the page shows and where the output of a job goes.
import { afterEach, expect, test, vi } from 'vitest';
import { render } from 'solid-js/web';
import AppProvider from '@digi/workbench-core/ui/transfer/AppProvider.tsx';
import TransferPage from '@digi/workbench-core/ui/transfer/TransferPage.tsx';
import { createFakeTransferApp } from '@digi/workbench-core/transfer/fake-app.ts';
import { installModules } from '@digi/workbench-core/transfer/transfer-core.ts';
import type { TransferEnv } from '@digi/workbench-core/transfer/env.ts';
import type { JobLogLine } from '@digi/workbench-core/jobs/jobs.ts';

// the module file preview (a boot-screen player) is not part of what this page test checks
vi.mock('@digi/workbench-core/ui/components/ModuleFilePreview.tsx', () => ({
  default: () => null,
  previewError: () => '',
}));

const settle = async () => {
  for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0));
};
const uncompiled = { id: 'a/x', version: '1', group: 'Tools' as const, needs: [], requires: [] };

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.replaceChildren();
});

async function page(library: Partial<TransferEnv['library']> = {}) {
  const log: JobLogLine[] = [];
  const app = createFakeTransferApp({
    env: {
      library: {
        scan: async () => [{ path: 'modules/x.dkm', size: 0, uncompiled }],
        read: async () => new Uint8Array(),
        ...library,
      },
      logJob: (line) => void log.push(line),
    },
  });
  const root = document.createElement('div');
  document.body.append(root);
  dispose = render(
    () => (
      <AppProvider app={app}>
        <TransferPage />
      </AppProvider>
    ),
    root,
  );
  await settle();
  return { app, root, log };
}

test('a source module is listed as a row from its manifest and can be ticked for the install, which compiles it', async () => {
  const { app, root } = await page();
  const row = root.querySelector('[data-key]') as HTMLElement;
  expect(row).not.toBeNull();
  expect(installModules(app.state.lastView()!, new Set([row.dataset.key as string]))).toEqual(['a/x']);
});

test('Import runs its library job although the target is busy, and its result goes to the Log, not onto the page', async () => {
  const added: string[] = [];
  const { app, root, log } = await page({
    addFiles: async (files) => (added.push(...files.map((f) => f.name)), ['Added hello.dkmod']),
  });
  // a device job holds the target
  void (await import('@digi/workbench-core/transfer/run-transfer.ts')).runTransfer(
    app,
    'Reading',
    () => new Promise<void>(() => {}),
  );
  await settle();
  expect(app.state.busy()).toBe('Reading');

  const input = root.querySelector('input[type=file]') as HTMLInputElement;
  const file = new File([new Uint8Array([1, 2, 3])], 'hello.dkmod');
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  input.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();

  expect(added).toEqual(['hello.dkmod']);
  expect(log.some((l) => l.group === 'library' && l.text.includes('Added hello.dkmod'))).toBe(true);
  // the job's output is not a run of lines on the page
  expect(root.textContent).not.toContain('Added hello.dkmod');
  expect(app.state.busy()).toBe('Reading');
});

test('an Import that fails reaches the Log as an error', async () => {
  const { root, log } = await page({
    addFiles: async () => {
      throw new Error('no space');
    },
  });
  const input = root.querySelector('input[type=file]') as HTMLInputElement;
  Object.defineProperty(input, 'files', { value: [new File([new Uint8Array(1)], 'a.dkmod')], configurable: true });
  input.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
  expect(log.some((l) => l.level === 'error' && l.text.includes('no space'))).toBe(true);
});
