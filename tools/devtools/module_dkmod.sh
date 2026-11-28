#!/bin/sh
# `.dkmod` source packages: tools/devtools/module_dkmod.sh export ID [-o FILE] | import FILE [--dir DIR] [--replace]  (mise run module:export, module:import)
# Runs the prebuilt patchkit binary (dist/patchkit/patchkit, built by patchkit:cli; DIGI_PATCHKIT names another). An export of a module with
# workbench/index.tsx builds its page bundle first (its page-bundle target), which the package then holds.
set -eu
cd "$(dirname "$0")/../.."
cmd=${1:-}
case $cmd in
  export | import | read) shift ;;
  *) echo "usage: module_dkmod.sh export ID [-o FILE] | import FILE [--dir DIR] [--replace] | read FILE" >&2; exit 2 ;;
esac
[ "${1:-}" = "--" ] && shift
pnpm nx:pilot run patchkit:cli --output-style=stream
if [ "$cmd" = export ]; then
  id=
  page=
  prev=
  for a in "$@"; do
    case $a in --page) page=1 ;; -*) ;; *) [ -z "$id" ] && [ "$prev" != -o ] && [ "$prev" != --page ] && id=$a ;; esac
    prev=$a
  done
  if [ -z "$page" ] && [ -n "$id" ]; then
    # the module with this id has a page when its directory holds workbench/index.tsx
    for f in $(find modules runtime services tests/fixtures/modules -path '*/workbench/index.tsx' 2>/dev/null); do
      if grep -q "^id = \"$id\"" "${f%/workbench/index.tsx}/module.toml"; then
        pnpm nx:pilot run "$id:page-bundle" --output-style=stream
        break
      fi
    done
  fi
fi
exec "${DIGI_PATCHKIT:-dist/patchkit/patchkit}" --root "${DIGI_PK_ROOT:-.}" dkmod "$cmd" "$@"
