import type { TransferApp } from './app';
import { applyPendingAdd } from './read-transfer';
import type { TransferView } from './transfer-core';
import type { TransferRow } from '../modules/dktransfer';

/** The library rows of a new library read inside a view that already shows a device: a row of an unchanged file keeps what the device read said of it
 * (on the card, loaded, fit); a new or rebuilt one starts as "not on the device" until the device is read again. The device side is not touched. */
export function patchLibrary(view: TransferView, library: TransferView): TransferView {
  const shown = new Map(view.modules.map((r) => [r.path, r]));
  const same = (a: TransferRow, b: TransferRow) => a.file_size === b.file_size && a.version === b.version;
  return {
    ...view,
    modules: library.modules.map((r) => {
      const old = shown.get(r.path);
      return old && same(old, r) ? old : r;
    }),
  };
}

/** Show the library read: alone while there is no device list (or it is the library-only view), else inside the device list. */
export function showLibrary(app: TransferApp, library: TransferView): void {
  const { browsing, lastView, setBrowsing, setDeviceInfo, setLastView } = app.state;
  app.state.rememberLibrary(library);
  const view = lastView();
  let shown = library;
  if (!view || browsing() || view.device !== library.device) {
    setBrowsing(true);
    setDeviceInfo(undefined);
  } else shown = patchLibrary(view, library);
  setLastView(shown);
  applyPendingAdd(app, shown);
}

/**
 * Read the library alone: the files on the computer, nothing from a device. It is local work: no job, no wait on the target or on a device read,
 * and a device read that never answers does not hold it. The latest read wins.
 */
export async function readLibrary(app: TransferApp): Promise<void> {
  const { activeMode, browseDevice, isLatestLibraryRead, nextLibraryRead, setLibraryMessage } = app.state;
  if (activeMode() !== 'modules') return;
  const id = nextLibraryRead();
  try {
    const library = await app.backend.listLibrary(browseDevice());
    if (isLatestLibraryRead(id) && activeMode() === 'modules') showLibrary(app, library);
  } catch (e) {
    if (isLatestLibraryRead(id)) setLibraryMessage({ text: (e as Error).message ?? String(e), error: true });
  }
}
