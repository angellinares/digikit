// `PatchkitTools` on an instance of patchkit.wasm (packages/patchkit/src/wasm.rs): the arguments are copied into its memory for the call and freed after it.
import type { DkmodInfo } from '../dkmod-reader.ts';
import { readFileBundle } from './file-bundle.ts';
import { PatchkitFailure, type PatchkitTools } from './tools.ts';

interface Exports {
  memory: WebAssembly.Memory;
  pk_alloc(n: number): number;
  pk_free(p: number, n: number): void;
  pk_err_ptr(): number;
  pk_err_len(): number;
  pk_plan_ptr(): number;
  pk_plan_len(): number;
  pk_out_ptr(): number;
  pk_out_len(): number;
  [call: string]: unknown;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

export function patchkitTools(instance: WebAssembly.Instance): PatchkitTools {
  const x = instance.exports as unknown as Exports;
  const take = (ptr: () => number, len: () => number) => new Uint8Array(x.memory.buffer, ptr(), len()).slice();
  /** Calls `fn` with each argument copied in (text as UTF-8); a non-zero result is the reason in `pk_err_*`. */
  function call(fn: string, ...args: (string | Uint8Array)[]): void {
    const bytes = args.map((a) => (typeof a === 'string' ? enc.encode(a) : a));
    const ptrs = bytes.map((b) => x.pk_alloc(b.length));
    try {
      const flat = bytes.flatMap((b, i) => {
        new Uint8Array(x.memory.buffer, ptrs[i]!, b.length).set(b);
        return [ptrs[i]!, b.length];
      });
      if ((x[fn] as (...a: number[]) => number)(...flat) !== 0)
        throw new PatchkitFailure(fn, dec.decode(take(x.pk_err_ptr, x.pk_err_len)));
    } finally {
      bytes.forEach((b, i) => x.pk_free(ptrs[i]!, b.length));
    }
  }
  const plan = () => dec.decode(take(x.pk_plan_ptr, x.pk_plan_len));
  const out = () => take(x.pk_out_ptr, x.pk_out_len);
  return {
    dkmodInfo(dkmod) {
      call('pk_dkmod_read', dkmod);
      return JSON.parse(plan()) as DkmodInfo;
    },
    dkmodFiles(dkmod) {
      call('pk_dkmod_files', dkmod);
      return readFileBundle(out());
    },
    moduleIds(manifest, id) {
      call('pk_module_ids', manifest, id);
      return plan();
    },
    sharcObject(input) {
      call('pk_sharc_object', JSON.stringify(input));
      return plan();
    },
    cfObject(elf, meta) {
      call('pk_cf_object', elf, JSON.stringify(meta));
      return plan();
    },
    pack(bundle, id, device) {
      call('pk_pack', JSON.stringify(bundle), id, device);
      return out();
    },
  };
}
