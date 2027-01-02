#!/usr/bin/env bash
# Fails closed: a forbidden match, an unreadable file (any grep exit but 0 or 1) or a failed find fails the check.
set -euo pipefail
export LC_ALL=C

# The bytes of every script index.html loads, so what a till downloads before its first screen; chunks loaded later do
# not count. Measured 2027-01-02: 4,382,958 B with TallyUI 6.65.0 (CI's plain web export). A PR that
# raises this says why; first try to load the new code after the first screen.
MAX_UPFRONT_JS_BYTES=4450000
dist_dir=$1
app_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/../apps/expo" && pwd)"
js_count=0
failed=0
# Bundle: the marker of apps/expo/lib/e2e-debug.ts's exposing branch, which a production export folds away.
# sk_…, EXPO_PUBLIC_*KEY and __medusapos… (the E2E hook names) are extra defences.
bundle_pattern='medusapos-e2e-debug-hook|sk_[A-Za-z0-9]{16,}|EXPO_PUBLIC_[A-Z0-9_]*KEY|__medusapos[A-Za-z]+'
# Source: only lib/e2e-debug.ts may write an E2E hook to window, so app source outside it and its tests must not
# contain __medusapos or a single-line write to a window property, plain or cast (`window.x =`, `(window as …).x =`,
# `window[k] =`, Object.assign(window, …)). False positives are acceptable, misses are not.
prop='(\.[A-Za-z_$][A-Za-z0-9_$]*|\[[^]]*\]) *[-+*/%&|^?]*=([^=]|$)'
source_pattern="__medusapos|window$prop|\\(window as .*\\)$prop|Object\\.(assign|define[A-Za-z]+)\\( *window"

# scan PATTERN FILE: prints matches (masking secrets) and sets failed; a grep error fails naming the file.
scan() {
  local rc=0 matches match
  matches=$(grep -aEo "$1" "$2") || rc=$?
  if (( rc == 1 )); then return 0; fi
  failed=1
  if (( rc != 0 )); then printf '%s: unreadable (grep exit %s), cannot prove it clean\n' "$2" "$rc" >&2; return 0; fi
  while IFS= read -r match; do
    case $match in sk_* | EXPO_PUBLIC_*) match="${match:0:12}..." ;; esac
    printf '%s: forbidden content: %s\n' "$2" "$match" >&2
  done <<< "$matches"
}
files=$(mktemp)
trap 'rm -f "$files"' EXIT
find "$dist_dir" -type f \( -name '*.js' -o -name '*.html' \) -print0 > "$files"
while IFS= read -r -d '' file; do
  [[ $file != *.js ]] || js_count=$((js_count + 1))
  scan "$bundle_pattern" "$file"
  if [[ $file == *.js ]]; then scan 'sourceMappingURL=' "$file"; fi
done < "$files"
find "$dist_dir" -type f -name '*.map' -print0 > "$files"
while IFS= read -r -d '' file; do
  failed=1
  printf '%s: source map in web export\n' "$file" >&2
done < "$files"
find "$app_dir/app" "$app_dir/components" "$app_dir/lib" -type f -name '*.[jt]s*' ! -name '*.test.*' \
  ! -path "$app_dir/lib/e2e-debug.ts" -print0 > "$files"
while IFS= read -r -d '' file; do
  scan "$source_pattern" "$file"
done < "$files"

# Two exports must not share a script name with different content: /_expo/static/ is cached for a year (ADR 0005).
node "$app_dir/scripts/web-file-names.mjs" --check "$dist_dir" || failed=1

# upfront_scripts HTML: prints the src of each script element once, without ?query or #hash. Tags and attributes are
# matched with their quoted values, so a ">" or "src=" inside a value is not misread, nor is data-src. No match is fine.
upfront_scripts() {
  local value="\"[^\"]*\"|'[^']*'"
  tr '\r\n\t' '   ' < "$1" |
    { grep -aoiE "<script[ /]([^>\"']|$value)*>" || (( $? == 1 )); } |
    { grep -aoiE "[^ \"'=/>]+ *= *($value|[^ \"'>]+)" || (( $? == 1 )); } |
    { grep -aiE '^src *=' || (( $? == 1 )); } |
    sed -E "s/^[^=]*= *//; s/^[\"']//; s/[\"']\$//; s/[?#].*//" | sort -u
}
upfront_bytes=0
measured=1
if [[ ! -f $dist_dir/index.html ]]; then
  measured=0
  printf 'web bundle check failed: no index.html in %s, cannot measure the up-front JavaScript\n' "$dist_dir" >&2
else
  upfront_scripts "$dist_dir/index.html" > "$files"
  if [[ ! -s $files ]]; then
    measured=0
    printf 'web bundle check failed: index.html loads no script, cannot measure the up-front JavaScript\n' >&2
  fi
  while IFS= read -r src; do
    if [[ $src == //* || $src == *://* || $src == *../* || ! -f $dist_dir/$src ]]; then
      measured=0
      printf 'web bundle check failed: index.html loads %s, which is not in the export\n' "$src" >&2
      continue
    fi
    bytes=$(wc -c < "$dist_dir/$src")
    upfront_bytes=$((upfront_bytes + bytes))
  done < "$files"
fi
if (( upfront_bytes > MAX_UPFRONT_JS_BYTES )); then
  failed=1
  printf 'web bundle check failed: index.html loads %s B of JavaScript up front, over the limit of %s B (MAX_UPFRONT_JS_BYTES)\n' \
    "$upfront_bytes" "$MAX_UPFRONT_JS_BYTES" >&2
elif (( measured )); then
  printf 'up-front JavaScript: %s B of %s B\n' "$upfront_bytes" "$MAX_UPFRONT_JS_BYTES"
else
  failed=1
fi

if (( js_count == 0 )); then
  printf 'web bundle check failed: no .js files found in %s\n' "$dist_dir" >&2
  exit 1
fi
if (( failed )); then
  exit 1
fi
printf 'web bundle ok: %s js files checked\n' "$js_count"
