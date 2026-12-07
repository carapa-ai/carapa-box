#!/bin/sh
# ── CarapaBot agent — Build & CVE Scan ───────────────────────────────────
# Run manually to rebuild the image and scan for vulnerabilities.
#
# Usage:
#   ./build.sh            — build the versioned public runtime using Docker cache
#                           (OS packages are upgraded again on a new UTC day)
#   ./build.sh --alpine   — build the separate DHI Alpine runtime
#   ./build.sh --no-cache — rebuild the image without Docker cache
set -e

STACK_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$STACK_DIR"

VERSION="$(cat "$STACK_DIR/VERSION")"
SCAN=1
NO_CACHE=0
ALPINE=0

for arg in "$@"; do
    case "$arg" in
        --alpine)
            ALPINE=1
            ;;
        --update)
            echo 'Harness updates are separate: python3 harness.py update [harness...]' >&2
            exit 1
            ;;
        --no-cache)
            NO_CACHE=1
            ;;
        --no-scan)
            SCAN=0
            ;;
        -h|--help)
            echo 'Usage: build.sh [--alpine] [--no-cache] [--no-scan]'
            exit 0
            ;;
        *)
            echo "Unknown option: $arg" >&2
            exit 1
            ;;
    esac
done

DOCKERFILE=Dockerfile
if [ "$ALPINE" -eq 1 ]; then
    DOCKERFILE=Dockerfile.alpine
    # A Debian selection in .env must not silently become a musl runtime.
    CARAPA_BOT_IMAGE="${CARAPA_BOT_IMAGE:-carapa-bot:$VERSION-alpine}"
    export CARAPA_BOT_IMAGE
fi
IMAGE="$(python3 "$STACK_DIR/harness.py" image)"

echo "══════════════════════════════════════════════════════════"
echo "  CarapaBot Agent — Build & CVE Scan"
echo "══════════════════════════════════════════════════════════"

# Use the newest Bun release. Offline, ask for the version already installed.
BUN_VERSION="$(curl -fsSL --max-time 20 -o /dev/null -w '%{url_effective}' \
    https://github.com/oven-sh/bun/releases/latest | sed -n 's#.*/tag/bun-v##p')" || BUN_VERSION=""
if [ -z "$BUN_VERSION" ]; then
    echo "Warning: could not read the latest Bun release; keeping the installed version." >&2
    BUN_VERSION="$(docker run --rm --network none --entrypoint /opt/bun/bin/bun \
        "$IMAGE" --version 2>/dev/null)" || BUN_VERSION=""
fi

# Build a stable runtime only. This never installs or updates a harness.
OS_REFRESH_DATE="$(date -u +%Y-%m-%d)"
set -- --build-arg "CARAPA_BOT_VERSION=$VERSION" --build-arg "OS_REFRESH_DATE=$OS_REFRESH_DATE" --build-arg "BUN_VERSION=$BUN_VERSION"
if [ "$ALPINE" -eq 1 ]; then set -- "$@" -f "$DOCKERFILE"; fi
if [ "$NO_CACHE" -eq 1 ]; then set -- "$@" --no-cache; fi
docker build "$@" -t "$IMAGE" .

# ── CVE scan ──────────────────────────────────────────────────────────────
# Report-only, like the controller and egress builds: HIGH/CRITICAL findings are
# printed and never fail the build. A scanner is still required (unless --no-scan)
# so every build has a report, and a scan that could not run is called out.
if [ "$SCAN" -eq 1 ]; then
    echo ""
    echo "Scanning $IMAGE for vulnerabilities..."
    if command -v trivy >/dev/null 2>&1; then
        trivy image --scanners vuln --severity HIGH,CRITICAL "$IMAGE" \
            || echo "WARNING: trivy could not scan $IMAGE; no report for this image" >&2
    elif docker scout version >/dev/null 2>&1; then
        docker scout cves "local://$IMAGE" --only-severity critical,high \
            || echo "WARNING: docker scout could not scan $IMAGE; no report for this image" >&2
    else
        echo "No CVE scanner found. Install trivy or docker scout, or explicitly use --no-scan for a development build." >&2
        exit 1
    fi
fi

echo ""
echo "Done."
