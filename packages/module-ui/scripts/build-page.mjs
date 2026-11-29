// Builds the page bundle of one module: `node packages/module-ui/scripts/build-page.mjs MODDIR OUTDIR`.
//
// MODDIR/workbench/index.tsx becomes OUTDIR/index.js: one minified ES module with the Solid compiler applied (the apps' setup), no source map and
// no timestamps, so two builds are byte-identical. The page runtime stays external; the host serves it (docs/plans/module-distribution.md, "The host
// supplies the page runtime"): `solid-js` (with `/web` and `/store`), `@digi/module-ui` and `@bufbuild/protobuf`. A stylesheet the page imports is
// inlined as a style element, so the bundle is the only file.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { build } from 'vite';
import solid from 'vite-plugin-solid';

const [moddir, outDir] = process.argv.slice(2).map((p) => resolve(p));
if (!moddir || !outDir) {
  console.error('usage: build-page.mjs MODDIR OUTDIR');
  process.exit(2);
}

const external = [/^solid-js(\/.*)?$/, /^@digi\/module-ui(\/.*)?$/, /^@bufbuild\/protobuf(\/.*)?$/];

const inlineCss = {
  name: 'dk-inline-css',
  enforce: 'pre',
  // a virtual id: Vite's own CSS pipeline would take a `.css` id
  resolveId(source, importer) {
    return source.startsWith('.') && source.endsWith('.css') && importer
      ? `\0dk-css:${resolve(dirname(importer), source)}.js`
      : null;
  },
  load(id) {
    if (!id.startsWith('\0dk-css:')) return null;
    const text = readFileSync(id.slice('\0dk-css:'.length, -'.js'.length), 'utf8');
    return `const s = document.createElement('style');\ns.textContent = ${JSON.stringify(text)};\ndocument.head.append(s);\n`;
  },
};

const buildInto = (dir) =>
  build({
    configFile: false,
    root: moddir,
    logLevel: 'warn',
    plugins: [inlineCss, solid()],
    resolve: { dedupe: ['solid-js'] },
    build: {
      outDir: dir,
      emptyOutDir: true,
      target: 'es2022',
      minify: true,
      sourcemap: false,
      cssCodeSplit: false,
      lib: { entry: resolve(moddir, 'workbench/index.tsx'), formats: ['es'], fileName: () => 'index.js' },
      rollupOptions: { external },
    },
  });

await buildInto(outDir);

// A gate command: a second build into a temporary folder must give the same bytes, or the published page would differ per build.
const again = mkdtempSync(join(tmpdir(), 'build-page-'));
try {
  await buildInto(again);
  if (!readFileSync(join(outDir, 'index.js')).equals(readFileSync(join(again, 'index.js')))) {
    console.error(
      `build-page: ${moddir}: two builds of the page differ; the bundle must be deterministic (no timestamps, random ids or unordered output)`,
    );
    process.exit(1);
  }
} finally {
  rmSync(again, { recursive: true, force: true });
}
