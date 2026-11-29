// The "Imported modules" setting (src/imported-folder-core.ts) over a fake Host.
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { createFakeHost } from '@digi/workbench-core/host/fake-host.ts';
import { chooseImportedFolder, folderLabel, useDefaultImportedFolder } from '../src/imported-folder-core';

const DEFAULT = { path: '/data/modules', custom: false };

test('the folder dialog starts at the folder in use and the picked folder becomes the setting', async () => {
  const host = createFakeHost({
    'imported.folder': DEFAULT,
    'fs.pickFolder': '/Users/me/modules',
    'imported.setFolder': (path: string) => ({ path, custom: true }),
  });
  assert.deepEqual(await chooseImportedFolder(host), { path: '/Users/me/modules', custom: true });
  assert.deepEqual(host.argsOf('fs.pickFolder'), [[{ start: '/data/modules', title: 'Folder of imported modules' }]]);
  assert.deepEqual(host.argsOf('imported.setFolder'), [['/Users/me/modules']]);
});

test('cancelling the dialog changes nothing', async () => {
  const host = createFakeHost({ 'imported.folder': DEFAULT, 'fs.pickFolder': null });
  assert.equal(await chooseImportedFolder(host), null);
  assert.deepEqual(host.commands(), ['imported.folder', 'fs.pickFolder']);
});

test('the default folder is asked for again with null, and the label says which folder is in use', async () => {
  const host = createFakeHost({ 'imported.setFolder': DEFAULT });
  assert.deepEqual(await useDefaultImportedFolder(host), DEFAULT);
  assert.deepEqual(host.argsOf('imported.setFolder'), [[null]]);
  assert.equal(folderLabel(DEFAULT), '/data/modules (default)');
  assert.equal(folderLabel({ path: '/Users/me/modules', custom: true }), '/Users/me/modules');
});
