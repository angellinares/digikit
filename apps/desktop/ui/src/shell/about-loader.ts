/** Starts loading the About scene (and with it Pixi) once, so opening About finds the chunk loaded. No Pixi Application is made. */
export function createSceneWarmer(load: () => Promise<unknown> = () => import('./about-scene')) {
  let started = false;
  return () => {
    if (started) return;
    started = true;
    load().catch(() => {
      started = false;
    });
  };
}
