import fs from 'node:fs';
import type { Device, RuntimeBaseline } from '../index.ts';
import { record } from './artifacts.ts';
import { seededCard, serviceEntries } from '../card/card-builder.ts';
import { plusdriveBinary } from '../card/card-store.ts';
import { dropsService } from './fx-service-drop.ts';
import { moduleArtifact } from './module-artifact.ts';
import { seedSettingsCard } from '../card/settings-record.ts';
import { cardPortFile } from './service-files.ts';
import type { PreparedRuntimePlan } from './runtime-plan.ts';
import { bootIdentityGuard } from './boot-guard.ts';
import type { RigCards } from './rig-options.ts';

/**
 * One baseline per preset: every card holds the complete inventory and the preset's selection. Native plusdrive owns the card encoding; each card is built once
 * into the card cache (equal inputs, the builder sources among them, give the same card and snapshot). Returns the baselines and the services the cards hold.
 */
export async function presetBaselines(
  device: Device,
  cards: Required<Pick<RigCards, 'presets' | 'inventory'>>,
  artifacts: string,
  prepared: PreparedRuntimePlan | undefined,
): Promise<{ baselines: Map<string, RuntimeBaseline>; services: Set<string> }> {
  const { presets, inventory } = cards;
  const fileName = inventory.fileName ?? ((_id: string, index: number) => `m${index}.dkm`);
  const binary = plusdriveBinary();
  if (!fs.existsSync(binary)) throw new Error(`prepare prebuilt plusdrive separately: ${binary}`);
  const names = inventory.modules.map(fileName);
  const baselines = new Map<string, RuntimeBaseline>();
  const services = new Set<string>();
  for (const [tag, preset] of Object.entries(presets)) {
    if (!/^[a-zA-Z0-9_-]+$/.test(tag)) throw new Error(`invalid route preset directory ${tag}`);
    if (
      new Set(preset.selection).size !== preset.selection.length ||
      preset.selection.some((file) => !names.some((name) => file === `modules/${name}`))
    )
      throw new Error(`invalid route preset selection ${tag}`);
    const files = inventory.modules.map((id, index) => {
      try {
        return { name: names[index]!, file: moduleArtifact(device, id) };
      } catch (error) {
        throw new Error(
          `the cards need prepared ${id} and the prebuilt native plusdrive card builder; ${String(error)}`,
        );
      }
    });
    // the services the inventory needs (fx.dks) go on the card as packed, with the port file; a preset with `noServices` leaves out all (`true`) or the named ones (the effect is refused)
    const entries = serviceEntries(
      device,
      files.map((f) => f.file),
      (needed) => !dropsService(preset.noServices, needed.service),
    );
    for (const entry of entries) services.add(entry.service);
    const cardImage = await seededCard(device, {
      kind: inventory.kind,
      modules: files,
      services: entries,
      port: entries.length ? cardPortFile(device) : undefined,
      selection: preset.selection,
      settings: preset.settings?.length ? preset.settings : undefined,
      onBuilt: (log) => record(artifacts, `card-${tag}`, log),
      after: (out) => {
        if (preset.settings?.length)
          record(artifacts, `settings-${tag}`, seedSettingsCard(out, device, preset.settings));
      },
    });
    if (inventory.pinImage && !prepared?.preparedImage)
      throw new Error('explicit route plan lacks prepared image identity');
    baselines.set(tag, {
      cardImage,
      ...(inventory.pinImage ? { preparedImage: prepared!.preparedImage! } : {}),
      // A targeted run-time invariant guard, not the legacy launch-time expansion write-watch/flush proof.
      guard: bootIdentityGuard(prepared, true),
    });
  }
  return { baselines, services };
}
