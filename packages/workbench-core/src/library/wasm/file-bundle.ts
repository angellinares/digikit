// A set of files as one buffer: a u32 (little endian) length of the index, the index as JSON `{ path: [offset, length] }` (offsets from the end of
// the index) and the bytes. patchkit.wasm writes it for the files of a `.dkmod` (`pk_dkmod_files`); the inputs of the module build use the same form.

/** The files of a bundle, by path. */
export function readFileBundle(buf: Uint8Array): Map<string, Uint8Array> {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const n = view.getUint32(0, true);
  const index = JSON.parse(new TextDecoder().decode(buf.subarray(4, 4 + n))) as Record<string, [number, number]>;
  const files = new Map<string, Uint8Array>();
  for (const [path, [offset, length]] of Object.entries(index))
    files.set(path, buf.slice(4 + n + offset, 4 + n + offset + length));
  return files;
}

/** A bundle of `files` (the inverse of `readFileBundle`; the tools that make the inputs and the tests use it). */
export function writeFileBundle(files: Iterable<[string, Uint8Array]>): Uint8Array {
  const index: Record<string, [number, number]> = {};
  const parts: Uint8Array[] = [];
  let offset = 0;
  for (const [path, bytes] of files) {
    index[path] = [offset, bytes.length];
    parts.push(bytes);
    offset += bytes.length;
  }
  const head = new TextEncoder().encode(JSON.stringify(index));
  const out = new Uint8Array(4 + head.length + offset);
  new DataView(out.buffer).setUint32(0, head.length, true);
  out.set(head, 4);
  let at = 4 + head.length;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
