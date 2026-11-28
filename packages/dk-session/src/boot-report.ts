import { MAX_SELECTION } from './gen_proto.ts';

/** The resident core's boot record as reported by INFO. */
export interface DkBootReport {
  /** Sequence of the selection record used at boot (0 when missing). It can repeat across boots. */
  sequence: number;
  /** Boot counter at the start of this boot. */
  counter: number;
  /** `BOOT_LEVEL.SAFE_*` code. */
  reason: number;
  /** `BOOT_LEVEL.CORE_*` code. */
  coreCause: number;
  stable: boolean;
  selected: number;
  loaded: number;
  /** Signed result codes in selection order. */
  results: number[];
}

const DKB1 = 0x444b4231;
const HEADER_BYTES = 32;

export function parseBootReport(body: Uint8Array): DkBootReport | undefined {
  if (body.length < HEADER_BYTES) return;
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  if (view.getUint32(0) !== DKB1) return;
  const stable = view.getUint32(20);
  const selected = view.getUint32(24);
  if (stable > 1 || selected > MAX_SELECTION || body.length < HEADER_BYTES + 4 * selected) return;
  return {
    sequence: view.getUint32(4),
    counter: view.getUint32(8),
    reason: view.getUint32(12),
    coreCause: view.getUint32(16),
    stable: stable === 1,
    selected,
    loaded: view.getUint32(28),
    results: Array.from({ length: selected }, (_, index) => view.getInt32(HEADER_BYTES + 4 * index)),
  };
}
