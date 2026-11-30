import { Show, createEffect, createSignal, onCleanup } from 'solid-js';
import DigikitMark from '@digi/workbench-core/ui/brand/DigikitMark.tsx';

/** How long the dark background may stand alone before the static mark appears. */
const FALLBACK_AFTER = 1500;

/** "github.com/org/repo" from the repository address. */
const shown = (url: string) => url.replace(/^[a-z]+:\/\//i, '').replace(/(\.git)?\/*$/, '');

export default function AboutDialog(props: {
  open: boolean;
  version?: string;
  repository?: string;
  onOpenRepository: () => void;
  onClose: () => void;
  mountScene?: (host: HTMLElement) => Promise<{ destroy(): void }>;
}) {
  let screen: HTMLDivElement | undefined;
  let scene: HTMLDivElement | undefined;
  const [loaded, setLoaded] = createSignal(false);
  const [fallback, setFallback] = createSignal(false);

  createEffect(() => {
    if (!props.open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') props.onClose();
    };
    document.addEventListener('keydown', onKey);
    screen?.focus();
    onCleanup(() => document.removeEventListener('keydown', onKey));
  });

  createEffect(() => {
    const mount = props.mountScene;
    if (!props.open || !scene) return;
    // Only the dark background shows while the scene loads; the static mark is for a scene that fails or is late.
    if (!mount) {
      setFallback(true);
      return;
    }
    let cancelled = false;
    let mounted: { destroy(): void } | undefined;
    const late = setTimeout(() => setFallback(true), FALLBACK_AFTER);
    mount(scene).then(
      (result) => {
        if (cancelled) result.destroy();
        else {
          mounted = result;
          clearTimeout(late);
          setLoaded(true);
        }
      },
      () => {
        clearTimeout(late);
        if (!cancelled) setFallback(true);
      },
    );
    onCleanup(() => {
      cancelled = true;
      clearTimeout(late);
      mounted?.destroy();
      setLoaded(false);
      setFallback(false);
    });
  });

  return (
    <Show when={props.open}>
      <div
        class="about-screen"
        role="dialog"
        aria-modal="true"
        aria-labelledby="about-title"
        tabindex="-1"
        ref={screen}
        onClick={() => props.onClose()}
      >
        <div class="about-scene" aria-hidden="true">
          <div class="about-canvas" classList={{ loaded: loaded() }} ref={scene} />
          <Show when={fallback() && !loaded()}>
            <div class="about-fallback">
              <DigikitMark size={160} />
            </div>
          </Show>
        </div>
        <div class="about-content">
          <h2 id="about-title">digikit</h2>
          <p class="about-tagline">FIRMWARE · DSP · EMULATION</p>
          <Show when={props.version}>
            <p class="about-version">Workbench {props.version}</p>
          </Show>
          <Show when={props.repository}>
            {(url) => (
              <button
                type="button"
                class="about-repo"
                onClick={(event) => {
                  event.stopPropagation();
                  props.onOpenRepository();
                }}
              >
                {shown(url())}
              </button>
            )}
          </Show>
        </div>
      </div>
    </Show>
  );
}
