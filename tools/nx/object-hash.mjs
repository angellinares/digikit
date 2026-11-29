// The hash of a committed core object that follows its bytes: the content without `source_sha256` and `toolchain.cflags`, the
// fields that follow the source text and the flag list (a comment edit changes the first and no other field; a flag that changes
// code changes the sections). Used by device-bytes.mjs.
import { readFileSync } from 'node:fs';
import { sha256Of } from './digest.mjs';

/** The object with its provenance fields removed (the one list of them for the Nx key and selection path; tools/devtools/sdk_hashes.mjs keeps its own strip of source_sha256 only), as a JSON string. */
export const withoutProvenance = (text) => {
  const object = JSON.parse(text);
  delete object.source_sha256;
  delete object.toolchain?.cflags;
  return JSON.stringify(object);
};

export const objectHash = (path) => sha256Of(withoutProvenance(readFileSync(path, 'utf8')));
