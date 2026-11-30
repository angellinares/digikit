// What a .dkm takes of the device (arena, DSP area, rows), from `pk_needs` of patchkit.wasm: the Rust code (packages/dkneeds) that infers it from
// the file's own contents and that the DIGIKIT menu runs on the card's files, and the fit rule of those needs (`pk_fit`, fit.ts). There is no
// TypeScript copy of the arithmetic.
// Written without TS-only runtime syntax so node can import it for the tests.
import type { DkmodInfo } from '../library/dkmod-reader.ts';
import type { FitAnswer, FitRequest, KeysCheck, Needs } from './fit.ts';

interface Exports {
  memory: WebAssembly.Memory;
  pk_alloc(n: number): number;
  pk_free(p: number, n: number): void;
  pk_needs(p: number, n: number): number;
  pk_fit(p: number, n: number): number;
  pk_dkmod_read(p: number, n: number): number;
  pk_dkmod_page(p: number, n: number): number;
  pk_out_ptr(): number;
  pk_out_len(): number;
  pk_keys_check(p: number, n: number, q: number, m: number): number;
  pk_plan_ptr(): number;
  pk_plan_len(): number;
  pk_err_ptr(): number;
  pk_err_len(): number;
}

/** What the apps use of the needs reader; a test gives a stub of it where real wasm is not needed. */
export type NeedsLike = Pick<DkNeeds, 'read' | 'fit' | 'of' | 'keys'>;

/** The needs reader: one instance of patchkit.wasm (no bundle is needed: the function reads the bytes it is given and nothing else). */
export class DkNeeds {
  private x: Exports;
  private constructor(x: Exports) {
    this.x = x;
  }
  static async create(wasm: BufferSource): Promise<DkNeeds> {
    const { instance } = await WebAssembly.instantiate(wasm, {});
    return new DkNeeds(instance.exports as unknown as Exports);
  }

  private text(ptr: number, len: number): string {
    return new TextDecoder().decode(new Uint8Array(this.x.memory.buffer.slice(ptr, ptr + len)));
  }

  /** The needs of the file `bytes` (`file_size` and the fields of `Needs`), or the reason it has none: the loader would refuse it. */
  read(bytes: Uint8Array): { needs: Needs } | { error: string } {
    const p = this.x.pk_alloc(bytes.length);
    try {
      new Uint8Array(this.x.memory.buffer, p, bytes.length).set(bytes);
      if (this.x.pk_needs(p, bytes.length) !== 0) return { error: this.text(this.x.pk_err_ptr(), this.x.pk_err_len()) };
      return { needs: JSON.parse(this.text(this.x.pk_plan_ptr(), this.x.pk_plan_len())) as Needs };
    } finally {
      this.x.pk_free(p, bytes.length);
    }
  }

  /** The fit rule (`pk_fit`: runtime/core/fit) on a request; throws with the reason when the request is bad. */
  fit(req: FitRequest): FitAnswer {
    const bytes = new TextEncoder().encode(JSON.stringify(req));
    const p = this.x.pk_alloc(bytes.length);
    try {
      new Uint8Array(this.x.memory.buffer, p, bytes.length).set(bytes);
      if (this.x.pk_fit(p, bytes.length) !== 0) throw new Error(this.text(this.x.pk_err_ptr(), this.x.pk_err_len()));
      return JSON.parse(this.text(this.x.pk_plan_ptr(), this.x.pk_plan_len())) as FitAnswer;
    } finally {
      this.x.pk_free(p, bytes.length);
    }
  }

  /**
   * The key rules of the file `bytes` (`pk_keys_check`: packages/patchkit/src/dkm.rs): `repeat` is a key it provides twice; with `other` (another module, or the old version of
   * the same one) `shared` is a key both provide and `missing` one that only `other` provides. Throws with the reason when a file is not a .dkm.
   */
  keys(bytes: Uint8Array, other?: Uint8Array): KeysCheck {
    const o = other ?? new Uint8Array(0);
    const p = this.x.pk_alloc(bytes.length);
    const q = this.x.pk_alloc(o.length);
    try {
      new Uint8Array(this.x.memory.buffer, p, bytes.length).set(bytes);
      new Uint8Array(this.x.memory.buffer, q, o.length).set(o);
      if (this.x.pk_keys_check(p, bytes.length, q, o.length) !== 0)
        throw new Error(this.text(this.x.pk_err_ptr(), this.x.pk_err_len()));
      return JSON.parse(this.text(this.x.pk_plan_ptr(), this.x.pk_plan_len())) as KeysCheck;
    } finally {
      this.x.pk_free(q, o.length);
      this.x.pk_free(p, bytes.length);
    }
  }

  /** Opens a `.dkmod` (`pk_dkmod_read`: the zip, every sha256 and the safety checks are Rust); throws with the reason when it is not a valid package. */
  dkmod(bytes: Uint8Array): DkmodInfo {
    const p = this.x.pk_alloc(bytes.length);
    try {
      new Uint8Array(this.x.memory.buffer, p, bytes.length).set(bytes);
      if (this.x.pk_dkmod_read(p, bytes.length) !== 0)
        throw new Error(this.text(this.x.pk_err_ptr(), this.x.pk_err_len()));
      return JSON.parse(this.text(this.x.pk_plan_ptr(), this.x.pk_plan_len())) as DkmodInfo;
    } finally {
      this.x.pk_free(p, bytes.length);
    }
  }

  /** The page bundle of a `.dkmod` (`pk_dkmod_page`, after the package's own checks); throws with the reason, also for a package without a page. */
  dkmodPage(bytes: Uint8Array): Uint8Array {
    const p = this.x.pk_alloc(bytes.length);
    try {
      new Uint8Array(this.x.memory.buffer, p, bytes.length).set(bytes);
      if (this.x.pk_dkmod_page(p, bytes.length) !== 0)
        throw new Error(this.text(this.x.pk_err_ptr(), this.x.pk_err_len()));
      return new Uint8Array(this.x.memory.buffer, this.x.pk_out_ptr(), this.x.pk_out_len()).slice();
    } finally {
      this.x.pk_free(p, bytes.length);
    }
  }

  /** The needs of the file, or null when it has none. */
  of(bytes: Uint8Array): Needs | null {
    const r = this.read(bytes);
    return 'needs' in r ? r.needs : null;
  }
}
