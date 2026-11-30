import { Show, createEffect, onCleanup } from 'solid-js';
import DigikitMark from '@digi/workbench-core/ui/brand/DigikitMark.tsx';

/** "github.com/org/repo" from the repository address. */
const shown = (url: string) => url.replace(/^[a-z]+:\/\//i, '').replace(/(\.git)?\/*$/, '');

export default function AboutDialog(props: {
  open: boolean;
  version?: string;
  repository?: string;
  onOpenRepository: () => void;
  onClose: () => void;
}) {
  let card: HTMLDivElement | undefined;
  createEffect(() => {
    if (!props.open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') props.onClose();
    };
    document.addEventListener('keydown', onKey);
    card?.focus();
    onCleanup(() => document.removeEventListener('keydown', onKey));
  });

  return (
    <Show when={props.open}>
      <div class="about-backdrop" onClick={() => props.onClose()}>
        <div
          class="about-card"
          role="dialog"
          aria-modal="true"
          aria-labelledby="about-title"
          tabindex="-1"
          ref={card}
          onClick={(event) => event.stopPropagation()}
        >
          <DigikitMark size={96} />
          <h2 id="about-title">Digikit</h2>
          <Show when={props.version}>
            <p class="about-version">Workbench {props.version}</p>
          </Show>
          <Show when={props.repository}>
            {(url) => (
              <button type="button" class="about-repo" onClick={() => props.onOpenRepository()}>
                {shown(url())}
              </button>
            )}
          </Show>
        </div>
      </div>
    </Show>
  );
}
