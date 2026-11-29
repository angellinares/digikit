// The page of an imported `.dkmod` (docs/plans/module-distribution.md, "Imported pages are trusted plugins"): its `page/index.js` is checked against the
// sha256 of the package's `package.toml`, loaded as an ES module from a `blob:` URL and given to the shell as a page that mounts like a built-in one.
// The bundle carries its own runtime (Solid), so its `mount` renders into an element the shell owns; the shell and the page share no reactive root.
import { isModulePage, MODULE_PAGE_API, type ModulePageDefinition } from '@digi/module-ui';
import type { DkmodInfo, DkmodReader } from '../library/dkmod-reader.ts';

/** Everything that touches the environment, so a test gives fakes. */
export interface ImportedPageDeps {
  /** The bytes of the imported `.dkmod` file. */
  read(source: string, path: string): Promise<Uint8Array>;
  /** The package's checks and manifest, and its page bundle (`DkNeeds.dkmod` and `DkNeeds.dkmodPage`). */
  dkmod: DkmodReader & { page(bytes: Uint8Array): Uint8Array };
  sha256(bytes: Uint8Array): Promise<string>;
  /** Object URLs: `URL.createObjectURL` and `URL.revokeObjectURL` of the browser. */
  blobs: { create(bytes: Uint8Array, type: string): string; revoke(url: string): void };
  /** `import(url)` of the browser; a module-level import cannot take a runtime URL through the bundler. */
  importModule(url: string): Promise<unknown>;
}

/** The imported entry whose page is wanted: where its `.dkmod` is. */
export interface ImportedPageRef {
  source: string;
  path: string;
}

/** A page of an imported module. `Page` of the definition is the bundle's own Solid component: the shell calls `mount`. */
export interface ImportedPage {
  readonly definition: ModulePageDefinition;
  /** The author of the package: the notice "This module includes a Workbench page from AUTHOR" names it. */
  readonly author: string;
}

export interface ImportedPageLoader {
  /** Loads the page of an imported package; throws a readable error for a page that does not match its hash, is of another contract version or fails to load. */
  load(ref: ImportedPageRef): Promise<ImportedPage>;
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function createImportedPageLoader(deps: ImportedPageDeps): ImportedPageLoader {
  return {
    async load(ref) {
      const bytes = await deps.read(ref.source, ref.path);
      let info: DkmodInfo;
      let bundle: Uint8Array;
      try {
        info = deps.dkmod.read(bytes);
        if (!info.page_sha256) throw new Error('the package carries no page');
        bundle = deps.dkmod.page(bytes);
      } catch (e) {
        throw new Error(`The page of ${ref.path} could not be read: ${errorText(e)}`);
      }
      const hash = await deps.sha256(bundle);
      if (hash !== info.page_sha256)
        throw new Error(
          `The page of ${info.id} was refused: its sha256 ${hash} is not the ${info.page_sha256} that package.toml states.`,
        );
      const url = deps.blobs.create(bundle, 'text/javascript');
      let loaded: unknown;
      try {
        loaded = await deps.importModule(url);
      } catch (e) {
        throw new Error(`The page of ${info.id} failed to load: ${errorText(e)}`);
      } finally {
        // The module is evaluated (nothing in a self-contained bundle imports the URL again), so the object URL ends with the import.
        deps.blobs.revoke(url);
      }
      const definition = (loaded as { default?: unknown } | undefined)?.default;
      if (!isModulePage(definition)) {
        const api = (definition as { api?: unknown } | undefined)?.api;
        throw new Error(
          typeof api === 'number' && api !== MODULE_PAGE_API
            ? `The page of ${info.id} is for page contract ${api}; this Workbench runs ${MODULE_PAGE_API}.`
            : `The page of ${info.id} is not a Workbench page (its default export is no definePage result).`,
        );
      }
      if (definition.id !== info.id)
        throw new Error(`The page of ${info.id} names another module (${definition.id}) and was refused.`);
      return { definition, author: info.author };
    },
  };
}
