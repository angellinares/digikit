import { Show, createResource, createSignal } from 'solid-js';
import type { Host } from '@digi/workbench-core/host/host.ts';
import { chooseImportedFolder, folderLabel, useDefaultImportedFolder } from './imported-folder-core';

/** The Settings section for the folder of imported modules: the `.dkmod` and `.dkm` files added in Transfer are kept there. */
export default function ImportedFolderSetting(props: { host: Pick<Host, 'fs' | 'imported'> }) {
  const [folder, { mutate }] = createResource(() => props.host.imported.folder());
  const [error, setError] = createSignal('');
  const run = async (action: () => Promise<Awaited<ReturnType<typeof useDefaultImportedFolder>> | null>) => {
    setError('');
    try {
      const next = await action();
      if (next) mutate(next);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  return (
    <section aria-label="Imported modules">
      <h3>Imported modules</h3>
      <p>The module files you add in Transfer are kept in this folder.</p>
      <Show when={folder()} fallback={<p>{folder.error ? String(folder.error) : 'Reading the folder'}</p>}>
        {(f) => (
          <p>
            <code data-testid="imported-folder">{folderLabel(f())}</code>
          </p>
        )}
      </Show>
      <button type="button" onClick={() => void run(() => chooseImportedFolder(props.host))}>
        Choose folder
      </button>
      <Show when={folder()?.custom}>
        <button type="button" onClick={() => void run(() => useDefaultImportedFolder(props.host))}>
          Use the default folder
        </button>
      </Show>
      <Show when={error()}>
        <p role="alert">{error()}</p>
      </Show>
    </section>
  );
}
