#!/usr/bin/env bash
# Tag and optionally push locally built CarapaBox images to a container registry.
# Builds nothing, never logs in, never writes inside the repository, and never
# modifies local source images.
#
# Usage: scripts/publish-images.sh --namespace <ns> [--push] [--latest] [--force]
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: scripts/publish-images.sh --namespace <ns> [--push] [--latest] [--force]

Tag and optionally push the six locally built CarapaBox images.
Without --push, runs in dry-run mode (prints local images, target references,
and image architectures without tagging or pushing).

Options:
  --namespace <ns>  Required registry namespace (matches [a-z0-9][a-z0-9_-]*)
  --push            Tag and push images (default is dry run)
  --latest          Also tag and push :latest for the 5 non-carapa-bot images
                    (carapa-bot never gets :latest)
  --force           Skip the docker manifest inspect check for existing tags
  -h, --help        Show this help message
EOF
}

NAMESPACE=""
PUSH=0
LATEST=0
FORCE=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --namespace)
      if [[ $# -lt 2 ]]; then
        echo "Error: --namespace requires a value" >&2
        usage >&2
        exit 2
      fi
      NAMESPACE="$2"
      shift 2
      ;;
    --namespace=*)
      NAMESPACE="${1#--namespace=}"
      shift
      ;;
    --push)
      PUSH=1
      shift
      ;;
    --latest)
      LATEST=1
      shift
      ;;
    --force)
      FORCE=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Error: unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ -z "$NAMESPACE" ]]; then
  echo "Error: --namespace is required" >&2
  usage >&2
  exit 2
fi

# Explicit ASCII lowercase/digits so locale collation cannot accept uppercase letters.
if [[ ! "$NAMESPACE" =~ ^[abcdefghijklmnopqrstuvwxyz0123456789][abcdefghijklmnopqrstuvwxyz0123456789_-]*$ ]]; then
  echo "Error: invalid namespace '$NAMESPACE' (must match [a-z0-9][a-z0-9_-]*)" >&2
  usage >&2
  exit 2
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

read_box_version() {
  local pkg="$REPO_ROOT/package.json"
  if [[ ! -f "$pkg" ]]; then
    echo "Error: $pkg not found" >&2
    return 1
  fi
  if command -v python3 >/dev/null 2>&1; then
    python3 -c 'import json, sys; print(json.load(open(sys.argv[1]))["version"])' "$pkg"
  elif command -v node >/dev/null 2>&1; then
    node -e 'const fs=require("fs"); console.log(JSON.parse(fs.readFileSync(process.argv[1], "utf8")).version);' "$pkg"
  elif command -v bun >/dev/null 2>&1; then
    bun -e 'const fs=require("fs"); console.log(JSON.parse(fs.readFileSync(process.argv[1], "utf8")).version);' "$pkg"
  elif command -v jq >/dev/null 2>&1; then
    jq -r '.version' "$pkg"
  else
    sed -nE 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"([^"]+)".*/\1/p' "$pkg" | head -n 1
  fi
}

BOX_VERSION="$(read_box_version)"
BOT_VERSION_FILE="$REPO_ROOT/stacks/carapa-bot/VERSION"
if [[ ! -f "$BOT_VERSION_FILE" ]]; then
  echo "Error: $BOT_VERSION_FILE not found" >&2
  exit 1
fi
BOT_VERSION="$(tr -d '[:space:]' < "$BOT_VERSION_FILE")"

if [[ -z "$BOX_VERSION" || ! "$BOX_VERSION" =~ ^[A-Za-z0-9_][A-Za-z0-9._-]*$ ]]; then
  echo "Error: invalid version '$BOX_VERSION' in package.json" >&2
  exit 1
fi
if [[ -z "$BOT_VERSION" || ! "$BOT_VERSION" =~ ^[A-Za-z0-9_][A-Za-z0-9._-]*$ ]]; then
  echo "Error: invalid version '$BOT_VERSION' in stacks/carapa-bot/VERSION" >&2
  exit 1
fi

LOCAL_IMAGES=(
  "carapa-box:latest"
  "carapa-box-opa:latest"
  "carapa/egress-proxy-squid:latest"
  "carapa/egress-proxy-api-relay:latest"
  "carapa/egress-proxy-llama-proxy:latest"
  "carapa-bot:${BOT_VERSION}"
)

TARGET_REFS=(
  "${NAMESPACE}/carapa-box:${BOX_VERSION}"
  "${NAMESPACE}/carapa-box-opa:${BOX_VERSION}"
  "${NAMESPACE}/egress-proxy-squid:${BOX_VERSION}"
  "${NAMESPACE}/egress-proxy-api-relay:${BOX_VERSION}"
  "${NAMESPACE}/egress-proxy-llama-proxy:${BOX_VERSION}"
  "${NAMESPACE}/carapa-bot:${BOT_VERSION}"
)

BUILD_SCRIPTS=(
  "build.sh"
  "build.sh"
  "egress-proxy/build.sh"
  "egress-proxy/build.sh"
  "egress-proxy/build.sh"
  "stacks/carapa-bot/build.sh"
)

ALLOW_LATEST=(1 1 1 1 1 0)

# Verify every local image exists and capture its architecture.
ARCHS=()
MISSING_IMAGES=()
MISSING_SCRIPTS=()

for i in "${!LOCAL_IMAGES[@]}"; do
  local_img="${LOCAL_IMAGES[$i]}"
  arch=""
  if ! arch="$(docker image inspect --format '{{.Architecture}}' "$local_img" 2>/dev/null)"; then
    MISSING_IMAGES+=("$local_img")
    MISSING_SCRIPTS+=("${BUILD_SCRIPTS[$i]}")
    ARCHS+=("")
  else
    arch="${arch%%$'\n'*}"
    arch="${arch%$'\r'}"
    ARCHS+=("${arch:-unknown}")
  fi
done

if [[ ${#MISSING_IMAGES[@]} -gt 0 ]]; then
  echo "Error: missing local image(s) — build them before publishing:" >&2
  for i in "${!MISSING_IMAGES[@]}"; do
    echo "  ${MISSING_IMAGES[$i]}  (built by ${MISSING_SCRIPTS[$i]})" >&2
  done
  exit 1
fi

if [[ "$PUSH" -eq 0 ]]; then
  echo "Dry run (pass --push to tag and push)"
  echo "Namespace: $NAMESPACE"
  echo ""
  printf '%-40s %-48s %s\n' "LOCAL IMAGE" "TARGET REFERENCE" "ARCH"
  for i in "${!LOCAL_IMAGES[@]}"; do
    printf '%-40s %-48s %s\n' "${LOCAL_IMAGES[$i]}" "${TARGET_REFS[$i]}" "${ARCHS[$i]}"
  done
  if [[ "$LATEST" -eq 1 ]]; then
    echo ""
    echo "Additional :latest tags (--latest; carapa-bot never gets :latest):"
    for i in "${!LOCAL_IMAGES[@]}"; do
      if [[ "${ALLOW_LATEST[$i]}" -eq 1 ]]; then
        latest_ref="${TARGET_REFS[$i]%:*}:latest"
        printf '%-40s %-48s %s\n' "${LOCAL_IMAGES[$i]}" "$latest_ref" "${ARCHS[$i]}"
      fi
    done
  fi
  exit 0
fi

# Before tagging or pushing anything, probe each target version reference.
if [[ "$FORCE" -eq 0 ]]; then
  EXISTING_REFS=()
  for target_ref in "${TARGET_REFS[@]}"; do
    if docker manifest inspect "$target_ref" >/dev/null 2>&1; then
      EXISTING_REFS+=("$target_ref")
    fi
  done
  if [[ ${#EXISTING_REFS[@]} -gt 0 ]]; then
    echo "Error: target tag(s) already exist in the registry (pass --force to overwrite):" >&2
    for ref in "${EXISTING_REFS[@]}"; do
      echo "  $ref" >&2
    done
    exit 1
  fi
fi

PUSH_LOG=""
cleanup() {
  if [[ -n "$PUSH_LOG" ]]; then
    rm -f "$PUSH_LOG"
  fi
}
trap cleanup EXIT
PUSH_LOG="$(mktemp)"

PUSHED_REFS=()
PUSHED_DIGESTS=()

tag_and_push() {
  local local_img="$1"
  local target_ref="$2"
  local pipe_status=()
  local rc=0
  local tee_rc=0
  local digest=""
  local repo=""

  echo "Tagging $local_img -> $target_ref"
  docker tag "$local_img" "$target_ref"

  echo "Pushing $target_ref"
  : > "$PUSH_LOG"
  set +e
  docker push "$target_ref" 2>&1 | tee "$PUSH_LOG"
  pipe_status=("${PIPESTATUS[@]}")
  set -e
  rc="${pipe_status[0]}"
  tee_rc="${pipe_status[1]}"
  if [[ "$rc" -ne 0 ]]; then
    echo "Error: docker push failed for $target_ref (exit $rc)" >&2
    exit "$rc"
  fi
  if [[ "$tee_rc" -ne 0 ]]; then
    echo "Error: failed to capture push output for $target_ref (exit $tee_rc)" >&2
    exit "$tee_rc"
  fi

  digest="$(tr -d '\r' < "$PUSH_LOG" | sed -nE 's/.*digest:[[:space:]]*(sha256:[0-9a-fA-F]+).*/\1/p' | tail -n 1 || true)"
  if [[ -z "$digest" ]]; then
    repo="${target_ref%:*}"
    digest="$(docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$target_ref" 2>/dev/null \
      | sed -nE "s|^([^/]*/)?${repo}@(sha256:[0-9a-fA-F]+)$|\2|p" | tail -n 1 || true)"
  fi

  PUSHED_REFS+=("$target_ref")
  PUSHED_DIGESTS+=("${digest:-unknown}")
}

for i in "${!LOCAL_IMAGES[@]}"; do
  tag_and_push "${LOCAL_IMAGES[$i]}" "${TARGET_REFS[$i]}"
done

if [[ "$LATEST" -eq 1 ]]; then
  for i in "${!LOCAL_IMAGES[@]}"; do
    if [[ "${ALLOW_LATEST[$i]}" -eq 1 ]]; then
      latest_ref="${TARGET_REFS[$i]%:*}:latest"
      tag_and_push "${LOCAL_IMAGES[$i]}" "$latest_ref"
    fi
  done
fi

echo ""
echo "Pushed images:"
for i in "${!PUSHED_REFS[@]}"; do
  printf '  %-48s %s\n' "${PUSHED_REFS[$i]}" "${PUSHED_DIGESTS[$i]}"
done
