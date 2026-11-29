// @vitest-environment happy-dom
import { render } from 'solid-js/web';
import { describe, expect, it, vi } from 'vitest';
import type { ModuleChannel, ModulePageDefinition } from '@digi/module-ui';
import ImportedPageMount from '@digi/workbench-core/ui/module-ui/ImportedPageMount.tsx';

const channel = {} as ModuleChannel;
const imported = (mount: ModulePageDefinition['mount']) => ({
  author: 'acme',
  definition: { id: 'acme/knob', api: 1, Page: () => null, mount } as ModulePageDefinition,
});

describe('the mount of an imported page', () => {
  it('hands the page an element of the panel and the module channel, and disposes it with the panel', () => {
    const dispose = vi.fn();
    const mount = vi.fn((element: unknown) => {
      (element as HTMLElement).textContent = 'knob';
      return dispose;
    });
    const host = document.createElement('div');
    const stop = render(() => <ImportedPageMount page={imported(mount)} channel={channel} />, host);
    expect(mount).toHaveBeenCalledWith(expect.any(HTMLElement), channel);
    expect(host.textContent).toBe('knob');
    expect(dispose).not.toHaveBeenCalled();
    stop();
    expect(dispose).toHaveBeenCalledTimes(1);
  });
  it('shows why a page that throws in its mount could not be shown', () => {
    const host = document.createElement('div');
    const stop = render(
      () => (
        <ImportedPageMount
          page={imported(() => {
            throw new Error('no such element');
          })}
          channel={channel}
        />
      ),
      host,
    );
    expect(host.querySelector('[role=alert]')?.textContent).toContain('no such element');
    stop();
  });
});
