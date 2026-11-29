import { describe, expect, it, vi } from 'vitest';
import { createImportedPageLoader, type ImportedPageDeps } from '../src/module-ui/imported-page-loader.ts';
import type { DkmodInfo } from '../src/library/dkmod-reader.ts';

const enc = new TextEncoder();
const PAGE = enc.encode('export default {}');
const PAGE_SHA = 'page-hash';

const info = (over: Partial<DkmodInfo> = {}): DkmodInfo => ({
  id: 'acme/knob',
  version: '1.0.0',
  author: 'acme',
  type: 'raw',
  page_sha256: PAGE_SHA,
  files: [],
  module_toml: '',
  ...over,
});

/** Fakes of the environment: the module the "import" gives, the object URLs made and revoked. */
function setup(over: { info?: DkmodInfo; bundleHash?: string; module?: unknown; importError?: Error } = {}) {
  const urls = { made: [] as string[], revoked: [] as string[] };
  const mount = vi.fn(() => vi.fn());
  const module = over.module ?? { default: { id: 'acme/knob', api: 1, Page: () => null, mount } };
  const deps: ImportedPageDeps = {
    read: async () => enc.encode('dkmod bytes'),
    dkmod: { read: () => over.info ?? info(), page: () => PAGE },
    sha256: async () => over.bundleHash ?? PAGE_SHA,
    blobs: {
      create: (bytes, type) => {
        expect(bytes).toBe(PAGE);
        expect(type).toBe('text/javascript');
        const url = `blob:test/${urls.made.length}`;
        urls.made.push(url);
        return url;
      },
      revoke: (url) => urls.revoked.push(url),
    },
    importModule: async (url) => {
      expect(urls.made).toContain(url);
      if (over.importError) throw over.importError;
      return module;
    },
  };
  return { loader: createImportedPageLoader(deps), urls, mount };
}

const ref = { source: 'imported', path: 'imported/knob.dkmod' };

describe('imported page loader', () => {
  it('loads a page whose bytes match the package, names its author and mounts through the bundle', async () => {
    const { loader, urls, mount } = setup();
    const page = await loader.load(ref);
    expect(page.author).toBe('acme');
    expect(urls.revoked).toEqual(urls.made);
    const dispose = page.definition.mount({} as never, {} as never);
    expect(mount).toHaveBeenCalledTimes(1);
    expect(typeof dispose).toBe('function');
  });

  it('refuses a page whose sha256 is not the one package.toml states, without making a URL', async () => {
    const { loader, urls } = setup({ bundleHash: 'other' });
    await expect(loader.load(ref)).rejects.toThrow(/acme\/knob was refused: its sha256 other is not the page-hash/);
    expect(urls.made).toEqual([]);
  });

  it('refuses a package without a page', async () => {
    const { loader } = setup({ info: info({ page_sha256: null }) });
    await expect(loader.load(ref)).rejects.toThrow(/carries no page/);
  });

  it('refuses a page of another contract version and a value that is no page', async () => {
    const other = setup({ module: { default: { id: 'acme/knob', api: 2, Page: () => null, mount: () => () => {} } } });
    await expect(other.loader.load(ref)).rejects.toThrow(/page contract 2; this Workbench runs 1/);
    const none = setup({ module: { default: 5 } });
    await expect(none.loader.load(ref)).rejects.toThrow(/not a Workbench page/);
  });

  it('refuses a page of another module id', async () => {
    const { loader } = setup({ module: { default: { id: 'evil/x', api: 1, Page: () => null, mount: () => () => {} } } });
    await expect(loader.load(ref)).rejects.toThrow(/names another module \(evil\/x\)/);
  });

  it('revokes the URL and reports a page that fails to load', async () => {
    const { loader, urls } = setup({ importError: new Error('boom') });
    await expect(loader.load(ref)).rejects.toThrow(/failed to load: boom/);
    expect(urls.revoked).toEqual(urls.made);
  });
});
