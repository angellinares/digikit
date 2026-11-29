// Offline rig evidence, render and compare actions for the Workbench CLI.
import { mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { targetDir } from '../nx/rust-env.mjs';
import { ROOT } from '../../packages/sharc-rig-kit/src/rig.ts';
import { DEVICES } from '../../packages/sharc-rig-kit/src/spec.ts';
import { renderCase } from '../../packages/sharc-rig-kit/src/render-case.ts';
import {
  audioComparisonLinks,
  writeAudioComparison,
  writeAudioRender,
} from '../../packages/sharc-rig-kit/src/audio-artifact.ts';

import { qualityMedia } from '../../packages/sharc-rig-kit/src/quality-media.ts';

export const audioUsage = [
  'wb module render MODULE --device ID --case GROUP/NAME [--emit wav,json] --out DIR',
  'Listening scenes: --case send/percussion|send/texture --send-amount N [--params-f32 V,...] [--profile-block N] [--repeat N]',
  'wb module quality MODULE --out DIR [--comparison FILE ...] [--progress] [--emit json,markdown,html]',
  'wb audio compare BASELINE.wav|render.json CANDIDATE.wav|render.json --out DIR',
  'Use --format json for a structured answer on stdout.',
].join('\n');

export async function audioCommand({ cmd, sub, rest, opts, fail }) {
  const format = opts.format ?? 'text';
  if (!['text', 'json'].includes(format)) fail('--format is text or json');
  if (!opts.out) fail(audioUsage);
  const dir = path.resolve(opts.out);
  try {
    if (opts.progress && !(cmd === 'module' && sub === 'quality')) fail('--progress requires module quality.');
    if (cmd === 'module' && sub === 'quality') {
      if (rest.length !== 1) fail(audioUsage);
      const exe = process.platform === 'win32' ? 'dsp-quality.exe' : 'dsp-quality';
      const target = process.env.CARGO_TARGET_DIR ? path.resolve(ROOT, process.env.CARGO_TARGET_DIR) : targetDir('');
      const binary = process.env.DIGI_DSP_QUALITY_BIN ?? path.join(target, 'release', exe);
      const args = [rest[0], '--out', dir, '--format', format];
      if (opts.emit !== undefined) {
        if (!opts.emit.split(',').every((format) => ['json', 'markdown', 'html'].includes(format.trim())))
          fail('--emit requires a comma-separated list of json, markdown or html');
        args.push('--emit', opts.emit);
      }
      if (opts.progress) args.push('--progress');
      let input;
      if (opts.comparison?.length) {
        input = JSON.stringify(prepareAttachments(opts.comparison, dir));
        args.push('--attachments-stdin');
      }
      const done = spawnSync(binary, args, {
        cwd: ROOT,
        stdio: [input ? 'pipe' : 'ignore', 'inherit', 'inherit'],
        input,
      });
      if (done.error) fail(`Could not start ${binary}: ${done.error.message}. Run mise run dsp-quality:build.`, 1);
      return done.status ?? 1;
    }
    if (cmd === 'module' && sub === 'render') {
      const want = opts.case ?? [];
      if (rest.length !== 1 || want.length !== 1 || !DEVICES.includes(opts.device))
        fail(audioUsage + '\nAvailable rig devices: ' + DEVICES.join(', '));
      const emit = new Set((opts.emit ?? 'wav,json').split(',').map((s) => s.trim()));
      if ([...emit].some((name) => name !== 'wav' && name !== 'json')) fail('--emit is wav, json or wav,json');
      let send;
      const amount = opts['send-amount'];
      const block = opts['profile-block'];
      const repeat = opts.repeat;
      const params = opts['params-f32']?.split(',').map((p) => p.trim()) ?? [];
      if (amount !== undefined) {
        if (!amount.trim() || params.includes('') || block?.trim() === '' || repeat?.trim() === '')
          fail('Send amount, parameter values, repeat and profile block must be numbers.');
        send = {
          amount: Number(amount),
          params: params.map(Number),
          profileBlock: block === undefined ? undefined : Number(block),
          repeat: repeat === undefined ? undefined : Number(repeat),
        };
      } else if (params.length || block !== undefined || repeat !== undefined)
        fail('--params-f32, --profile-block and --repeat need a listening send case with --send-amount.');
      const { files, manifest } = writeAudioRender(await renderCase(rest[0], opts.device, want[0], send), dir, emit);
      if (format === 'json') console.log(JSON.stringify({ files, ...manifest }));
      else {
        console.log(
          `${manifest.module} ${manifest.device} ${manifest.case} · ${manifest.tap} · ${manifest.summary.fingerprint.frames} frames`,
        );
        for (const file of Object.values(files)) console.log(file);
      }
      return 0;
    }
    if (sub !== 'compare' || rest.length !== 2) fail(audioUsage);
    const { file, report } = writeAudioComparison(rest[0], rest[1], dir);
    if (format === 'json') console.log(JSON.stringify({ file, ...report }));
    else {
      console.log(file);
      for (const warning of report.warnings) console.log(warning);
      if (report.pcm.mode === 'summary-only') console.log(`Summary only. ${report.pcm.reason}`);
      else console.log(report.pcm.identical ? 'PCM samples are identical.' : 'PCM samples differ.');
    }
    return 0;
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error), 1);
  }
}

function prepareAttachments(files, out) {
  mkdirSync(out, { recursive: true });
  const comparisons = [];
  const diagnostics = [];
  for (const file of files) {
    const note = (message) => diagnostics.push(`Comparison ${file}: ${message}`);
    try {
      comparisons.push(audioComparisonLinks(file, out, qualityMedia(out, note)));
    } catch (error) {
      note(
        `${String(error.message ?? error).replace(/\.$/, '')}. Restore the saved file or regenerate its comparison.`,
      );
    }
  }
  return { comparisons, diagnostics };
}
