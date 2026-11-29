// Whether a library entry can be installed on a target: one state per entry, with the reasons when it cannot. The checks are the existing ones and
// live where they were (service id and version, service ABI, port file: modules/services.ts `resolveServices`; the header table of an older runtime:
// `hasHeaderTable` below); this file only gathers their answers in one shape.
import { HEADER_BYTES, TABLE_MAGIC } from '@digi/dk-session';
import { tableVersionOk } from '../modules/module-path.ts';
import {
  readNeeds,
  resolveServices,
  type PortFile,
  type RuntimeIdentity,
  type ServiceFile,
  type ServiceRefusal,
} from '../modules/services.ts';

/** What to tell a person about a file with no header table or another table version: it was built for an older runtime (the loader's E_CONTRACT). */
export const OLDER_RUNTIME_TEXT = 'module built for an older runtime: rebuild it';

/** Whether the bytes (the header and the table behind it, as `groupOf` reads them) carry the header table of this runtime; false means `OLDER_RUNTIME_TEXT`. */
export function hasHeaderTable(f: Uint8Array): boolean {
  if (f.length < HEADER_BYTES) return false;
  const v = new DataView(f.buffer, f.byteOffset, f.length);
  const off = v.getUint32(0x90);
  const size = v.getUint32(0x94);
  return (
    size >= 8 && off + size <= f.length && v.getUint32(off) === TABLE_MAGIC && tableVersionOk(v.getUint16(off + 4))
  );
}

/** One reason an entry is refused. */
export type CompatibilityReason =
  /** A service the module needs is missing, too old, built for another ABI, or does not fit the provider slots. */
  | { why: 'service'; refusal: ServiceRefusal }
  /** The file has no header table of this runtime. */
  | { why: 'older-runtime'; text: string }
  /** A `.dkmod` that lists devices and not the target's. */
  | { why: 'device'; text: string }
  /** The `.dkmod` did not compile for the target; `text` is the compiler's log. */
  | { why: 'compile'; text: string };

export type Compatibility =
  | { kind: 'ok' }
  | { kind: 'refused'; reasons: CompatibilityReason[] }
  /** Nothing to check against (no target connected, or no compiler for a source package). */
  | { kind: 'unchecked' };

export const OK: Compatibility = { kind: 'ok' };
export const UNCHECKED: Compatibility = { kind: 'unchecked' };

export function refused(...reasons: CompatibilityReason[]): Compatibility {
  return { kind: 'refused', reasons };
}

/** What the checks need of the target: its runtime, and the services and port files the app can install for it. */
export interface CompatibilityTarget {
  identity: RuntimeIdentity;
  services: ServiceFile[];
  ports: PortFile[];
  /** The name hashes of the services the runtime itself provides (no `.dks` file). */
  runtimeServices: Set<number>;
}

/** The service refusal among an entry's reasons, if any. */
export function serviceRefusalOf(c: Compatibility | undefined): ServiceRefusal | undefined {
  if (c?.kind !== 'refused') return undefined;
  for (const r of c.reasons) if (r.why === 'service') return r.refusal;
  return undefined;
}

/**
 * The compatibility of each built module (by id) with the target: the service resolution of all of them together (a module that is chosen first
 * can take a provider slot from a later one), and the header table of its file. Without a target every module is `unchecked`.
 */
export function checkModules(
  modules: { id: string; bytes: Uint8Array }[],
  target: CompatibilityTarget | undefined,
): Map<string, Compatibility> {
  const out = new Map<string, Compatibility>();
  if (!target) {
    for (const m of modules) out.set(m.id, UNCHECKED);
    return out;
  }
  const { refused: refusals } = resolveServices(
    modules.map((m) => ({ id: m.id, needs: readNeeds(m.bytes) })),
    target.services,
    target.identity,
    target.runtimeServices,
    target.ports,
  );
  for (const m of modules) {
    const reasons: CompatibilityReason[] = [];
    if (!hasHeaderTable(m.bytes)) reasons.push({ why: 'older-runtime', text: OLDER_RUNTIME_TEXT });
    const r = refusals.find((x) => x.module === m.id);
    if (r) reasons.push({ why: 'service', refusal: r });
    out.set(m.id, reasons.length ? refused(...reasons) : OK);
  }
  return out;
}

/** The compatibility of a file already on the card: only its header table says whether it fits this runtime. */
export function checkCardFile(header: Uint8Array): Compatibility {
  return hasHeaderTable(header) ? OK : refused({ why: 'older-runtime', text: OLDER_RUNTIME_TEXT });
}
