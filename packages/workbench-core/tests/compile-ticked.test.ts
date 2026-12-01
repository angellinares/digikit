// Compile on install (src/transfer/compile-ticked.ts): only the ticked source modules are compiled, a compile error leaves that module out with its log.
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { CompileError } from '../src/library/module-compiler.ts';
import {
  libraryModule,
  mergeView,
  uncompiledModule,
  type TransferEvent,
  type TransferView,
} from '../src/modules/dktransfer.ts';
import type { LibraryFile } from '../src/transfer/env.ts';
import { storageLine } from '../src/transfer/transfer-core.ts';
import { compileTicked } from '../src/transfer/compile-ticked.ts';
import { dkm } from './library-fixtures.ts';

const source = (id: string) => ({ id, version: '0.1.0', group: 'Machines' as const, needs: [], requires: [] });
const files: LibraryFile[] = [
  { path: 'em/a.dkm', size: 0, uncompiled: source('em/a') },
  { path: 'em/b.dkm', size: 0, uncompiled: source('em/b') },
  { path: 'em/bad.dkm', size: 0, uncompiled: source('em/bad') },
];

async function run(ids: string[]) {
  const listed = [
    uncompiledModule(source('em/a')),
    uncompiledModule(source('em/b')),
    uncompiledModule(source('em/bad')),
    (await libraryModule(dkm('em/built')))!,
  ];
  const read: string[] = [];
  const events: TransferEvent[] = [];
  const out = await compileTicked(
    listed,
    files,
    ids,
    async (path) => {
      read.push(path);
      if (path === 'em/bad.dkm') throw new CompileError('x.c:1: error: bad');
      return dkm(path.replace('.dkm', ''));
    },
    () => null,
    (e) => events.push(e),
  );
  return { ...out, read, events };
}

test('only the ticked source modules are compiled; the rest of the library is left as listed', async () => {
  const { library, failed, read, events } = await run(['em/a', 'em/built']);
  assert.deepEqual(read, ['em/a.dkm']);
  assert.deepEqual(events, [{ event: 'build', id: 'em/a' }]);
  assert.deepEqual(failed, []);
  const byId = new Map(library.map((m) => [m.id, m]));
  assert.ok(byId.get('em/a')!.bytes.length > 0 && !byId.get('em/a')!.uncompiled, 'the ticked one has its .dkm');
  assert.ok(byId.get('em/b')!.uncompiled, 'the unticked one is still a row');
  assert.equal(library.length, 4);
});

test('a module that does not compile is told with its log and left out, and the others go on', async () => {
  const { library, failed, events } = await run(['em/bad', 'em/b']);
  assert.deepEqual(failed, ['em/bad']);
  assert.deepEqual(events, [
    { event: 'build', id: 'em/b' },
    { event: 'build', id: 'em/bad' },
    { event: 'compile-failed', id: 'em/bad', log: 'x.c:1: error: bad' },
  ]);
  assert.ok(library.find((m) => m.id === 'em/b')!.bytes.length > 0);
  assert.ok(library.find((m) => m.id === 'em/bad')!.uncompiled);
});

test('an error that is not a compile error is thrown', async () => {
  const listed = [uncompiledModule(source('em/a'))];
  await assert.rejects(
    compileTicked(
      listed,
      files,
      ['em/a'],
      async () => Promise.reject(new Error('the worker died')),
      () => null,
      () => {},
    ),
    /the worker died/,
  );
});

test('sizes: a source module has none before a build, and the device row shows the card file size', () => {
  const src = { ...uncompiledModule(source('em/a')), path: 'modules/machines/em-a.dkm' };
  assert.equal(src.file_size, 0);
  assert.equal(uncompiledModule({ ...source('em/a'), size: 1500 }).file_size, 1500);
  const view = mergeView([src], [{ path: src.path, size: 2724, hash: 'h' }], [], null, {});
  const row = view.modules[0]!;
  assert.equal(row.file_size, 0);
  assert.equal(row.card_size, 2724);
  assert.match(
    storageLine({ ...(view as unknown as TransferView), usage: undefined, free_bytes: 0 }),
    /^Modules: 1 file, 2\.7 KiB/,
  );
});
