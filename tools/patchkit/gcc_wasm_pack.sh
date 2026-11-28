#!/bin/bash
# Pack the output of gcc_wasm_build.sh (WORKDIR/out) into one tarball and its sha256: the tools (cc1, as, ld, nm, objcopy as wasm32-wasip1),
# gcc's freestanding headers and the ColdFire libgcc, with a toolchain.json that names the version of gcc-wasm.lock.json.
#   usage: gcc_wasm_pack.sh WORKDIR OUTDIR      -> OUTDIR/gcc-wasm-<version>.tar.gz and OUTDIR/gcc-wasm-<version>.tar.gz.sha256
# The tarball is reproducible for equal inputs (sorted names, fixed times and owners, gzip without a name); needs GNU tar (gtar on macOS).
set -euo pipefail
WORK=$(cd "$1" && pwd)
OUT=$(mkdir -p "$2" && cd "$2" && pwd)
HERE=$(cd "$(dirname "$0")" && pwd)
TAR=$(command -v gtar || command -v tar)
VERSION=$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "$HERE/gcc-wasm.lock.json")
NAME=gcc-wasm-$VERSION.tar.gz
STAGE=$(mktemp -d)
trap 'rm -rf "$STAGE"' EXIT
mkdir "$STAGE/gcc-wasm"
for f in cc1 as ld nm objcopy; do cp "$WORK/out/$f.wasm" "$STAGE/gcc-wasm/"; done
cp "$WORK/out/libgcc-cf54418.a" "$STAGE/gcc-wasm/"
cp -R "$WORK/out/include" "$STAGE/gcc-wasm/include"
printf '{"version":"%s"}\n' "$VERSION" > "$STAGE/gcc-wasm/toolchain.json"
(cd "$STAGE" && "$TAR" --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -cf - gcc-wasm | gzip -n -9 > "$OUT/$NAME")
(cd "$OUT" && shasum -a 256 "$NAME" > "$NAME.sha256")
cat "$OUT/$NAME.sha256"
