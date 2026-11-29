import { createSignal, onCleanup, onMount, Show } from 'solid-js';
import type { ModuleChannel } from '@digi/module-ui';
import type { ImportedPage } from '../../src/module-ui/imported-page-loader';

/**
 * The panel of an imported module's page: an element the page's own `mount` renders into. The page carries its own Solid, so it shares no reactive
 * root with Workbench; it is disposed with the panel. A page that throws in its mount is shown as an error, not as an empty panel.
 */
export default function ImportedPageMount(props: { page: ImportedPage; channel: ModuleChannel }) {
  let element!: HTMLDivElement;
  const [error, setError] = createSignal('');
  onMount(() => {
    try {
      // oxlint-disable-next-line solid/reactivity -- the page mounts once with the channel of this panel
      onCleanup(props.page.definition.mount(element, props.channel));
    } catch (e) {
      setError(
        `The page of ${props.page.definition.id} could not be shown: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  });
  return (
    <>
      <Show when={error()}>
        <p class="err" role="alert">
          {error()}
        </p>
      </Show>
      <div ref={element} class="imported-page" />
    </>
  );
}
