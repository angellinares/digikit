// The folder of imported files (host.imported: the desktop's Tauri commands) as a LibrarySource: the `.dkm` and `.dkmod` files the user added.
import type { ImportedHost } from '../host/host.ts';
import type { LibrarySource } from './library-source.ts';

const PREFIX = 'imported/';
const nameOf = (path: string): string => {
  if (!path.startsWith(PREFIX)) throw new Error(`${path} is not a file of the imported folder`);
  return path.slice(PREFIX.length);
};

export function importedSource(imported: ImportedHost): LibrarySource {
  return {
    id: 'imported',
    scan: async () => (await imported.scan()).map((f) => ({ path: PREFIX + f.path, size: f.size })),
    read: async (_device, path) => new Uint8Array(await imported.read(nameOf(path))),
    keep: async (name, bytes) => PREFIX + (await imported.keep(name, bytes)),
    remove: (path) => imported.remove(nameOf(path)),
  };
}
