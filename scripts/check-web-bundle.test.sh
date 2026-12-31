#!/usr/bin/env bash
set -euo pipefail

temp_dir=$(mktemp -d)
trap 'rm -rf "$temp_dir"' EXIT
check="$(dirname "${BASH_SOURCE[0]}")/check-web-bundle.sh"
dist="$temp_dir/dist"
mkdir "$dist"
printf 'console.log("clean");\n' > "$dist/x.js"
printf '<script src="/x.js" defer></script>\n' > "$dist/index.html"

rc=0
bash "$check" "$dist" > "$temp_dir/out" 2> "$temp_dir/err" || rc=$?
if (( rc != 0 )); then
  printf 'T1: clean JS failed (exit %s)\n' "$rc" >&2
  exit 1
fi

: > "$dist/x.js.map"
rc=0
bash "$check" "$dist" > "$temp_dir/out" 2> "$temp_dir/err" || rc=$?
if (( rc != 1 )) || ! grep -Fq 'x.js.map' "$temp_dir/err"; then
  printf 'T2: source map not reported (exit %s)\n' "$rc" >&2
  exit 1
fi

rm "$dist/x.js.map"
printf 'console.log("clean");\n//# sourceMappingURL=x.js.map\n' > "$dist/x.js"
rc=0
bash "$check" "$dist" > "$temp_dir/out" 2> "$temp_dir/err" || rc=$?
if (( rc != 1 )) || ! grep -Fq 'sourceMappingURL' "$temp_dir/err"; then
  printf 'T3: sourceMappingURL did not fail (exit %s)\n' "$rc" >&2
  exit 1
fi

mkdir "$temp_dir/empty"
rc=0
bash "$check" "$temp_dir/empty" > "$temp_dir/out" 2> "$temp_dir/err" || rc=$?
if (( rc != 1 )) || ! grep -Fq 'no .js files found' "$temp_dir/err"; then
  printf 'T4: empty dist did not fail (exit %s)\n' "$rc" >&2
  exit 1
fi

# expect NAME EXIT STREAM TEXT: runs the check on $dist; it must exit EXIT with TEXT on STREAM (out or err).
expect() {
  rc=0
  bash "$check" "$dist" > "$temp_dir/out" 2> "$temp_dir/err" || rc=$?
  if (( rc != $2 )) || ! grep -Fq -- "$4" "$temp_dir/$3"; then
    printf '%s (exit %s, expected %s with "%s")\n' "$1" "$rc" "$2" "$4" >&2
    cat "$temp_dir/err" >&2
    exit 1
  fi
}
limit=$(sed -n 's/^MAX_UPFRONT_JS_BYTES=\([0-9]*\).*/\1/p' "$check")
half=$((limit / 2))
printf 'console.log("clean");\n' > "$dist/x.js"

# Two on one line, one broken over lines, both quotes, a query, a hash, a src listed twice, and a data-src to ignore.
cat > "$dist/index.html" <<'HTML'
<script>var inline = 1;</script><script src="/a.js?v=1" defer></script><script data-src="/no.js" src="/a.js#x"></script>
<script defer data-note="a > b"
  src='/b.js'></script>
HTML
head -c "$half" /dev/zero > "$dist/a.js"
head -c "$((limit - half + 1))" /dev/zero > "$dist/b.js"
expect 'T5: two scripts together over the limit did not fail' 1 err \
  "loads $((limit + 1)) B of JavaScript up front, over the limit of $limit B"

head -c "$((limit - half))" /dev/zero > "$dist/b.js"
expect 'T6: a sum equal to the limit did not pass' 0 out "up-front JavaScript: $limit B of $limit B"

head -c "$((limit + 1))" /dev/zero > "$dist/lazy.js"
expect 'T7: a script index.html does not load was counted' 0 out "up-front JavaScript: $limit B of $limit B"

rm "$dist/index.html"
expect 'T8: no index.html did not fail' 1 err "no index.html in $dist"

printf '<script>var inline = 1;</script>\n' > "$dist/index.html"
expect 'T9: index.html with no script src did not fail' 1 err 'index.html loads no script'

mkdir "$dist/cdn"
cp "$dist/x.js" "$dist/cdn/x.js"
for src in /gone.js //cdn/x.js https://cdn/x.js; do
  printf '<script src="/x.js"></script><script src="%s"></script>\n' "$src" > "$dist/index.html"
  expect "T10: $src did not fail" 1 err "index.html loads $src, which is not in the export"
done

scripts="$dist/_expo/static/js/web"
mkdir -p "$scripts"
printf '<script src="/x.js"></script>\n' > "$dist/index.html"
printf 'x\n' > "$scripts/entry-401b30e3b8b5d629635a5c613cdb7919.js"
expect 'T11: a script named after its content did not pass' 0 out 'web file names ok'

mv "$scripts/entry-401b30e3b8b5d629635a5c613cdb7919.js" "$scripts/entry-401b30e3b8b5d629635a5c613cdb7918.js"
expect 'T12: a script not named after its content did not fail' 1 err 'entry-401b30e3b8b5d629635a5c613cdb7918.js'

printf 'ok\n'
