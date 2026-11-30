import path from 'node:path';
import type { Device } from '../index.ts';
import { cachedCard, cardKey, fileSha } from './card-cache.ts';
import { buildBaseImage } from './card-store.ts';
import { moduleArtifact } from '../rig/module-artifact.ts';
import { neededServices, servicePath, type CardService } from '../rig/service-files.ts';

/** The services that the packed modules `files` need, as store entries (`services/<name>.dks`, as packed) with the service each one provides. `keep` leaves out services. */
export function serviceEntries(
  device: Device,
  files: string[],
  keep: (needed: CardService) => boolean = () => true,
): { name: string; file: string; service: string }[] {
  return neededServices(files)
    .filter(keep)
    .map((needed) => ({
      name: servicePath(needed.service),
      file: moduleArtifact(device, needed.moduleId),
      service: needed.service,
    }));
}

export interface SeededCard {
  /** Names the kind of card in its cache key. */
  kind: string;
  /** Modules by file name below `digikit/modules`. */
  modules: { name: string; file: string }[];
  /** Service files as store entries (`serviceEntries`). */
  services: { name: string; file: string }[];
  /** The firmware port file (`cardPortFile`), for a card with services. */
  port?: { name: string; file: string };
  /** The store paths written to `digikit/selection.txt`. */
  selection: string[];
  /** Part of the key, for a card that is changed after the build (`after`). */
  settings?: unknown;
  /** Called with the output of the plusdrive run. */
  onBuilt?: (log: { stdout: string; stderr: string }) => void;
  /** Changes the built `card.img` before it is cached. */
  after?: (card: string) => void;
}

/**
 * A card of modules and services with a selection text, built once into the card cache under the key of its inputs. Its seed folder stays in the card
 * directory (`<card dir>/seed`): tests read the built modules from it.
 */
export function seededCard(device: Device, spec: SeededCard): Promise<string> {
  const key = cardKey(device, {
    kind: spec.kind,
    modules: spec.modules.map((f) => ({ name: f.name, sha: fileSha(f.file) })),
    services: spec.services.map((f) => ({ name: path.basename(f.name), sha: fileSha(f.file) })),
    port: spec.port ? fileSha(spec.port.file) : undefined,
    selection: spec.selection,
    settings: spec.settings,
  });
  return cachedCard(key, async (work) => {
    const card = await buildBaseImage(device, {
      dir: work,
      name: 'card',
      seed: path.join(work, 'card', 'seed'),
      modules: [
        ...spec.modules.map((f) => ({ name: `modules/${f.name}`, file: f.file })),
        ...spec.services,
        ...(spec.port ? [spec.port] : []),
      ],
      seedSelection: spec.selection,
      onBuilt: spec.onBuilt,
    });
    spec.after?.(card);
    return card;
  });
}
