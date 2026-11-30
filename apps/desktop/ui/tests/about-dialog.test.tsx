// @vitest-environment happy-dom

import { expect, test, vi } from 'vitest';
import { render } from 'solid-js/web';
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
  expect(root.querySelector('.about-backdrop')).toBeNull();
});

test('shows the name, the version and the repository', () => {
  const { root } = dialog();
  expect(root.textContent).toContain('Digikit');
  expect(root.textContent).toContain('0.3.1');
  expect(root.textContent).toContain('github.com/ElekLabs/digikit');
});

test('the link asks to open the repository', () => {
  const { root, onOpenRepository } = dialog();
  root.querySelector<HTMLButtonElement>('.about-repo')!.click();
  expect(onOpenRepository).toHaveBeenCalledTimes(1);
});

test('Escape and the backdrop close; the card does not', () => {
  const { root, onClose } = dialog();
  root.querySelector<HTMLElement>('.about-card')!.click();
  expect(onClose).not.toHaveBeenCalled();
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  expect(onClose).toHaveBeenCalledTimes(1);
  root.querySelector<HTMLElement>('.about-backdrop')!.click();
  expect(onClose).toHaveBeenCalledTimes(2);
});
