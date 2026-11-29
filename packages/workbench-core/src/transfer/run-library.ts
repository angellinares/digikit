import { errorLine } from '../modules/backend';
import type { TransferApp } from './app';
import { readLibrary } from './read-library';

/**
 * Run a local library operation (import, compile, remove) as a job of the `library` group: it never waits on or is refused by the target's job or a
 * device read, and it does not touch the target's slot or session. Its lines and its error go to the Log (the error also stays on the page, as its banner), and the library is read again
 * at its end. A library job asked for while another one runs waits, in sight, and starts after it.
 */
export async function runLibrary(app: TransferApp, what: string, f: () => Promise<string[] | void>): Promise<void> {
  const { libraryBusy, queueJob, setLibraryError, takeWaiting } = app.state;
  const behind = libraryBusy();
  if (behind) {
    queueJob({ group: 'library', what, behind, start: () => void runLibrary(app, what, f) });
    return;
  }
  try {
    await app.jobs.runJob(what, { group: 'library' }, async (job) => {
      setLibraryError(undefined);
      // what the library says while it works (Compiling x for a device) goes to the Log as it happens
      // (the library says an earlier note again when a nested step ends: a note is logged once)
      const logged = new Set<string>();
      const unsubscribe = app.env.library.onNote?.((text) => {
        if (!text || logged.has(text)) return;
        logged.add(text);
        job.note(text);
      });
      try {
        const lines = await f();
        for (const text of lines ?? []) app.env.logJob({ group: 'library', level: 'info', text });
      } catch (e) {
        const text = errorLine(e);
        setLibraryError(text);
        app.env.logJob({ group: 'library', level: 'error', text: `${what} failed: ${text}` });
      } finally {
        unsubscribe?.();
      }
      await readLibrary(app);
    });
  } finally {
    takeWaiting('library')?.start();
  }
}
