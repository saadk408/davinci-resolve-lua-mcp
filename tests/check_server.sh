#!/bin/sh
# Grep gates for src/: stdout is the MCP
# transport, so console.log never appears; the server never spawns a process and never opens a
# network listener. Full-line comments are stripped first. Also enforces the self-imposed line
# caps on the files that grow with every new tool (lua.ts, server.ts, tools.test.ts).
# Run: sh tests/check_server.sh [dir]
set -u
D="${1:-src}"
fail=0
bad() { printf 'check_server: FAIL: %s\n' "$*"; fail=1; }

[ -d "$D" ] || { bad "$D not found"; exit 1; }

strip() { grep -v -E '^[[:space:]]*(//|\*)' "$1"; }

# One level deep too: a file split out of lua.ts/server.ts by domain (e.g. src/lua/color.ts,
# CLAUDE.md's own suggested split) still has to pass every gate below.
for f in "$D"/*.ts "$D"/*/*.ts; do
  [ -f "$f" ] || continue
  if strip "$f" | grep -q -E '(^|[^[:alnum:]_.])console\.log\('; then bad "$f calls console.log"; fi
  if strip "$f" | grep -q -E 'process\.stdout'; then bad "$f touches process.stdout"; fi
  if strip "$f" | grep -q -E "from '(node:)?child_process'|require\(['\"](node:)?child_process"; then bad "$f imports child_process"; fi
  if strip "$f" | grep -q -E "from '(node:)?(http|https|net|dgram|http2|tls)'"; then bad "$f imports a network module"; fi
  if strip "$f" | grep -q -E '\.listen\('; then bad "$f opens a listener"; fi
done

# Every value embedded in Lua goes through luaString/luaInt/luaBool/luaStringList: no template
# hole may sit inside a Lua quoted string in lua.ts or a file split out of it (e.g. src/lua/*.ts).
for f in "$D/lua.ts" "$D"/lua/*.ts; do
  [ -f "$f" ] || continue
  if strip "$f" | grep -q -E '"[^"]*\$\{[^}]*\}[^"]*"' ; then bad "$f embeds a raw value inside a quoted Lua string"; fi
done

# A private instrumented build lives in another repository: its vendor name must never appear in
# any tracked file of this one (comments and docs included), except the two gates that spell it,
# this file and tests/check_bundle.mjs. `git ls-files` covers docs, tests, .claude and everything
# a grep of src/ would miss; outside a git checkout the gate falls back to the shipped sources.
vendor_hits="$( (cd "$D/.." && { git ls-files -z 2>/dev/null || printf '%s\0' src/*.ts package.json manifest.json; }) \
  | tr '\0' '\n' | grep -v -E '^tests/(check_server\.sh|check_bundle\.mjs)$' | tr '\n' '\0' \
  | (cd "$D/.." && xargs -0 grep -Iil sentry 2>/dev/null) )"
if [ -n "$vendor_hits" ]; then bad "the word sentry appears in: $(printf '%s' "$vendor_hits" | tr '\n' ' ')(the private build's code must not enter this repository)"; fi

# Self-imposed line caps (navigability, not a tooling limit): crossing one is a deliberate
# split-by-domain decision, not a number to bump, the same discipline tests/lua/check_bridge.sh
# applies to the bridge's 630-line cap. Paths are relative to $D's parent, so this works whether
# $D is "src" (the default) or an absolute checkout path.
R="$(dirname "$D")"
check_cap() {
  f="$1"; cap="$2"
  [ -f "$f" ] || return 0
  n=$(wc -l < "$f" | tr -d '[:space:]')
  if [ "$n" -gt "$cap" ]; then bad "$f is $n lines, over its $cap-line cap (split by domain, don't just raise the number)"; fi
}
check_cap "$D/lua.ts" 1400
check_cap "$D/server.ts" 1500
check_cap "$D/lua/color.ts" 400
check_cap "$D/serverColor.ts" 500
check_cap "$D/serverSupport.ts" 300
check_cap "$D/lua/titles.ts" 300
check_cap "$D/lua/logo.ts" 300
check_cap "$D/serverTitles.ts" 300
check_cap "$D/lua/bookends.ts" 300
check_cap "$D/serverBookends.ts" 300
check_cap "$D/lua/fusionTemplate.ts" 300
check_cap "$D/serverFusionTemplate.ts" 300
check_cap "$D/lua/endCard.ts" 300
check_cap "$D/serverEndCard.ts" 300
check_cap "$D/lua/reframe.ts" 300
check_cap "$D/otioBundle.ts" 300
check_cap "$R/tests/tools.test.ts" 1300
check_cap "$R/tests/toolsTitles.test.ts" 400
check_cap "$R/tests/toolsBookends.test.ts" 300
check_cap "$R/tests/toolsFusionTemplate.test.ts" 300
check_cap "$R/tests/toolsEndCard.test.ts" 300
check_cap "$R/tests/otioBundle.test.ts" 300
check_cap "$R/tests/toolsOtioFallback.test.ts" 300

if [ "$fail" -eq 0 ]; then echo "check_server: OK"; fi
exit "$fail"
