#!/usr/bin/env bash
# Remove finished lanes. Run through `tools/devtools/lane.sh --prune`.
#
#   tools/devtools/lane.sh --prune [--days N] [--trim-idle DAYS] [--dry-run] [--only NAME]...
#
# A lane is removed only when it is under the lanes directory, clean, merged
# into origin/main, idle for N days (default 7) and unused. Every other lane is
# listed with the reason it was kept. Lanes that are kept and not in use also
# get their build output trimmed (docs/DEVELOPMENT.md "Disk hygiene"):
#   - cargo-sweep removes artifacts of dist/native-target unused for 7 days;
#   - --trim-idle DAYS deletes dist/native-target whole when its newest build
#     output is older than DAYS;
#   - a stray top-level target/ and .nx/target/ are deleted (real builds go to dist/native-target).
# --dry-run prints each step with its size and deletes nothing. Portable to
# bash 3.2 (macOS).
set -euo pipefail

days=7
trim_idle=""
sweep_days=7
dry=0
only=()
while [[ $# -gt 0 ]]; do
  case $1 in
    --days) days=${2:?--days needs a number}; shift 2 ;;
    --trim-idle) trim_idle=${2:?--trim-idle needs a number of days}; shift 2 ;;
    --dry-run) dry=1; shift ;;
    --only) only+=("${2:?--only needs a lane name}"); shift 2 ;;
    *) echo "usage: tools/devtools/lane.sh --prune [--days N] [--trim-idle DAYS] [--dry-run] [--only NAME]..." >&2; exit 2 ;;
  esac
done
case $days in '' | *[!0-9]*) echo "error: --days must be a whole number" >&2; exit 2 ;; esac
case $trim_idle in *[!0-9]*) echo "error: --trim-idle must be a whole number" >&2; exit 2 ;; esac

# Read the whole listing (see tools/devtools/worktree-setup.sh about SIGPIPE).
listing=$(git worktree list --porcelain)
main=$(printf '%s\n' "$listing" | awk '/^worktree / && !n {print substr($0, 10); n=1}')
lanes_dir="$(dirname "$main")/lanes"
if [[ -d $lanes_dir ]]; then lanes_dir=$(cd "$lanes_dir" && pwd -P); fi
git -C "$main" fetch -q origin main
now=$(date +%s)

if [[ $(uname -s) == Darwin ]]; then
  mtime() { stat -f %m "$1" 2>/dev/null; }
else
  mtime() { stat -c %Y "$1" 2>/dev/null; }
fi

# Resolve a listed worktree path the same way as lanes_dir.
resolve() {
  local d b
  d=$(dirname "$1"); b=$(basename "$1")
  if [[ -d $d ]]; then echo "$(cd "$d" && pwd -P)/$b"; else echo "$1"; fi
}

# Newest of the worktree's gitdir index, HEAD and logs/HEAD, and the lane
# directory's own mtime.
newest_mtime() {
  local lane=$1 gitdir best=0 t f
  gitdir=$(git -C "$lane" rev-parse --absolute-git-dir)
  for f in "$gitdir/index" "$gitdir/HEAD" "$gitdir/logs/HEAD" "$lane"; do
    if [[ -e $f ]]; then
      t=$(mtime "$f") || return 1
      if ((t > best)); then best=$t; fi
    fi
  done
  echo "$best"
}

# Print "PID KIND" for processes whose command line or cwd is inside the lane;
# KIND is "daemon" for an Nx daemon of any kind, else "proc".
lane_processes() {
  local lane=$1 psout
  psout=$(ps -Ao pid,command)
  {
    printf '%s\n' "$psout" | awk -v lane="$lane" -v self="$$" '
      NR > 1 && $1 != self {
        i = index($0, lane)
        while (i > 0) {
          c = substr($0, i + length(lane), 1)
          if (c == "" || c == "/" || c == " ") { print $1; break }
          j = index(substr($0, i + 1), lane)
          i = j ? i + j : 0
        }
      }'
    if command -v lsof >/dev/null 2>&1; then
      lsof -a -d cwd -Fpn 2>/dev/null | awk -v lane="$lane" -v self="$$" '
        /^p/ { pid = substr($0, 2) }
        /^n/ { p = substr($0, 2)
               if (pid != self && (p == lane || index(p, lane "/") == 1)) print pid }'
    else
      local d p
      for d in /proc/[0-9]*; do
        p=$(readlink "$d/cwd" 2>/dev/null || true)
        if [[ $p == "$lane" || $p == "$lane"/* ]]; then echo "${d#/proc/}"; fi
      done
    fi
  } | sort -u | while read -r pid; do
    if printf '%s\n' "$psout" | awk -v pid="$pid" '$1 == pid' | grep -Eq 'nx.*(start-daemon|daemon)|daemon.*nx'; then
      echo "$pid daemon"
    else
      echo "$pid proc"
    fi
  done
}

# Why a lane is kept ("" when it may go).
keep_reason() {
  local lane=$1 head newest users idle_days st
  if ! st=$(git --no-optional-locks -C "$lane" status --porcelain </dev/null 2>/dev/null); then echo "git status failed"; return; fi
  if [[ -n $st ]]; then echo "uncommitted or untracked files"; return; fi
  head=$(git -C "$lane" rev-parse HEAD)
  if ! git -C "$main" merge-base --is-ancestor "$head" origin/main; then echo "not merged into origin/main"; return; fi
  if ! newest=$(newest_mtime "$lane"); then echo "cannot read idle time"; return; fi
  idle_days=$(((now - newest) / 86400))
  if ((now - newest < days * 86400)); then echo "idle ${idle_days}d, under ${days}d"; return; fi
  users=$(lane_processes "$lane")
  if [[ -x $lane/node_modules/.bin/nx ]]; then
    if [[ $dry == 0 && $users == *daemon* ]]; then
      (cd "$lane" && ./node_modules/.bin/nx daemon --stop >/dev/null 2>&1 </dev/null) || true
      sleep 1
      users=$(lane_processes "$lane")
    fi
    # A daemon the real run can stop does not count as use.
    users=$(printf '%s\n' "$users" | grep -v ' daemon$' || true)
  fi
  if [[ -n $users ]]; then
    local dpid
    dpid=$(printf '%s\n' "$users" | awk '$2 == "daemon" {print $1; exit}')
    if [[ -n $dpid && -z $(printf '%s\n' "$users" | awk '$2 != "daemon"') ]]; then
      echo "in use by pid $dpid (nx daemon, no nx binary to stop it)"
      return
    fi
    echo "in use by pid $(printf '%s\n' "$users" | awk '{printf "%s%s", s, $1; s=","}')"
    return
  fi
}

# Processes using the lane's build output, as a comma list. An Nx daemon (stopped on demand) and an idle
# interactive shell that only has the lane as its working directory do not count.
lane_busy() {
  local pid kind comm out=""
  while read -r pid kind; do
    [[ -n $pid && $kind != daemon ]] || continue
    comm=$(ps -o comm= -p "$pid" 2>/dev/null | sed 's|.*/||; s|^-||' || true)
    case $comm in zsh | bash | sh | fish) continue ;; esac
    out="$out${out:+,}$pid"
  done < <(lane_processes "$1")
  printf '%s' "$out"
}

# Size of a path in KiB (0 when absent).
size_kb() {
  if [[ -e $1 ]]; then du -sk "$1" 2>/dev/null | awk '{print $1}'; else echo 0; fi
}

gb() { awk -v k="$1" 'BEGIN { printf "%.1f GB", k / 1048576 }'; }

# Newest mtime of the build outputs under a native-target dir (profile dirs and
# their fingerprint dirs; walking every file of 100 GB would be slow).
newest_build_mtime() {
  local root=$1 best t d
  best=$(mtime "$root") || best=0
  while IFS= read -r d; do
    t=$(mtime "$d") || continue
    if ((t > best)); then best=$t; fi
  done < <(find "$root" -maxdepth 6 -type d \( -name .fingerprint -o -name debug -o -name release \) 2>/dev/null)
  echo "$best"
}

# cargo-sweep command: the installed one, else through mise (pinned in mise.toml).
sweep_cmd() {
  if command -v cargo-sweep >/dev/null 2>&1; then echo "cargo-sweep sweep"
  elif command -v mise >/dev/null 2>&1; then echo "mise exec cargo:cargo-sweep -- cargo-sweep sweep"
  fi
}

# KiB cargo-sweep reports in its "Would clean"/"Cleaned" lines.
sweep_kb() {
  awk '/(Would clean|Cleaned):? / {
         for (i = 1; i <= NF; i++) if ($i ~ /^[0-9.]+$/ && $(i + 1) ~ /^(B|KiB|MiB|GiB|TiB)$/) {
           m = ($(i + 1) == "B") ? 1 / 1024 : ($(i + 1) == "KiB") ? 1 : ($(i + 1) == "MiB") ? 1024 : ($(i + 1) == "GiB") ? 1048576 : 1073741824
           t += $i * m; break
         }
       } END { printf "%d", t }'
}

stray_kb=0
sweep_total_kb=0
trim_kb=0

# Build-output hygiene of a lane that is kept. Skipped while the lane is in use.
lane_hygiene() {
  local lane=$1 name=$2 busy kb nt newest idle d out sw flag
  busy=$(lane_busy "$lane")
  if [[ -n $busy ]]; then echo "  $name: build output untouched, in use by pid $busy"; return; fi
  # A top-level target/ is a stray cargo build (plain `cargo` without a target dir).
  if [[ -d $lane/target && -z $(git -C "$lane" ls-files -- target) ]]; then
    kb=$(size_kb "$lane/target")
    stray_kb=$((stray_kb + kb))
    if [[ $dry == 1 ]]; then echo "  $name: would delete stray target/ ($(gb "$kb"))"
    else rm -rf "$lane/target"; echo "  $name: deleted stray target/ ($(gb "$kb"))"; fi
  fi
  # .nx/target held an old check-desktop-clean build; nothing writes there now.
  if [[ -d $lane/.nx/target ]]; then
    kb=$(size_kb "$lane/.nx/target")
    stray_kb=$((stray_kb + kb))
    if [[ $dry == 1 ]]; then echo "  $name: would delete stray .nx/target/ ($(gb "$kb"))"
    else rm -rf "$lane/.nx/target"; echo "  $name: deleted stray .nx/target/ ($(gb "$kb"))"; fi
  fi
  nt=$lane/dist/native-target
  [[ -d $nt ]] || return 0
  if [[ -n $trim_idle ]]; then
    newest=$(newest_build_mtime "$nt")
    idle=$(((now - newest) / 86400))
    if ((idle >= trim_idle)); then
      kb=$(size_kb "$nt")
      trim_kb=$((trim_kb + kb))
      if [[ $dry == 1 ]]; then echo "  $name: would delete dist/native-target, idle ${idle}d ($(gb "$kb"))"
      else rm -rf "$nt"; echo "  $name: deleted dist/native-target, idle ${idle}d ($(gb "$kb"))"; fi
      return 0
    fi
  fi
  sw=$(sweep_cmd)
  if [[ -z $sw ]]; then echo "  $name: cargo-sweep missing (mise install), no sweep"; return 0; fi
  flag=""
  if [[ $dry == 1 ]]; then flag="--dry-run"; fi
  kb=0
  # Each cargo target dir (one per generated core and variant) holds .rustc_info.json.
  while IFS= read -r d; do
    d=$(dirname "$d")
    out=$(cd "$lane" && CARGO_TARGET_DIR=$d $sw --time "$sweep_days" $flag . </dev/null 2>&1) || true
    kb=$((kb + $(printf '%s\n' "$out" | sweep_kb)))
  done < <(find "$nt" -maxdepth 4 -name .rustc_info.json 2>/dev/null)
  sweep_total_kb=$((sweep_total_kb + kb))
  if [[ $dry == 1 ]]; then echo "  $name: would sweep $(gb "$kb") unused for ${sweep_days}d from dist/native-target"
  else echo "  $name: swept $(gb "$kb") unused for ${sweep_days}d from dist/native-target"; fi
}

removed=0
kept=0
seen=" "
while IFS= read -r lane <&3; do
  [[ -n $lane ]] || continue
  lane=$(resolve "$lane")
  # Only direct children of the lanes directory.
  [[ $lane == "$lanes_dir"/* ]] || continue
  name=${lane#"$lanes_dir"/}
  [[ $name != */* ]] || continue
  if [[ ${#only[@]} -gt 0 ]]; then
    hit=0
    for o in "${only[@]}"; do if [[ $o == "$name" ]]; then hit=1; fi; done
    if [[ $hit == 0 ]]; then continue; fi
  fi
  seen="$seen$name "
  if [[ ! -d $lane ]]; then
    echo "kept $name: directory is missing (run git worktree prune)"; kept=$((kept + 1)); continue
  fi
  branch=$(git -C "$lane" symbolic-ref -q --short HEAD || true)
  reason=$(keep_reason "$lane")
  if [[ -n $reason ]]; then
    echo "kept $name: $reason"; kept=$((kept + 1))
    lane_hygiene "$lane" "$name"
    continue
  fi
  idle_days=$(((now - $(newest_mtime "$lane")) / 86400))
  if [[ $dry == 1 ]]; then
    echo "would remove $name (branch ${branch:-none}, idle ${idle_days}d)"
    removed=$((removed + 1)); continue
  fi
  if ! git -C "$main" worktree remove "$lane" </dev/null; then
    echo "kept $name: git worktree remove failed"; kept=$((kept + 1)); continue
  fi
  note=""
  if [[ -n $branch ]]; then
    if ! git -C "$main" branch -d "$branch" >/dev/null 2>&1 </dev/null; then note="; branch $branch kept: git refuses a safe delete"; fi
  fi
  git -C "$main" worktree prune </dev/null || true
  echo "removed $name (branch ${branch:-none}, idle ${idle_days}d)$note"
  removed=$((removed + 1))
done 3< <(printf '%s\n' "$listing" | awk '/^worktree / { print substr($0, 10) }')

for o in ${only[@]+"${only[@]}"}; do
  case $seen in *" $o "*) ;; *) echo "kept $o: no such lane"; kept=$((kept + 1)) ;; esac
done
if [[ $dry == 1 ]]; then verb="would remove"; else verb="removed"; fi
echo "$verb $removed, kept $kept"
if [[ $dry == 1 ]]; then verb="would free"; else verb="freed"; fi
echo "$verb: stray target/ $(gb "$stray_kb"), sweep $(gb "$sweep_total_kb"), trim-idle $(gb "$trim_kb")"
