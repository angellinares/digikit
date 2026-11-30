// The runtime word of a module file header (offset 0x30): the one decode, and the runtime's rule on it.
// The rule is `runtime_accepts` (runtime/core/abi/src/runtime_state.rs): the same major and minor, and a patch not above the runtime's.

/** Offset of the runtime word in a module header. */
const RUNTIME_WORD_AT = 0x30;
/** The header bytes the word needs (it ends at 0x34). */
const RUNTIME_WORD_END = 0x34;
/** The trace flag of the word: not part of the version. */
const TRACE_FLAG = 0x80000000;

/** The runtime word of a header: the version it needs (major << 16 | minor << 8 | patch; 0: it links no import) and the trace flag. */
export interface RuntimeWord {
  version: number;
  trace: boolean;
}

/** The runtime word of the header bytes; undefined when they are shorter than the word. */
export function readRuntimeWord(head: Uint8Array): RuntimeWord | undefined {
  if (head.length < RUNTIME_WORD_END) return undefined;
  const raw = new DataView(head.buffer, head.byteOffset, head.length).getUint32(RUNTIME_WORD_AT);
  return { version: (raw & ~TRACE_FLAG) >>> 0, trace: (raw & TRACE_FLAG) !== 0 };
}

/** Whether a runtime of version `device` loads a module that needs `needs` (0.x semver; the trace flag is no part of either). */
export function runtimeAccepts(device: number, needs: number): boolean {
  const n = (needs & ~TRACE_FLAG) >>> 0;
  const d = (device & ~TRACE_FLAG) >>> 0;
  return n === 0 || (n >>> 8 === d >>> 8 && (n & 255) <= (d & 255));
}
