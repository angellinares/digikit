import { createComponent, type Component } from 'solid-js';
import { render, type MountableElement } from 'solid-js/web';
import type { ModuleChannel } from './module-channel.ts';
import { createModuleClient, type ModuleClient } from './module-client.ts';

/** What Workbench gives a module page: the client bound to the loaded module instance the page shows. */
export interface ModulePageProps {
  client: ModuleClient;
}

/** The version of the page contract (`ModulePageProps` and what Workbench does with `Page`). Workbench shows no page of another version. */
export const MODULE_PAGE_API = 1;

/** The default export of `<module dir>/workbench/index.tsx`. */
export interface ModulePageDefinition {
  /** The module id of module.toml (the generated `schema.module`). */
  readonly id: string;
  readonly api: typeof MODULE_PAGE_API;
  readonly Page: Component<ModulePageProps>;
  /**
   * Renders the page into `element` with a client of `channel` and returns its dispose. It runs on the Solid copy that came with the page, so a page
   * bundle that carries its own runtime (an imported module's page) mounts without sharing a reactive root with Workbench.
   */
  readonly mount: (element: MountableElement, channel: ModuleChannel) => () => void;
}

/** What a page file gives `definePage`; the mount is added. */
export type ModulePageSource = Omit<ModulePageDefinition, 'mount'>;

export function definePage(page: ModulePageSource): ModulePageDefinition {
  return {
    ...page,
    mount: (element, channel) =>
      render(() => createComponent(page.Page, { client: createModuleClient(channel) }), element),
  };
}

/** True for a value that is a page of the contract version this Workbench runs: the registry's check of a loaded module. */
export function isModulePage(value: unknown): value is ModulePageDefinition {
  const page = value as Partial<ModulePageDefinition> | null;
  return (
    typeof page === 'object' &&
    page !== null &&
    page.api === MODULE_PAGE_API &&
    typeof page.id === 'string' &&
    typeof page.Page === 'function' &&
    typeof page.mount === 'function'
  );
}
