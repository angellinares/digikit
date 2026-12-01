import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'vitest';
import { loadKeys, parseKeys, runSteps, settledFrame } from '../src/dev/steps.ts';
import { fakeEmu } from './dev-fakes.ts';

test('keys read as inline text or as a JSON list, and a missing script takes one frame', () => {
  assert.deepEqual(parseKeys('tap:NO,wait:400,turn:ENC A:-2,shot:menu*1'), [
    { action: 'key', key: 'NO' },
    { action: 'wait', ms: 400 },
    { action: 'turn', encoder: 'ENC A', by: -2 },
    { action: 'shot', name: 'menu' },
  ]);
  assert.deepEqual(
    parseKeys('[{"tap":"SETTINGS"},{"wait_ms":300},{"turn":"ENC A","by":1},{"tap":["FUNC","SRC"]},{"shot":"x"}]'),
    [
      { action: 'key', key: 'SETTINGS' },
      { action: 'wait', ms: 300 },
      { action: 'turn', encoder: 'ENC A', by: 1 },
      { action: 'key', key: 'SRC', held: 'FUNC' },
      { action: 'shot', name: 'x' },
    ],
  );
  assert.throws(() => parseKeys('[{"nope":1}]'), /cannot read/);
  assert.throws(() => parseKeys('[{"tap":["A","B","C"]}]'), /chord/);
  assert.deepEqual(loadKeys(undefined), [{ action: 'shot', name: 'main' }]);
});

test('a key script file is read, and inline text longer than a file name is not mistaken for one', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'digi-keys-'));
  try {
    const file = path.join(dir, 'keys.txt');
    fs.writeFileSync(file, 'tap:YES\nshot:a');
    assert.equal(loadKeys(file).length, 2);
    assert.equal(loadKeys(`tap:YES${',tap:NO'.repeat(400)}`).length, 401);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('inputs wait for the firmware to take them, wait:MS is the explicit escape, wait:EVENT waits for the runtime, and every step reports what was shown', async () => {
  const emu = fakeEmu();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'digi-steps-'));
  try {
    const seen = await runSteps(emu, parseKeys('tap:DOWN,turn:ENC A:3,wait:50,wait:MOD_LOAD,shot:menu'), dir);
    assert.deepEqual(emu.calls, [
      'tap DOWN until drained',
      'turn ENC A 3 until drained',
      'wait {"ms":50,"why":"key script wait:MS"}',
      'event MOD_LOAD 10000',
    ]);
    assert.deepEqual(
      seen.map((s) => s.step),
      ['tap:DOWN', 'turn:ENC A:3', 'wait:50', 'wait:MOD_LOAD', 'shot:menu'],
    );
    assert.ok(seen.every((s) => s.stack[0] === '1:2*' && /^[0-9a-f]{8}$/.test(s.frame)));
    assert.equal(seen[4]!.shot, path.join(dir, 'menu.png'));
    const png = fs.readFileSync(seen[4]!.shot!);
    assert.deepEqual([...png.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
    assert.equal(png.readUInt32BE(16), 512); // 4x OLED: 128 x 64 becomes 512 x 256
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a shot waits until two reads of the frame agree, and takes a frame that never settles as it is', async () => {
  const emu = fakeEmu();
  const a = new Uint8Array(1024).fill(1);
  const b = new Uint8Array(1024).fill(2);
  emu.frames = [a, b, b.slice()]; // the fake reads index clock/60: the redraw lands after 60 ms and the next read agrees
  const settled = await settledFrame(emu);
  assert.equal(settled[0], 2);
  const moving = fakeEmu();
  moving.frames = Array.from({ length: 80 }, (_, i) => new Uint8Array(1024).fill(i + 1));
  assert.ok((await settledFrame(moving))[0]! > 1);
});
