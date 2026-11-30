#!/usr/bin/env node
// Regenerates the preview images: the README's screenshots and the image table between the README markers,
// and the social card (the README banner, the repository's social preview and the site's og:image).
// The device screens come from apps/web/public/images (recaptured with --device, about 2.5 min, boots the emulator).
// The workbench screens come from the UI preview through tools/devtools/ui_shots.mjs: a full image and a half-size thumbnail each.
//
//   node tools/devtools/preview_assets.mjs [--device]
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(fileURLToPath(import.meta.url), '../../..');
const previewUrl = 'http://127.0.0.1:5199/';
const START = '<!-- preview-assets:start -->';
const END = '<!-- preview-assets:end -->';

// The social card: 1280x640 at scale 1, from the About scene's still frame.
const CARD = { scene: 'social-card', file: 'apps/web/public/images/social-preview.png' };
const CARD_LIMIT = 1024 * 1024;

const SHOTS = [
  {
    file: 'apps/web/public/images/device-modules.png',
    alt: 'The MODULES list on the device',
    caption: 'Select modules to load',
    kind: 'device',
  },
  {
    file: 'apps/web/public/images/device-digikit.png',
    alt: 'The DIGIKIT menu on the device',
    caption: 'About, health, memory, modules',
    kind: 'device',
  },
  {
    file: 'docs/images/workbench-emulator.png',
    scene: 'readme-emulator',
    alt: 'The workbench emulator page',
    caption: 'Run patched firmware in the emulator',
    kind: 'scene',
  },
  {
    file: 'docs/images/workbench-transfer.png',
    scene: 'readme-transfer',
    alt: 'The workbench Transfer page',
    caption: 'Install modules over USB',
    kind: 'scene',
  },
  {
    file: 'docs/images/workbench-remote.png',
    scene: 'readme-remote',
    alt: 'The workbench Remote page',
    caption: 'Press keys and turn encoders from your computer',
    kind: 'scene',
    inReadme: false, // the README table no longer lists it; the image is still produced
  },
  {
    file: 'docs/images/workbench-analyzer.png',
    scene: 'readme-analyzer',
    alt: 'Analyzer with scope and metrics',
    caption: 'Scope, spectrum and live metrics',
    kind: 'scene',
  },
  {
    file: 'docs/images/workbench-performance.png',
    scene: 'readme-performance',
    alt: 'Performance drawer with profile',
    caption: 'CPU and DSP load, and profile captures',
    kind: 'scene',
  },
];
for (const s of SHOTS) s.thumb = s.kind === 'device' ? s.file : s.file.replace(/\.png$/, '-thumb.png');

const abs = (p) => path.join(root, p);
const fail = (msg) => {
  console.error(`preview_assets: ${msg}`);
  process.exit(1);
};
const run = (cmd, args, cwd = root) => {
  const r = spawnSync(cmd, args, { cwd, stdio: 'inherit' });
  if (r.status !== 0) fail(`${cmd} ${args.join(' ')} failed`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const answers = async () => {
  try {
    await fetch(previewUrl);
    return true;
  } catch {
    return false;
  }
};

let preview = null;
const stopPreview = () => {
  if (preview && !preview.killed) preview.kill();
};
process.on('exit', stopPreview);
process.on('SIGINT', () => {
  stopPreview();
  process.exit(130);
});

async function main() {
  if (process.argv.includes('--device')) run('node', ['apps/web/scripts/site-shots.mjs']);
  for (const s of SHOTS) {
    if (s.kind === 'device' && !fs.existsSync(abs(s.file)))
      fail(`${s.file} is missing; run with --device to capture it`);
  }
  if (!(await answers())) {
    run('mise', ['run', 'wb:preview-assets']);
    preview = spawn('pnpm', ['--filter', '@digi/desktop', 'exec', 'vite', '--config', 'ui/preview/vite.config.ts'], {
      cwd: root,
      stdio: 'ignore',
    });
    let up = false;
    for (let t = 0; t < 120 && !up; t++) {
      if (preview.exitCode !== null) fail('the preview server exited');
      up = await answers();
      if (!up) await sleep(500);
    }
    if (!up) fail(`the preview server did not answer at ${previewUrl} within 60 s`);
  }

  const scenes = SHOTS.filter((s) => s.kind === 'scene');
  const at = (scale) => scenes.filter((s) => (s.scale ?? 2) === scale).map((s) => s.scene);
  const tmp = abs('out/runs/preview-assets');
  const full = path.join(tmp, 'full');
  const thumb = path.join(tmp, 'thumb');
  fs.mkdirSync(full, { recursive: true });
  fs.mkdirSync(thumb, { recursive: true });
  const card = path.join(tmp, 'card');
  fs.mkdirSync(card, { recursive: true });
  for (const [dir, scale, names] of [
    [full, 2, at(2)],
    [full, 1, at(1)],
    [thumb, 0.5, scenes.map((s) => s.scene)],
    [card, 1, [CARD.scene]],
  ])
    if (names.length) run('node', ['tools/devtools/ui_shots.mjs', '--out', dir, '--scale', String(scale), ...names]);

  fs.mkdirSync(abs('docs/images'), { recursive: true });
  for (const s of scenes) {
    for (const [dir, dest] of [
      [full, s.file],
      [thumb, s.thumb],
    ]) {
      const src = path.join(dir, `${s.scene}.png`);
      if (!fs.existsSync(src)) fail(`${src} was not written`);
      fs.copyFileSync(src, abs(dest));
      console.log(`wrote ${dest}`);
    }
  }

  const cardSrc = path.join(card, `${CARD.scene}.png`);
  if (!fs.existsSync(cardSrc)) fail(`${cardSrc} was not written`);
  fs.mkdirSync(path.dirname(abs(CARD.file)), { recursive: true });
  fs.copyFileSync(cardSrc, abs(CARD.file));
  const cardSize = fs.statSync(abs(CARD.file)).size;
  console.log(`wrote ${CARD.file} (${cardSize} bytes)`);
  if (cardSize > CARD_LIMIT)
    console.warn(`warning: ${CARD.file} is over 1 MB; GitHub accepts up to 1 MB for a social preview`);

  const cell = (s) =>
    `    <td align="center" valign="top"><a href="${s.file}"><img src="${s.thumb}" alt="${s.alt}" width="${s.kind === 'device' ? 256 : 280}"></a><br><sub>${s.caption}</sub></td>`;
  const table = (list) => `<table>\n  <tr>\n${list.map(cell).join('\n')}\n  </tr>\n</table>`;
  const listed = SHOTS.filter((s) => s.inReadme !== false);
  const tables = [];
  for (let i = 0; i < listed.length; i += 2) tables.push(table(listed.slice(i, i + 2)));

  const readme = abs('README.md');
  const text = fs.readFileSync(readme, 'utf8');
  const a = text.indexOf(START);
  const b = text.indexOf(END);
  if (a < 0 || b < a) fail('README.md is missing the preview-assets markers');
  fs.writeFileSync(readme, `${text.slice(0, a + START.length)}\n${tables.join('\n\n')}\n${text.slice(b)}`);
  console.log('wrote README.md');
}

main().then(
  () => {
    stopPreview();
  },
  (e) => {
    stopPreview();
    fail(e?.message ?? String(e));
  },
);
