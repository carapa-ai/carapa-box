#!/usr/bin/env bash
# The playwright-cli shim must never run itself as its backend: a two-user UI sandbox started
# with CARAPA_PLAYWRIGHT_REAL=/usr/local/ai-cli-bin/playwright-cli made each shim start the next
# until the sandbox ran out of processes and its main process died (2026-12-04).
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
shim="$root/bin/playwright-cli"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
unset CARAPA_PLAYWRIGHT_SHIM_DEPTH

cat >"$tmp/fake-real.js" <<'EOF'
console.log(`fake-real depth=${process.env.CARAPA_PLAYWRIGHT_SHIM_DEPTH} args=${process.argv.slice(2).join(' ')}`);
EOF
# A backend that starts the shim again: a loop through another wrapper.
cat >"$tmp/loop-real.js" <<'EOF'
const r = require('child_process').spawnSync(process.execPath, [process.env.SHIM, ...process.argv.slice(2)], { stdio: 'inherit' });
process.exit(r.status ?? 1);
EOF
ln -s "$shim" "$tmp/shim-link"
cd "$tmp"

# A real backend runs as before, one level deep.
CARAPA_PLAYWRIGHT_REAL="$tmp/fake-real.js" timeout 20 node "$shim" tab-list >"$tmp/normal.log" 2>&1
grep -Fq 'fake-real depth=1 args=tab-list' "$tmp/normal.log"

# The shim itself, directly or through a link, is ignored rather than started.
for self in "$shim" "$tmp/shim-link"; do
  status=0
  CARAPA_PLAYWRIGHT_REAL="$self" timeout 20 node "$shim" tab-list >"$tmp/self.log" 2>&1 || status=$?
  grep -Fq "ignoring CARAPA_PLAYWRIGHT_REAL=$self: it is this shim" "$tmp/self.log"
  test "$status" -ne 124 # not a timeout
  if grep -Fq 'refusing to start' "$tmp/self.log"; then
    echo "a self-pointing CARAPA_PLAYWRIGHT_REAL must be ignored before any nesting" >&2
    exit 1
  fi
done

# A loop through another wrapper stops after three shims.
status=0
SHIM="$shim" CARAPA_PLAYWRIGHT_REAL="$tmp/loop-real.js" timeout 20 node "$shim" tab-list >"$tmp/loop.log" 2>&1 || status=$?
test "$status" -eq 126
grep -Fq 'refusing to start: 3 playwright-cli shims are already running inside each other' "$tmp/loop.log"

echo "playwright-cli loop guard: ok"
