// The pure part of the "Imported modules" setting (ImportedFolderSetting.tsx): which folder holds the imported `.dkmod` and `.dkm` files, and
// changing it. Host tests: apps/desktop/ui/tests/imported-folder.test.ts.
import type { Host, ImportedFolder } from '@digi/workbench-core/host/host.ts';

type FolderHost = Pick<Host, 'fs' | 'imported'>;

/** The folder dialog, starting at the current folder; the folder now in use, or null when the user cancels (nothing changes). */
export async function chooseImportedFolder(host: FolderHost): Promise<ImportedFolder | null> {
  const current = await host.imported.folder();
  const picked = await host.fs.pickFolder({ start: current.path, title: 'Folder of imported modules' });
  return picked === null ? null : host.imported.setFolder(picked);
}

/** The default folder again. */
export const useDefaultImportedFolder = (host: FolderHost): Promise<ImportedFolder> => host.imported.setFolder(null);

export const folderLabel = (folder: ImportedFolder): string =>
  folder.custom ? folder.path : `${folder.path} (default)`;
