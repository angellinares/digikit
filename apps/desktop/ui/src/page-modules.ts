import type { ImportedPageDeps } from '@digi/workbench-core/module-ui/imported-page-loader.ts';
import { sha256Hex } from '@digi/workbench-core/runtime/local-inputs.ts';

/** What loads the page of an imported package in the window: the browser's object URLs and `import()`. */
export const windowPageEnv: Pick<ImportedPageDeps, 'sha256' | 'blobs' | 'importModule'> = {
  sha256: sha256Hex,
  blobs: {
    create: (bytes, type) => URL.createObjectURL(new Blob([bytes.slice()], { type })),
    revoke: (url) => URL.revokeObjectURL(url),
  },
  // the URL is made at run time: the bundler cannot (and must not) resolve it
  importModule: (url) => import(/* @vite-ignore */ url),
};
