// @vitest-environment happy-dom

import { expect, test, vi } from 'vitest';
import { render } from 'solid-js/web';
import { createSignal } from 'solid-js';
import AboutDialog from '../src/shell/AboutDialog';

const dialog = (over: Record<string, unknown> = {}) => {
  const root = document.createElement('div');
  document.body.append(root);
  const onOpenRepository = vi.fn();
  const onClose = vi.fn();
  render(
    () => (
      <AboutDialog
        open={true}
        version="0.3.1"
        repository="https://github.com/ElekLabs/digikit"
        onOpenRepository={onOpenRepository}
        onClose={onClose}
        {...(over as object)}
      />
    ),
    root,
  );
  return { root, onOpenRepository, onClose };
};

test('renders nothing when closed', () => {
  const { root } = dialog({ open: false });
  expect(root.querySelector('.about-screen')).toBeNull();
});

test('shows the name, the tagline, the version and the repository', () => {
  const { root } = dialog();
  expect(root.textContent).toContain('digikit');
  expect(root.textContent).toContain('FIRMWARE · DSP · EMULATION');
  expect(root.textContent).toContain('0.3.1');
  expect(root.textContent).toContain('github.com/ElekLabs/digikit');
});

test('the link asks to open the repository and does not close', () => {
  const { root, onOpenRepository, onClose } = dialog();
  root.querySelector<HTMLButtonElement>('.about-repo')!.click();
  expect(onOpenRepository).toHaveBeenCalledTimes(1);
  expect(onClose).not.toHaveBeenCalled();
});

test('Escape and a click on the overlay close', () => {
  const { root, onClose } = dialog();
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  expect(onClose).toHaveBeenCalledTimes(1);
  root.querySelector<HTMLElement>('.about-screen')!.click();
  expect(onClose).toHaveBeenCalledTimes(2);
});

test('without a scene the static mark is shown', () => {
  const { root } = dialog();
  expect(root.querySelector('.about-scene svg')).not.toBeNull();
});

test('while the scene loads only the background shows, then the canvas fades in', async () => {
  let resolve!: (scene: { destroy(): void }) => void;
  const mountScene = () => new Promise<{ destroy(): void }>((r) => (resolve = r));
  const { root } = dialog({ mountScene });
  const canvas = root.querySelector('.about-canvas')!;
  expect(root.querySelector('.about-scene svg')).toBeNull();
  expect(canvas.classList.contains('loaded')).toBe(false);
  resolve({ destroy() {} });
  await Promise.resolve();
  await Promise.resolve();
  expect(canvas.classList.contains('loaded')).toBe(true);
  expect(root.querySelector('.about-scene svg')).toBeNull();
});

test('the static mark appears when the scene fails', async () => {
  const { root } = dialog({ mountScene: () => Promise.reject(new Error('no webgl')) });
  expect(root.querySelector('.about-scene svg')).toBeNull();
  await Promise.resolve();
  await Promise.resolve();
  expect(root.querySelector('.about-scene svg')).not.toBeNull();
});

test('the static mark appears after 1.5 s without a scene, and goes when the scene arrives', async () => {
  vi.useFakeTimers();
  try {
    let resolve!: (scene: { destroy(): void }) => void;
    const { root } = dialog({ mountScene: () => new Promise<{ destroy(): void }>((r) => (resolve = r)) });
    vi.advanceTimersByTime(1400);
    expect(root.querySelector('.about-scene svg')).toBeNull();
    vi.advanceTimersByTime(200);
    expect(root.querySelector('.about-scene svg')).not.toBeNull();
    resolve({ destroy() {} });
    await Promise.resolve();
    await Promise.resolve();
    expect(root.querySelector('.about-scene svg')).toBeNull();
    expect(root.querySelector('.about-canvas')!.classList.contains('loaded')).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

test('a scene is mounted on the scene host and destroyed on close', async () => {
  const destroy = vi.fn();
  const mountScene = vi.fn(async () => ({ destroy }));
  const root = document.createElement('div');
  document.body.append(root);
  const [open, setOpen] = createSignal(true);
  render(
    () => <AboutDialog open={open()} onOpenRepository={() => {}} onClose={() => {}} mountScene={mountScene} />,
    root,
  );
  expect(mountScene).toHaveBeenCalledWith(root.querySelector('.about-canvas'));
  await Promise.resolve();
  await Promise.resolve();
  setOpen(false);
  expect(destroy).toHaveBeenCalledTimes(1);
});
