import { errorLine } from '../modules/backend';
import type { TransferApp } from './app';
import { readLibrary } from './read-library';

/**
 * Run a local library operation (import, compile, remove) as a job of the `library` group: it never waits on or is refused by the target's job or a
 * device read, and it does not touch the target's slot or session. Its lines or error go to the library's own message, and the library is read again
 * at its end. A library job asked for while another one runs waits, in sight, and starts after it.
 */
export async function runLibrary(app: TransferApp, what: string, f: () => Promise<string[] | void>): Promise<void> {
  const { libraryBusy, queueJob, setLibraryMessage, takeWaiting } = app.state;
  const behind = libraryBusy();
  if (behind) {
    queueJob({ group: 'library', what, behind, start: () => void runLibrary(app, what, f) });
    return;
  }
  try {
    await app.jobs.runJob(what, { group: 'library' }, async () => {
      setLibraryMessage(undefined);
      try {
        const lines = await f();
        if (lines?.length) setLibraryMessage({ text: lines.join('\n'), error: false });
      } catch (e) {
        setLibraryMessage({ text: errorLine(e), error: true });
      }
      await readLibrary(app);
    });
  } finally {
    takeWaiting('library')?.start();
  }
}
