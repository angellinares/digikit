#!/bin/bash
# Stage the output of gcc_wasm_build.sh (WORKDIR/out) as the toolchain folder: the tools (cc1, as, ld, nm, objcopy as wasm32-wasip1), gcc's
# freestanding headers and the ColdFire libgcc, with a toolchain.json { version, sha256 } that the compiler keys its caches on
# (`version` is the lock file's, `sha256` covers the tool files).
#   usage: gcc_wasm_pack.sh WORKDIR OUTDIR      -> OUTDIR/{cc1,as,ld,nm,objcopy}.wasm, include/, libgcc-cf54418.a, toolchain.json
# The Nx target `patchkit:gcc-wasm` runs gcc_wasm_build.sh and then this, into dist/gcc-wasm.
set -euo pipefail
WORK=$(cd "$1" && pwd)
HERE=$(cd "$(dirname "$0")" && pwd)
rm -rf "$2"
OUT=$(mkdir -p "$2" && cd "$2" && pwd)
VERSION=$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "$HERE/gcc-wasm.lock.json")
for f in cc1 as ld nm objcopy; do cp "$WORK/out/$f.wasm" "$OUT/"; done
cp "$WORK/out/libgcc-cf54418.a" "$OUT/"
cp -R "$WORK/out/include" "$OUT/include"
SHA=$(cd "$OUT" && cat cc1.wasm as.wasm ld.wasm nm.wasm objcopy.wasm | shasum -a 256 | cut -d' ' -f1)
printf '{\n  "version": "%s",\n  "sha256": "%s"\n}\n' "$VERSION" "$SHA" > "$OUT/toolchain.json"
echo "gcc-wasm: $VERSION ${SHA:0:12} -> $OUT"
