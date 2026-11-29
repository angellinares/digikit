// What a target test needs on the device before its project flow can start: `digikit/debug` (PEEK and the view observer), `digikit/remote` (keys),
// the module of the library that brings in the project service, and the module under test, each the build of the library and loaded. A module that is missing or differs is
// installed from the library through Transfer's install (with the services it needs), then added to the boot selection with a restart (`addToBootSelection`).
// This runs before any project flow and uses only core commands (INFO, LIST, MODULES, PUT, SELECT, RESTART): a fresh device cannot be read by PEEK until debug loads.
import type { TransferRow } from '../modules/dktransfer.ts';
import type { BootSelectionResult } from '../transfer/boot-selection.ts';
import { bootSelectionText } from '../transfer/boot-selection.ts';

/** The service the project flow needs on the device (the name a module's NEEDS carry, `service` of `services/project`). */
export const PROJECT_SERVICE = 'project';

const FLOW_BASE = ['digikit/debug', 'digikit/remote'] as const;

/**
 * The library module that brings in the project service: a module whose service needs include it, a `Tools` module first, then the least id. Refuses when the
 * library has none.
 */
export function projectCarrier(rows: readonly TransferRow[]): { ok: true; id: string } | { ok: false; error: string } {
  const carriers = rows
    .filter((row) => row.id && row.group !== 'Services' && row.services?.some((s) => s.stem === PROJECT_SERVICE))
    .sort((a, b) => Number(a.group !== 'Tools') - Number(b.group !== 'Tools') || (a.id! < b.id! ? -1 : 1));
  const id = carriers[0]?.id;
  return id ? { ok: true, id } : { ok: false, error: 'No module in the library brings in the project service.' };
}

/** The modules the project flow itself drives the device with: debug, remote and the project service's carrier. */
export function flowModules(
  rows: readonly TransferRow[],
): { ok: true; ids: string[]; carrier: string } | { ok: false; error: string } {
  const found = projectCarrier(rows);
  return found.ok ? { ok: true, ids: [...FLOW_BASE, found.id], carrier: found.id } : found;
}

/** Transfer, as far as the provisioning uses it. */
export interface ProvisionPort {
  /** The library rows with their state on the device (`TransferBackend.list`). */
  rows(): Promise<TransferRow[]>;
  /** Uploads the library modules by id with the services they need (`TransferBackend.install`). */
  install(ids: string[]): Promise<{ refused: { module: string }[] }>;
  addToBootSelection(paths: string[]): Promise<BootSelectionResult>;
}

export interface ProvisionNeed {
  id: string;
  path: string;
  why: 'not on device' | 'differs' | 'not loaded';
}

export type ProvisionPlan = { ok: true; needed: ProvisionNeed[] } | { ok: false; error: string };

/** The modules of `ids` that are not yet on the device as the library's build and loaded; a module the library lacks refuses the plan. */
export function planProvision(rows: readonly TransferRow[], ids: readonly string[]): ProvisionPlan {
  const needed: ProvisionNeed[] = [];
  for (const id of new Set(ids)) {
    const row = rows.find((r) => r.id === id);
    if (!row) return { ok: false, error: `The library has no ${id}. Build it, then try again.` };
    if (row.service_refusal) return { ok: false, error: `${id} cannot be installed on this device.` };
    const why = row.on_card === 'no' ? 'not on device' : row.on_card === 'other version' ? 'differs' : undefined;
    if (why) needed.push({ id, path: row.path, why });
    else if (!row.loaded) needed.push({ id, path: row.path, why: 'not loaded' });
  }
  return { ok: true, needed };
}

/** The sentence that asks the user's OK. */
export const provisionText = (needed: readonly ProvisionNeed[]) =>
  `Workbench will install ${needed.map((n) => n.id).join(', ')} and restart the device.`;

/** Installs what the plan lists, adds it to the boot selection with a restart, and checks that all of `ids` are current and loaded afterwards. */
export async function provision(
  port: ProvisionPort,
  ids: readonly string[],
  needed: readonly ProvisionNeed[],
): Promise<void> {
  const upload = needed.filter((n) => n.why !== 'not loaded').map((n) => n.id);
  if (upload.length) {
    const { refused } = await port.install(upload);
    if (refused.length) throw new Error(`The service check refused ${refused.map((r) => r.module).join(', ')}.`);
  }
  const result = await port.addToBootSelection(needed.map((n) => n.path));
  if (result.failed.length) throw new Error(bootSelectionText(result));
  const after = planProvision(await port.rows(), ids);
  if (!after.ok) throw new Error(after.error);
  if (after.needed.length)
    throw new Error(`After the restart ${after.needed.map((n) => `${n.id} (${n.why})`).join(', ')} is not ready.`);
}
