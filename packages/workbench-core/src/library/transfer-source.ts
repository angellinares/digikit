// The apps' existing library behind the LibrarySource interface: `TransferLibrary` of the desktop (the library folder, its Tauri scan) and of the site
// (`web-library.ts`: shipped files and the files the user added).
import type { TransferLibrary } from '../transfer/env.ts';
import type { LibrarySource } from './library-source.ts';

export function transferLibrarySource(id: string, library: TransferLibrary): LibrarySource {
  return {
    id,
    scan: (device) => library.scan(device),
    read: (device, path) => library.read(device, path),
  };
}
