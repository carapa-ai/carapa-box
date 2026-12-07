#!/usr/bin/env bash
# quick-install.sh — stand-alone CarapaBox installer.
#
# Installs the CarapaBox controller, its egress proxy and the carapa-bot
# sandbox image on a Linux, WSL2 or macOS (Docker) host, without CarapaBoard.
# Idempotent: safe to re-run; existing configuration and secrets are kept.
#
# Remote one-liner:
#   curl -fsSL https://raw.githubusercontent.com/carapa-ai/carapa-box/main/bin/quick-install.sh | bash
# From a checkout (installs that checkout instead of cloning another):
#   bash bin/quick-install.sh [OPTIONS]
#
# Exit codes: 0 installed (warnings are repeated at the end), 1 a step failed,
# 2 invalid command line.

set -euo pipefail

SCRIPT_VERSION="1.0.0"
SCRIPT_NAME="quick-install.sh"
TOTAL_STEPS=10
STEP_NUM=0

# ── Defaults ─────────────────────────────────────────────────────────────
INSTALL_DIR="${INSTALL_DIR:-$HOME/carapa}"
STACKS_DIR=""
DATA_DIR=""
AGENT_HOME_DIR=""
DEPLOY_DIR=""
SECRETS_DIR="${CARAPA_SECRETS_DIR:-$HOME/.carapa/secrets/box}"
GIT_BASE="${CARAPA_GIT_BASE:-https://github.com/carapa-ai}"
BRANCH="main"
# Agent CLIs installed into the sandbox harness volume (see harness.py).
HARNESSES="codex claude playwright"
BOX_PORT=""
SKIP_PREREQS="false"
NO_BUILD="false"
SOURCE_DIR=""
# Image source: "build" compiles every image from the checkout (needs
# `docker login dhi.io`); "prebuilt" pulls the published release images.
# Unset, a re-run keeps the previous install's choice; default "build".
IMAGES="${CARAPA_IMAGES:-}"
IMAGE_NAMESPACE="${CARAPA_IMAGE_NAMESPACE:-}"
STATE_FILE="$HOME/.carapa/box-install.env"

c_reset=$'\033[0m'; c_bold=$'\033[1m'; c_blue=$'\033[34m'
c_green=$'\033[32m'; c_yellow=$'\033[33m'; c_red=$'\033[31m'

step()  { STEP_NUM=$((STEP_NUM + 1)); echo; echo "${c_blue}${c_bold}==> Step ${STEP_NUM}/${TOTAL_STEPS}: $1${c_reset}"; }
info()  { echo "    $1"; }
ok()    { echo "    ${c_green}✓${c_reset} $1"; }
fail()  { echo "    ${c_red}✗${c_reset} $1" >&2; }
WARNINGS=()
# warn must not run in a subshell: the array would not reach the summary.
warn()  { WARNINGS+=("$1"); echo "    ${c_yellow}!${c_reset} $1"; }

on_error() {
    local code=$? line=$1
    echo
    fail "Install failed at step ${STEP_NUM}/${TOTAL_STEPS} (line ${line}, exit ${code}). Re-run safely (idempotent)."
    exit "$code"
}
trap 'on_error $LINENO' ERR

usage() {
    cat <<EOF
${SCRIPT_NAME} v${SCRIPT_VERSION} — stand-alone CarapaBox installer

USAGE
    ${SCRIPT_NAME} [OPTIONS]

OPTIONS
    --install-dir <path>   Where carapa-box is cloned. Default: \$HOME/carapa
    --source-dir <path>    Use this existing checkout instead of cloning. Default:
                           the checkout this script lives in, if any.
    --stacks-dir <path>    Personal stacks dir. Default: <install-dir>/my-stacks
    --data-dir <path>      Data dir (IPC, groups). Default: <install-dir>/my-data
    --agent-home <path>    Sandbox /home/ubuntu mount. Default: <install-dir>/agent-home
    --deploy-dir <path>    Operator-only deployment dir (Compose files, .env,
                           Box config/state). Default: \$HOME/.carapa/deploy.
                           Must stay outside every sandbox-mountable path.
    --secrets-dir <path>   Secrets dir. Default: \$HOME/.carapa/secrets/box
    --harnesses "<list>"   Agent CLIs for the sandbox image (codex, claude,
                           playwright, ...), or "" for none.
                           Default: "codex claude playwright"
    --box-port <n>         Host port for the Box API. Default: first free >= 3100
    --git-base <url>       Clone base URL (env: CARAPA_GIT_BASE)
    --branch <name>        Branch to clone. Default: main
    --images <mode>        build: build every image from source (developers;
                           needs 'docker login dhi.io').
                           prebuilt: pull the published images instead (no
                           dhi.io login, no local build). Tags follow the
                           checkout's package.json and carapa-bot VERSION.
                           Env: CARAPA_IMAGES. Default: the previous install's
                           mode, else build.
    --image-namespace <ns> Registry namespace of the prebuilt images.
                           Env: CARAPA_IMAGE_NAMESPACE. Default: carapaai
    --no-build             Configure only: skip image builds/pulls and startup.
    --skip-prereqs         Do not install Docker or load AppArmor profiles.
    --help                 Show this help.

EXAMPLES
    ${SCRIPT_NAME}
    ${SCRIPT_NAME} --box-port 4100 --harnesses "codex"
    ${SCRIPT_NAME} --images prebuilt
    bash bin/quick-install.sh --install-dir /opt/carapa
EOF
}

need_arg() { [[ $# -ge 2 && -n "${2:-}" ]] || { fail "$1 needs a value"; usage; exit 2; }; }
while [[ $# -gt 0 ]]; do
    case "$1" in
        --install-dir)  need_arg "$@"; INSTALL_DIR="$2"; shift 2 ;;
        --source-dir)   need_arg "$@"; SOURCE_DIR="$2"; shift 2 ;;
        --stacks-dir)   need_arg "$@"; STACKS_DIR="$2"; shift 2 ;;
        --data-dir)     need_arg "$@"; DATA_DIR="$2"; shift 2 ;;
        --agent-home)   need_arg "$@"; AGENT_HOME_DIR="$2"; shift 2 ;;
        --deploy-dir)   need_arg "$@"; DEPLOY_DIR="$2"; shift 2 ;;
        --secrets-dir)  need_arg "$@"; SECRETS_DIR="$2"; shift 2 ;;
        --harnesses)    [[ $# -ge 2 ]] || { fail "--harnesses needs a value"; exit 2; }; HARNESSES="$2"; shift 2 ;;
        --box-port)     need_arg "$@"; BOX_PORT="$2"; shift 2 ;;
        --git-base)     need_arg "$@"; GIT_BASE="$2"; shift 2 ;;
        --branch)       need_arg "$@"; BRANCH="$2"; shift 2 ;;
        --images)       need_arg "$@"; IMAGES="$2"; shift 2 ;;
        --image-namespace) need_arg "$@"; IMAGE_NAMESPACE="$2"; shift 2 ;;
        --no-build)     NO_BUILD="true"; shift ;;
        --non-interactive) shift ;;  # accepted for compatibility; never prompts
        --skip-prereqs) SKIP_PREREQS="true"; shift ;;
        --help|-h)      usage; exit 0 ;;
        *)              fail "Unknown flag: $1"; usage; exit 2 ;;
    esac
done

expand() { printf '%s' "${1/#\~/$HOME}"; }
INSTALL_DIR="$(expand "$INSTALL_DIR")"
STACKS_DIR="$(expand "${STACKS_DIR:-$INSTALL_DIR/my-stacks}")"
DATA_DIR="$(expand "${DATA_DIR:-$INSTALL_DIR/my-data}")"
AGENT_HOME_DIR="$(expand "${AGENT_HOME_DIR:-$INSTALL_DIR/agent-home}")"
DEPLOY_DIR="$(expand "${DEPLOY_DIR:-$HOME/.carapa/deploy}")"
SECRETS_DIR="$(expand "$SECRETS_DIR")"
[[ -n "$BOX_PORT" && ! "$BOX_PORT" =~ ^[0-9]+$ ]] && { fail "--box-port must be a number"; exit 2; }

# A re-run keeps the image mode and namespace of the previous install.
state_value() { [[ -f "$STATE_FILE" ]] && awk -v k="$1" 'index($0, k "=") == 1 { v = substr($0, length(k) + 2) } END { print v }' "$STATE_FILE"; return 0; }
PREV_IMAGES="$(state_value IMAGES)"
PREV_IMAGE_NAMESPACE="$(state_value IMAGE_NAMESPACE)"
IMAGES="${IMAGES:-${PREV_IMAGES:-build}}"
IMAGE_NAMESPACE="${IMAGE_NAMESPACE:-${PREV_IMAGE_NAMESPACE:-carapaai}}"
[[ "$IMAGES" == build || "$IMAGES" == prebuilt ]] || { fail "--images must be build or prebuilt"; exit 2; }
[[ "$IMAGE_NAMESPACE" =~ ^[a-z0-9]([a-z0-9._:/-]*[a-z0-9])?$ ]] || { fail "--image-namespace is not a valid registry namespace"; exit 2; }
IMAGES_LABEL="build from source"
[[ "$IMAGES" == build ]] || IMAGES_LABEL="prebuilt from $IMAGE_NAMESPACE"

# Use the checkout this script lives in when it is a CarapaBox checkout.
if [[ -z "$SOURCE_DIR" && -n "${BASH_SOURCE[0]:-}" && -f "${BASH_SOURCE[0]}" ]]; then
    cand="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." 2>/dev/null && pwd || true)"
    if [[ -n "$cand" && -f "$cand/docker-compose.yml" && -d "$cand/egress-proxy" && -d "$cand/stacks/carapa-bot" ]]; then
        SOURCE_DIR="$cand"
    fi
fi
SOURCE_DIR="$(expand "${SOURCE_DIR:-$INSTALL_DIR/carapa-box}")"

# ── Platform ─────────────────────────────────────────────────────────────
case "$(uname -s)" in
    Linux)  if grep -qiE "microsoft|wsl" /proc/version 2>/dev/null; then OS=wsl; else OS=linux; fi ;;
    Darwin) OS=mac ;;
    *)      fail "Unsupported OS: $(uname -s). Linux, WSL2 and macOS are supported."; exit 1 ;;
esac

stat_gid() { if [[ "$OS" == mac ]]; then stat -f '%g' "$1" 2>/dev/null; else stat -c '%g' "$1" 2>/dev/null; fi; }

cat <<EOF
${c_bold}  CarapaBox quick-install  v${SCRIPT_VERSION}${c_reset}

  platform   : ${OS}
  checkout   : ${SOURCE_DIR}
  stacks dir : ${STACKS_DIR}
  data dir   : ${DATA_DIR}
  agent home : ${AGENT_HOME_DIR}
  deploy dir : ${DEPLOY_DIR}
  secrets    : ${SECRETS_DIR}
  harnesses  : ${HARNESSES:-none}
  images     : ${IMAGES_LABEL}
EOF

# ── Helpers ──────────────────────────────────────────────────────────────
is_port_free() {
    local port=$1
    if command -v ss >/dev/null 2>&1 && ss -ltn "sport = :${port}" 2>/dev/null | grep -q LISTEN; then return 1; fi
    if command -v lsof >/dev/null 2>&1 && lsof -iTCP:"${port}" -sTCP:LISTEN -P -n 2>/dev/null | grep -q .; then return 1; fi
    return 0
}
pick_free_port() { local p; for p in $(seq "$1" $(($1 + 20))); do is_port_free "$p" && { echo "$p"; return 0; }; done; return 1; }

ensure_final_newline() { [[ -s "$1" && -n "$(tail -c 1 "$1")" ]] && echo >> "$1"; return 0; }

set_env_var() {
    local file=$1 key=$2 value=$3
    [[ -f "$file" ]] || touch "$file"
    if grep -qE "^${key}=" "$file"; then
        awk -v k="$key" -v v="$value" '
            BEGIN { found=0 }
            index($0, k "=") == 1 { print k "=" v; found=1; next }
            { print }
            END { if (!found) print k "=" v }
        ' "$file" > "${file}.tmp"
        cat "${file}.tmp" > "$file" && rm -f "${file}.tmp"   # keep the file mode
    else
        ensure_final_newline "$file"
        echo "${key}=${value}" >> "$file"
    fi
}
get_env_var() {
    [[ -f "$1" ]] || return 0
    awk -v k="$2" 'index($0, k "=") == 1 { v = substr($0, length(k) + 2) } END { print v }' "$1"
}
append_unique() {
    [[ -f "$1" ]] || touch "$1"
    grep -qxF "$2" "$1" || { ensure_final_newline "$1"; echo "$2" >> "$1"; }
}
gen_secret() {
    local path=$1 value
    [[ -s "$path" ]] && return 0
    mkdir -p "$(dirname "$path")"
    if ! value="$(openssl rand -hex 32)" || [[ -z "$value" ]]; then
        fail "could not generate $(basename "$path"): openssl rand failed."; exit 1
    fi
    ( umask 077; printf '%s\n' "$value" > "$path" )
    chmod 600 "$path"
    ok "generated $(basename "$path")"
}
# Seed a private .env from the repository example on first install.
seed_env() {
    local dest=$1 example=$2
    if [[ ! -f "$dest" ]]; then
        if [[ -f "$example" ]]; then install -m 600 "$example" "$dest"; else install -m 600 /dev/null "$dest"; fi
    fi
    chmod 600 "$dest"
}
# Copy a repository deployment file into the deploy dir; keep a backup of a changed copy.
DEPLOY_FILE_CHANGED="false"
install_deploy_file() {
    local src=$1 dest=$2 mode=${3:-644}
    if [[ -f "$dest" ]] && ! cmp -s "$src" "$dest"; then
        cp -p "$dest" "$dest.bak-$(date +%Y%m%d%H%M%S)"
        warn "updated $dest from the repository (previous copy kept as .bak-*)"
    fi
    cmp -s "$src" "$dest" 2>/dev/null || DEPLOY_FILE_CHANGED="true"
    install -m "$mode" "$src" "$dest"
}
wait_http() {
    local url=$1 timeout=${2:-60} elapsed=0
    while [[ $elapsed -lt $timeout ]]; do
        curl -fsSk --max-time 5 "$url" >/dev/null 2>&1 && return 0
        sleep 2; elapsed=$((elapsed + 2))
    done
    return 1
}

# ── Prebuilt images (--images prebuilt) ──────────────────────────────────
# Published names: docs/publishing-images.md. Tags come from the checkout, so
# the images match the Compose files, policies and relay code installed with
# them. The Box, OPA and egress images are also tagged with the local names
# that the Compose files, Box itself and the egress before-start hook use; the
# sandbox image keeps its published name (CARAPA_BOT_IMAGE), because
# harness.py requires a versioned reference.
prebuilt_init() {
    local box_version bot_version_file="$STACKS_DIR/carapa-bot/VERSION"
    box_version="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "$SOURCE_DIR/package.json")"
    [[ -f "$bot_version_file" ]] || bot_version_file="$SOURCE_DIR/stacks/carapa-bot/VERSION"
    PREBUILT_BOT_IMAGE="$IMAGE_NAMESPACE/carapa-bot:$(tr -d '[:space:]' < "$bot_version_file")"
    # "<published> <local>" pairs.
    PREBUILT_PAIRS=(
        "$IMAGE_NAMESPACE/carapa-box:$box_version carapa-box:latest"
        "$IMAGE_NAMESPACE/carapa-box-opa:$box_version carapa-box-opa:latest"
        "$IMAGE_NAMESPACE/egress-proxy-squid:$box_version carapa/egress-proxy-squid:latest"
        "$IMAGE_NAMESPACE/egress-proxy-api-relay:$box_version carapa/egress-proxy-api-relay:latest"
        "$IMAGE_NAMESPACE/egress-proxy-llama-proxy:$box_version carapa/egress-proxy-llama-proxy:latest"
        "$PREBUILT_BOT_IMAGE"
    )
}
# Refuse before configuring anything when a tag is not published.
prebuilt_check() {
    local pair ref out missing=0 bound=()
    command -v timeout >/dev/null 2>&1 && bound=(timeout 60)
    for pair in "${PREBUILT_PAIRS[@]}"; do
        ref="${pair%% *}"
        if out="$(${bound[@]+"${bound[@]}"} docker manifest inspect "$ref" 2>&1 >/dev/null)"; then
            ok "published: $ref"
        else
            fail "not available: $ref ($(tr -s '[:space:]' ' ' <<< "$out" | head -c 200))"; missing=1
        fi
    done
    if [[ $missing -eq 1 ]]; then
        info "Prebuilt images exist only for published releases. Install a released branch"
        info "(--branch), another --image-namespace, or build from source: --images build"
        exit 1
    fi
}
# Pull, refuse an image built for another platform, and add the local names.
prebuilt_pull() {
    local pair ref local_name host image_platform
    host="$(docker version --format '{{.Server.Os}}/{{.Server.Arch}}')"
    for pair in "${PREBUILT_PAIRS[@]}"; do
        ref="${pair%% *}"; local_name="${pair#* }"
        info "pulling $ref"
        docker pull "$ref"
        image_platform="$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$ref")"
        if [[ "$image_platform" != "$host" ]]; then
            fail "$ref is built for $image_platform, but this Docker host is $host."
            info "Build the images from source instead: --images build"
            exit 1
        fi
        [[ "$local_name" == "$ref" ]] || docker tag "$ref" "$local_name"
    done
    ok "pulled the prebuilt images ($host)"
}
# What build.sh does after building: compile the stack, egress and base
# policies with the OPA compiler image and deploy base.wasm to the live config.
compile_policies() {
    local egress_dir=$1 live_policies=$2
    docker run --rm --user "$(id -u):$(id -g)" --tmpfs /tmp:exec \
        -v "$SOURCE_DIR/config:/app/config" -v "$STACKS_DIR:/app/stacks" -v "$egress_dir:/app/egress-proxy" \
        carapa-box-opa:latest bash /app/scripts/compile-policies.sh
    chmod a+r "$SOURCE_DIR/config/policies/base.wasm" "$STACKS_DIR"/*/policy.wasm "$egress_dir/policy.wasm" 2>/dev/null || true
    if [[ "$(realpath -m "$live_policies")" != "$(realpath -m "$SOURCE_DIR/config/policies")" ]]; then
        install -m 644 "$SOURCE_DIR/config/policies/base.wasm" "$live_policies/base.wasm"
    fi
}

# ── Step 1: Prerequisites ────────────────────────────────────────────────
step "Check prerequisites"
for c in curl git python3 openssl awk grep sed tar; do
    command -v "$c" >/dev/null 2>&1 || { fail "$c is required but not installed (e.g. sudo apt-get install -y $c)."; exit 1; }
done
# bzip2: the gVisor archive is a .tar.bz2; minimal WSL/Ubuntu images lack it.
if [[ "$OS" != mac ]] && ! command -v bzip2 >/dev/null 2>&1; then
    fail "bzip2 is required (gVisor install); e.g. sudo apt-get install -y bzip2."; exit 1
fi

if ! command -v docker >/dev/null 2>&1; then
    case "$OS" in
        linux|wsl)
            if [[ "$SKIP_PREREQS" == "true" ]]; then fail "Docker missing and --skip-prereqs set."; exit 1; fi
            info "installing Docker Engine via get.docker.com (requires sudo)"
            curl -fsSL https://get.docker.com | sh
            if ! id -nG | grep -qw docker; then
                sudo usermod -aG docker "$USER"
                warn "added $USER to the docker group — log out/in (or 'newgrp docker') and re-run."
                exit 1
            fi ;;
        mac)
            fail "Docker not found. Install Colima, OrbStack or Docker Desktop, then re-run."; exit 1 ;;
    esac
fi
if ! docker info >/dev/null 2>&1; then
    fail "Docker is installed but not reachable as $USER."
    case "$OS" in
        wsl) info "WSL: 'sudo service docker start', or enable systemd in /etc/wsl.conf, or start Docker Desktop." ;;
        linux) info "start the daemon and make sure you are in the docker group." ;;
        mac) info "start Colima / OrbStack / Docker Desktop." ;;
    esac
    exit 1
fi
docker compose version >/dev/null 2>&1 || { fail "Docker Compose plugin missing (https://docs.docker.com/compose/install/linux/)."; exit 1; }
compose_version="$(docker compose version --short 2>/dev/null | sed 's/^v//')"
if [[ "$(printf '%s\n' 2.24.4 "$compose_version" | sort -V | head -n1)" != "2.24.4" ]]; then
    fail "Docker Compose ${compose_version:-unknown} is too old; 2.24.4 or newer is required."; exit 1
fi
ok "docker $(docker --version | awk '{print $3}' | tr -d ,) + compose ${compose_version}"

# Deploy, secrets and provider dirs must not be bind-mountable into a sandbox.
PROVIDER_ACCOUNTS_HOST_DIR="${PROVIDER_ACCOUNTS_DIR:-$HOME/.carapa/provider-accounts}"
check_outside_mounts() {
    local label=$1 path=$2 real p p_real
    real="$(realpath -m "$path")"
    for p in "$INSTALL_DIR" "$SOURCE_DIR" "$STACKS_DIR" "$DATA_DIR" "$AGENT_HOME_DIR" "$HOME/.ssh"; do
        p_real="$(realpath -m "$p")"
        if [[ "$real" == "$p_real" || "$real" == "$p_real"/* ]]; then
            fail "$label $path overlaps the sandbox-mountable path $p; choose a directory outside it."
            exit 1
        fi
    done
}
check_outside_mounts "--deploy-dir" "$DEPLOY_DIR"
check_outside_mounts "--secrets-dir" "$SECRETS_DIR"
check_outside_mounts "PROVIDER_ACCOUNTS_DIR" "$PROVIDER_ACCOUNTS_HOST_DIR"

# AppArmor: Docker refuses to start a container whose profile is not loaded.
APPARMOR_ENABLED="false"
if [[ "$OS" != mac && "$(cat /sys/module/apparmor/parameters/enabled 2>/dev/null)" == "Y" ]]; then
    APPARMOR_ENABLED="true"
    if [[ "$SKIP_PREREQS" != "true" ]] && ! command -v apparmor_parser >/dev/null 2>&1 && [[ ! -x /sbin/apparmor_parser ]]; then
        fail "AppArmor is enabled but apparmor_parser is missing (sudo apt install apparmor)."; exit 1
    fi
fi

# dhi.io: carapa-box builds on Docker Hardened Images. Pulling the published
# images needs no dhi.io login, and nothing is built or scanned locally.
docker_config="${DOCKER_CONFIG:-$HOME/.docker}/config.json"
DHI_PROBE_PENDING="true"
SCAN_ARGS=()
if [[ "$IMAGES" == prebuilt ]]; then
    DHI_PROBE_PENDING="false"
elif [[ -f "$docker_config" ]] && grep -q '"dhi.io"' "$docker_config" 2>/dev/null; then
    DHI_PROBE_PENDING="false"; ok "docker config has a dhi.io entry"
fi

# CVE scanner for the sandbox image build.
if [[ "$IMAGES" == prebuilt ]]; then
    :
elif command -v trivy >/dev/null 2>&1 || docker scout version >/dev/null 2>&1; then
    ok "CVE scanner found (images are scanned after building)"
else
    SCAN_ARGS=(--no-scan)
    warn "no CVE scanner (trivy or docker scout) — images are built without the vulnerability scan."
fi

# WSL mirrored networking breaks gVisor (inherited seccomp filter).
if [[ "$OS" == wsl ]]; then
    n="$(awk '/^Seccomp_filters:/ { print $2; exit }' /proc/1/status 2>/dev/null || true)"
    if [[ "${n:-0}" =~ ^[0-9]+$ && "${n:-0}" -gt 0 ]]; then
        warn "WSL init carries ${n} seccomp filter(s): gVisor (runsc) containers fail with a misleading \"out of memory\". Set networkingMode=nat in %UserProfile%\\.wslconfig, run 'wsl --shutdown', and re-run."
    fi
fi

# ── Step 2: Ports ────────────────────────────────────────────────────────
step "Resolve host port"
prev_port=""
if [[ -f "$STATE_FILE" ]]; then prev_port="$(get_env_var "$STATE_FILE" BOX_HOST_PORT)"; fi
if [[ -n "${BOX_PORT:-$prev_port}" ]]; then
    BOX_HOST_PORT="${BOX_PORT:-$prev_port}"
    if ! is_port_free "$BOX_HOST_PORT" && ! docker ps --format '{{.Ports}} {{.Names}}' | grep -E ":${BOX_HOST_PORT}->" | grep -q 'carapa-box'; then
        fail "Port ${BOX_HOST_PORT} is busy; pass --box-port."; exit 1
    fi
else
    BOX_HOST_PORT="$(pick_free_port 3100)" || { fail "no free port in 3100-3120; pass --box-port."; exit 1; }
fi
ok "box port: ${BOX_HOST_PORT}"

# ── Step 3: Source checkout ──────────────────────────────────────────────
step "Get CarapaBox"
if [[ -f "$SOURCE_DIR/docker-compose.yml" && -d "$SOURCE_DIR/egress-proxy" ]]; then
    if [[ -d "$SOURCE_DIR/.git" && "$SOURCE_DIR" == "$INSTALL_DIR/carapa-box" ]]; then
        info "updating $SOURCE_DIR"
        git -C "$SOURCE_DIR" fetch --quiet origin
        git -C "$SOURCE_DIR" checkout --quiet "$BRANCH"
        git -C "$SOURCE_DIR" pull --ff-only --quiet
    fi
    ok "using $SOURCE_DIR"
else
    mkdir -p "$INSTALL_DIR"
    info "cloning carapa-box ($BRANCH)"
    git clone --depth 1 -b "$BRANCH" "$GIT_BASE/carapa-box.git" "$SOURCE_DIR"
    ok "cloned to $SOURCE_DIR"
fi
if [[ "$DHI_PROBE_PENDING" == "true" ]]; then
    image="$(sed -n 's/^FROM[[:space:]][[:space:]]*\(dhi\.io\/[^[:space:]]*\).*/\1/p' "$SOURCE_DIR/Dockerfile" | head -n1)"
    if [[ -n "$image" ]]; then
        bound=(); command -v timeout >/dev/null 2>&1 && bound=(timeout 60)
        rc=0; out="$(${bound[@]+"${bound[@]}"} docker manifest inspect "$image" 2>&1 >/dev/null)" || rc=$?
        if [[ $rc -eq 0 ]]; then
            ok "docker is logged in to dhi.io"
        elif grep -qiE 'unauthorized|denied|authentication required|no basic auth|\b40[13]\b' <<< "$out"; then
            fail "not logged in to dhi.io — builds would fail. Run: docker login dhi.io   (free Docker Hub account), then re-run."
            [[ "$SKIP_PREREQS" == "true" ]] || exit 1
        else
            warn "could not verify the dhi.io login (network or registry problem): $(head -c 200 <<< "$out")"
        fi
    fi
fi
if [[ "$IMAGES" == prebuilt ]]; then
    prebuilt_init
    prebuilt_check
fi

# ── Step 4: Workspace + stacks ───────────────────────────────────────────
step "Set up workspace and stacks"
BOX_DEPLOY="$DEPLOY_DIR/carapa-box"
EGRESS_DEPLOY="$DEPLOY_DIR/egress-proxy"
SECURITY_DEPLOY="$DEPLOY_DIR/security"
mkdir -p "$DATA_DIR/data/ipc" "$DATA_DIR"/{groups,store,knowledge} "$STACKS_DIR" "$AGENT_HOME_DIR" \
         "$SECRETS_DIR" "$BOX_DEPLOY" "$EGRESS_DEPLOY" "$SECURITY_DEPLOY" "$PROVIDER_ACCOUNTS_HOST_DIR" "$(dirname "$STATE_FILE")"
chmod 700 "$SECRETS_DIR" "$DEPLOY_DIR" "$BOX_DEPLOY" "$EGRESS_DEPLOY" "$PROVIDER_ACCOUNTS_HOST_DIR"

if [[ ! -d "$STACKS_DIR/carapa-bot" ]]; then
    cp -r "$SOURCE_DIR/stacks/carapa-bot" "$STACKS_DIR/carapa-bot"
    ok "copied the carapa-bot stack to $STACKS_DIR"
else
    info "$STACKS_DIR/carapa-bot exists — keeping your customizations"
fi
if [[ ! -f "$STACKS_DIR/carapa-bot/harness.py" ]]; then
    fail "$STACKS_DIR/carapa-bot predates separately installed harnesses; move it aside and re-run."; exit 1
fi
bot_env="$STACKS_DIR/carapa-bot/.env"
[[ -f "$bot_env" ]] || seed_env "$bot_env" "$STACKS_DIR/carapa-bot/.env.example"
# Isolated sandbox home (never the host $HOME: it would leak host CLI credentials).
set_env_var "$bot_env" AGENT_HOME      "$AGENT_HOME_DIR"
set_env_var "$bot_env" SSH_KEYS_FOLDER "$HOME/.ssh"
if [[ " $HARNESSES " == *" codex "* ]]; then CODEX_SEED_PENDING="true"; else CODEX_SEED_PENDING="false"; fi
if [[ "$IMAGES" == prebuilt ]]; then
    set_env_var "$bot_env" CARAPA_BOT_IMAGE "$PREBUILT_BOT_IMAGE"
elif [[ -n "$PREV_IMAGE_NAMESPACE" && "$(get_env_var "$bot_env" CARAPA_BOT_IMAGE)" == "$PREV_IMAGE_NAMESPACE/carapa-bot:"* ]]; then
    # Back to building: never tag a local build with the published name.
    set_env_var "$bot_env" CARAPA_BOT_IMAGE "carapa-bot:$(tr -d '[:space:]' < "$STACKS_DIR/carapa-bot/VERSION")"
fi
BOT_IMAGE="$(python3 "$STACKS_DIR/carapa-bot/harness.py" image)"
ok "carapa-bot stack ready (image $BOT_IMAGE)"

# ── Step 5: Secrets ──────────────────────────────────────────────────────
step "Generate secrets"
gen_secret "$SECRETS_DIR/carapa_box_admin_token"
gen_secret "$SECRETS_DIR/carapa_box_api_token"

# ── Step 6: Box configuration ────────────────────────────────────────────
step "Configure carapa-box"
box_env="$BOX_DEPLOY/.env"
box_fresh="false"; [[ -f "$box_env" ]] || box_fresh="true"
seed_env "$box_env" "$SOURCE_DIR/.env.example"
DOCKER_GID="$(stat_gid /var/run/docker.sock || true)"; DOCKER_GID="${DOCKER_GID:-999}"
set_env_var "$box_env" SANDBOX_HOST_DIR        "$SOURCE_DIR"
set_env_var "$box_env" CARAPA_BOX_SOURCE_DIR   "$SOURCE_DIR"
set_env_var "$box_env" SANDBOX_STACKS_DIR      "$STACKS_DIR"
set_env_var "$box_env" CARAPA_DATA_DIR         "$DATA_DIR"
set_env_var "$box_env" IPC_MOUNT               "$DATA_DIR/data/ipc"
set_env_var "$box_env" DOCKER_GID              "$DOCKER_GID"
set_env_var "$box_env" SECRETS_DIR             "$SECRETS_DIR"
set_env_var "$box_env" SSH_KEYS_FOLDER         "$HOME/.ssh"
set_env_var "$box_env" MCP_SANDBOX_PORT        "$BOX_HOST_PORT"
set_env_var "$box_env" CARAPA_BOX_SECCOMP_DIR  "$SECURITY_DEPLOY"
set_env_var "$box_env" CARAPA_BOX_ENV_FILE     "$box_env"
set_env_var "$box_env" CARAPA_BOX_EGRESS_DEPLOY_DIR "$EGRESS_DEPLOY"
if [[ "$(id -u)" != "1000" || "$(id -g)" != "1000" ]]; then
    set_env_var "$box_env" BOX_UID "$(id -u)"
    set_env_var "$box_env" BOX_GID "$(id -g)"
fi
if [[ "$box_fresh" == "true" ]]; then
    # Create every bind source now: Docker would create missing ones as root.
    mkdir -p "$BOX_DEPLOY/config/policies" "$BOX_DEPLOY/state/groups" "$BOX_DEPLOY/state/nginx-routes" "$BOX_DEPLOY/ingress"
    chmod 700 "$BOX_DEPLOY/config" "$BOX_DEPLOY/config/policies" "$BOX_DEPLOY/state" "$BOX_DEPLOY/ingress"
    set_env_var "$box_env" CARAPA_BOX_HOME            "$BOX_DEPLOY"
    set_env_var "$box_env" CARAPA_BOX_CONFIG_HOST_DIR "$BOX_DEPLOY/config"
    set_env_var "$box_env" CARAPA_BOX_STATE_HOST_DIR  "$BOX_DEPLOY/state"
    set_env_var "$box_env" INGRESS_STATE_HOST_DIR     "$BOX_DEPLOY/ingress"
    set_env_var "$box_env" CARAPA_BOX_GROUPS_ROOT     "$BOX_DEPLOY/state/groups"
    set_env_var "$box_env" NGINX_PROXY_DIR            "$BOX_DEPLOY/state/nginx-routes"
fi
BOX_CONFIG_DIR="$(get_env_var "$box_env" CARAPA_BOX_CONFIG_HOST_DIR)"
BOX_CONFIG_DIR="${BOX_CONFIG_DIR:-$SOURCE_DIR/config}"
BOX_STATE_DIR="$(get_env_var "$box_env" CARAPA_BOX_STATE_HOST_DIR)"
set_env_var "$box_env" PROVIDER_ACCOUNTS_DIR "$PROVIDER_ACCOUNTS_HOST_DIR"
set_env_var "$box_env" PROVIDER_LOGIN_IMAGE  "$BOT_IMAGE"

# Squid bind-mounts this as a file; if missing Docker makes a root-owned
# directory and squid restart-loops. Empty means "use the squid.conf template".
squid_generated="${BOX_STATE_DIR:-$SOURCE_DIR/generated}/squid-generated.conf"
mkdir -p "$(dirname "$squid_generated")"
if [[ -d "$squid_generated" ]]; then
    rmdir "$squid_generated" 2>/dev/null || { fail "$squid_generated is a non-empty directory; remove it (sudo rm -rf) and re-run."; exit 1; }
fi
[[ -e "$squid_generated" ]] || : > "$squid_generated"

# Box writes its audit log here as the deploy user. A missing bind source is
# created by Docker as root and every audit write then fails with EACCES.
audit_dir="${BOX_STATE_DIR:-$SOURCE_DIR/generated}/audit"
if [[ -L "$audit_dir" ]]; then
    fail "$audit_dir is a symlink; replace it with a directory and re-run."; exit 1
fi
mkdir -p "$audit_dir"
if [[ "$(stat -c '%u' "$audit_dir" 2>/dev/null || stat -f '%u' "$audit_dir")" != "$(id -u)" ]]; then
    info "repairing ownership of $audit_dir (created as root by Docker on an earlier start; requires sudo)"
    sudo chown -h "$(id -u):$(id -g)" "$audit_dir" \
        || warn "could not chown $audit_dir; Box cannot write its audit log (sudo chown $(id -u):$(id -g) $audit_dir)"
fi

# Base network policy (without it Box logs "No network policy domains found").
network_base="$BOX_CONFIG_DIR/policies/network-base.yaml"
mkdir -p "$(dirname "$network_base")"
[[ -f "$network_base" ]] || { cp "$SOURCE_DIR/config/policies/network-base.example.yaml" "$network_base"; ok "seeded base network policy"; }

# Mount allowlist (deny by default): install dir, stacks, data, agent home, ssh keys.
allowlist="$BOX_CONFIG_DIR/mount-allowlist.yaml"
[[ -f "$allowlist" ]] || printf '# Host directories allowed as bind-mount sources.\n# Generated by quick-install.sh; edit to add more paths.\nallowed:\n' > "$allowlist"
for p in "$INSTALL_DIR" "$STACKS_DIR" "$DATA_DIR" "$AGENT_HOME_DIR" "$HOME/.ssh"; do
    append_unique "$allowlist" "  - $p"
done

# Egress proxy .env.
egress_env="$EGRESS_DEPLOY/.env"
seed_env "$egress_env" "$SOURCE_DIR/egress-proxy/.env.example"
set_env_var "$egress_env" SECRETS_DIR               "$SECRETS_DIR"
set_env_var "$egress_env" EGRESS_SOURCE_DIR         "$SOURCE_DIR/egress-proxy"
set_env_var "$egress_env" EGRESS_CONFIG_DIR         "$EGRESS_DEPLOY"
# The relay looks up sandbox tokens at Box; it assumes port 3100 otherwise.
set_env_var "$egress_env" CARAPA_BOX_URL            "http://host.docker.internal:${BOX_HOST_PORT}"
set_env_var "$egress_env" CARAPA_BOX_STATE_HOST_DIR "${BOX_STATE_DIR:-$SOURCE_DIR/generated}"
set_env_var "$egress_env" PROVIDER_ACCOUNTS_DIR     "$PROVIDER_ACCOUNTS_HOST_DIR"
relay_clients_parent="$(get_env_var "$egress_env" RELAY_CLIENTS_DIR)"
set_env_var "$box_env" PROVIDER_RELAY_CLIENTS_DIR "${relay_clients_parent:-$SOURCE_DIR/egress-proxy}/relay-clients"

# Deployment files: Compose runs from the deploy dir, not from the checkout.
install_deploy_file "$SOURCE_DIR/docker-compose.yml"            "$BOX_DEPLOY/docker-compose.yml"
install_deploy_file "$SOURCE_DIR/egress-proxy/docker-compose.yml" "$EGRESS_DEPLOY/docker-compose.yml"
install_deploy_file "$SOURCE_DIR/egress-proxy/before-start.sh"  "$EGRESS_DEPLOY/before-start.sh" 755
install_deploy_file "$SOURCE_DIR/egress-proxy/squid.conf"       "$EGRESS_DEPLOY/squid.conf"
install_deploy_file "$SOURCE_DIR/egress-proxy/squid-entrypoint.sh" "$EGRESS_DEPLOY/squid-entrypoint.sh" 755
install_deploy_file "$SOURCE_DIR/egress-proxy/policy.rego"      "$EGRESS_DEPLOY/policy.rego"
if [[ ! -f "$EGRESS_DEPLOY/tool_profiles.jsonc" ]]; then
    if [[ -f "$SOURCE_DIR/egress-proxy/tool_profiles.jsonc" ]]; then
        install -m 644 "$SOURCE_DIR/egress-proxy/tool_profiles.jsonc" "$EGRESS_DEPLOY/tool_profiles.jsonc"
    else
        install -m 644 "$SOURCE_DIR/egress-proxy/tool_profiles.example.jsonc" "$EGRESS_DEPLOY/tool_profiles.jsonc"
    fi
fi
install -m 644 "$SOURCE_DIR/security/"seccomp-*.json "$SECURITY_DEPLOY/"
ok "configuration written to $DEPLOY_DIR"

# ── Step 7: AppArmor ─────────────────────────────────────────────────────
step "AppArmor profiles"
if [[ "$APPARMOR_ENABLED" == "true" && "$SKIP_PREREQS" != "true" ]]; then
    DEPLOY_FILE_CHANGED="false"
    for f in "$SOURCE_DIR/security/"apparmor-*; do install_deploy_file "$f" "$SECURITY_DEPLOY/$(basename "$f")"; done
    install_deploy_file "$SOURCE_DIR/security/install-apparmor.sh" "$SECURITY_DEPLOY/install-apparmor.sh" 755
    stamp="$SECURITY_DEPLOY/.apparmor-loaded"
    if [[ "$DEPLOY_FILE_CHANGED" == "true" || ! -f "$stamp" ]]; then
        info "loading CarapaBox AppArmor profiles (requires sudo)"
        sudo bash "$SECURITY_DEPLOY/install-apparmor.sh"
        touch "$stamp"; ok "AppArmor profiles loaded"
    else
        ok "AppArmor profiles unchanged since last load"
    fi
else
    info "skipped (AppArmor not enabled on this host, or --skip-prereqs)"
fi

# ── Step 8: gVisor ───────────────────────────────────────────────────────
step "gVisor runtime"
if [[ "$OS" == mac ]]; then
    info "skipped on macOS"
elif ! docker info --format '{{json .Runtimes}}' 2>/dev/null | grep -q '"runsc"'; then
    install_deploy_file "$SOURCE_DIR/scripts/install-gvisor.sh" "$SECURITY_DEPLOY/install-gvisor.sh" 755
    if [[ "$SKIP_PREREQS" == "true" || "$NO_BUILD" == "true" ]]; then
        warn "Docker has no gVisor runtime (runsc); carapa-bot sandboxes will not start. Run: sudo bash $SECURITY_DEPLOY/install-gvisor.sh"
    else
        fail "Docker has no gVisor runtime (runsc), which the carapa-bot sandbox requires."
        info "Install it (a Docker daemon reload, not a restart), then re-run:"
        info "  sudo bash $SECURITY_DEPLOY/install-gvisor.sh"
        exit 1
    fi
else
    bound=(); command -v timeout >/dev/null 2>&1 && bound=(timeout 120)
    if out="$("${bound[@]+"${bound[@]}"}" docker run --rm --runtime=runsc hello-world 2>&1)"; then
        ok "gVisor runtime works"
    else
        fail "runsc is registered but a test container failed to start:"
        tail -n 12 <<< "$out" | sed 's/^/    /' >&2
        if [[ "$SKIP_PREREQS" == "true" ]]; then warn "continuing; carapa-bot sandboxes will not start until runsc works."; else exit 1; fi
    fi
fi

# Codex reads its provider from its own config.toml, which CarapaBox does not
# create. Without it Codex calls api.openai.com directly and every run fails
# with "401 Missing bearer" (the account is attached by the relay's /codex
# route). Written once; an existing config is kept and only checked.
seed_codex_relay_config() {
    local home=$1 dir="$1/.codex" cfg="$1/.codex/config.toml"
    mkdir -p "$dir"
    if [[ ! -f "$cfg" ]]; then
        cat > "$cfg" <<'TOML'
# Generated by quick-install.sh: route Codex through the CarapaBox relay, which
# attaches the ChatGPT account connected in Provider accounts.
forced_login_method = "api"
model_provider = "relay"

[model_providers.relay]
name = "relay"
base_url = "http://api-relay:8080/codex"
wire_api = "responses"
TOML
        ok "wrote $cfg (Codex uses the relay's /codex route)"
    elif ! grep -q 'api-relay:8080/codex' "$cfg"; then
        warn "$cfg does not point at the relay (http://api-relay:8080/codex); Codex runs will fail with 401 until it does (see agent-runtimes.md)"
    fi
    if [[ -e "$dir/auth.json" ]]; then
        warn "$dir/auth.json exists: Codex will bypass the relay with it. Remove it unless you mean to."
    fi
}

persist_state() {
    cat > "$STATE_FILE" <<EOF
# CarapaBox install state — generated by bin/quick-install.sh
SOURCE_DIR=$SOURCE_DIR
INSTALL_DIR=$INSTALL_DIR
STACKS_DIR=$STACKS_DIR
DATA_DIR=$DATA_DIR
AGENT_HOME_DIR=$AGENT_HOME_DIR
DEPLOY_DIR=$DEPLOY_DIR
SECRETS_DIR=$SECRETS_DIR
BOX_HOST_PORT=$BOX_HOST_PORT
IMAGES=$IMAGES
IMAGE_NAMESPACE=$IMAGE_NAMESPACE
SCRIPT_VERSION=$SCRIPT_VERSION
EOF
}

if [[ "$CODEX_SEED_PENDING" == "true" ]]; then seed_codex_relay_config "$AGENT_HOME_DIR"; fi

if [[ "$NO_BUILD" == "true" ]]; then
    persist_state
    if [[ "$IMAGES" == prebuilt ]]; then
        echo; echo "${c_green}${c_bold}Configured (--no-build). Pull and start by re-running this installer without --no-build.${c_reset}"
        exit 0
    fi
    echo; echo "${c_green}${c_bold}Configured (--no-build). Build and start with:${c_reset}"
    echo "  (cd $SOURCE_DIR && SECRETS_DIR=$SECRETS_DIR CARAPA_EGRESS_DEPLOY_DIR=$EGRESS_DEPLOY bash egress-proxy/build.sh)"
    echo "  (cd $SOURCE_DIR && CARAPA_BOX_DEPLOY_DIR=$BOX_DEPLOY SANDBOX_STACKS_DIR=$STACKS_DIR bash build.sh)"
    echo "  (cd $BOX_DEPLOY && docker compose up -d)"
    exit 0
fi

# ── Step 9: Build & start ────────────────────────────────────────────────
cd "$SOURCE_DIR"
if [[ "$IMAGES" == prebuilt ]]; then
    step "Pull & start carapa-box"
    prebuilt_pull
    # The hook Box runs before starting the egress proxy: it creates empty
    # placeholders for missing secret files and checks the images exist.
    SECRETS_DIR="$SECRETS_DIR" sh "$EGRESS_DEPLOY/before-start.sh"
    info "compiling OPA policies"
    compile_policies "$EGRESS_DEPLOY" "$BOX_CONFIG_DIR/policies"
else
    step "Build & start carapa-box"
    info "building egress-proxy images"
    SECRETS_DIR="$SECRETS_DIR" CARAPA_EGRESS_DEPLOY_DIR="$EGRESS_DEPLOY" bash egress-proxy/build.sh
    # build.sh does not read .env: pass the stacks dir so policy.wasm is compiled
    # into the stacks Box actually loads.
    info "building the carapa-box image and compiling OPA policies"
    CARAPA_BOX_DEPLOY_DIR="$BOX_DEPLOY" SANDBOX_STACKS_DIR="$STACKS_DIR" SECRETS_DIR="$SECRETS_DIR" \
        bash build.sh ${SCAN_ARGS[@]+"${SCAN_ARGS[@]}"}
fi
info "starting carapa-box from $BOX_DEPLOY"
(cd "$BOX_DEPLOY" && docker compose up -d)
if wait_http "http://127.0.0.1:${BOX_HOST_PORT}/health" 120; then
    ok "carapa-box healthy"
else
    fail "carapa-box did not become healthy in 120s."
    (cd "$BOX_DEPLOY" && docker compose logs --tail 40 2>&1) | sed 's/^/      /' || true
    persist_state; exit 1
fi
if bash "$SOURCE_DIR/.agent/skills/setup/scripts/check-controller.sh" --url "http://127.0.0.1:${BOX_HOST_PORT}" \
     --token-file "$SECRETS_DIR/carapa_box_api_token" --admin-token-file "$SECRETS_DIR/carapa_box_admin_token" >/dev/null 2>&1; then
    ok "controller authentication check passed"
else
    warn "controller smoke check failed: bash .agent/skills/setup/scripts/check-controller.sh --url http://127.0.0.1:${BOX_HOST_PORT} --token-file $SECRETS_DIR/carapa_box_api_token"
fi

# ── Step 10: Sandbox image + harnesses ───────────────────────────────────
if [[ "$IMAGES" == prebuilt ]]; then
    step "Install harnesses"   # the sandbox image was pulled in the previous step
else
    step "Build the sandbox image and install harnesses"
    ( cd "$STACKS_DIR/carapa-bot" && bash build.sh ${SCAN_ARGS[@]+"${SCAN_ARGS[@]}"} )
    ok "built $BOT_IMAGE"
fi
harness_py="$STACKS_DIR/carapa-bot/harness.py"
read -r -a wanted <<< "$HARNESSES"
missing=()
for h in ${wanted[@]+"${wanted[@]}"}; do
    python3 -c 'import json,sys; sys.exit(0 if sys.argv[2] in json.load(open(sys.argv[1])).get("harnesses", {}) else 1)' \
        "$STACKS_DIR/carapa-bot/.harness/active/selection.json" "${h%%@*}" 2>/dev/null || missing+=("$h")
done
if [[ ${#wanted[@]} -eq 0 ]]; then
    [[ -f "$STACKS_DIR/carapa-bot/.harness/active/selection.json" ]] || python3 "$harness_py" install none
    warn "no harnesses selected — install one before agents can run: python3 $harness_py install codex"
elif [[ ${#missing[@]} -gt 0 ]]; then
    info "installing: ${missing[*]}"
    python3 "$harness_py" install "${missing[@]}"
    ok "harnesses installed: ${missing[*]}"
else
    ok "harnesses already installed: $HARNESSES"
fi
python3 "$harness_py" check
# The provider sign-in worker mounts the harness volume; point Box at it.
volume="$(python3 "$harness_py" status | python3 -c 'import json,sys; print(json.load(sys.stdin).get("volume") or "")')"
if [[ -n "$volume" && "$volume" != "$(get_env_var "$box_env" PROVIDER_LOGIN_HARNESS_VOLUME)" ]]; then
    set_env_var "$box_env" PROVIDER_LOGIN_HARNESS_VOLUME "$volume"
    info "recreating carapa-box to use harness volume $volume"
    (cd "$BOX_DEPLOY" && docker compose up -d carapa-box)
    wait_http "http://127.0.0.1:${BOX_HOST_PORT}/health" 90 || { fail "carapa-box did not come back in 90s."; persist_state; exit 1; }
fi
persist_state

# ── Summary ──────────────────────────────────────────────────────────────
echo
if [[ ${#WARNINGS[@]} -gt 0 ]]; then
    echo "${c_yellow}${c_bold}CarapaBox is up with ${#WARNINGS[@]} warning(s):${c_reset}"
    for w in "${WARNINGS[@]}"; do echo "    ${c_yellow}!${c_reset} $w"; done
else
    echo "${c_green}${c_bold}CarapaBox is up.${c_reset}"
fi
cat <<EOF

  Box API    : http://localhost:${BOX_HOST_PORT}   (token: ${SECRETS_DIR}/carapa_box_api_token)
  Admin      : ${SECRETS_DIR}/carapa_box_admin_token
  Deploy dir : ${DEPLOY_DIR}   (operator-only; never mount it into a sandbox)
  Stacks dir : ${STACKS_DIR}
  Manage     : (cd ${BOX_DEPLOY} && docker compose logs -f | down | up -d)
  Uninstall  : bash ${SOURCE_DIR}/.agent/skills/setup/scripts/uninstall.sh --help

  Next: connect CarapaBoard (or any MCP client) to the Box API with the API
  token, and add provider credentials as files in ${SECRETS_DIR} or via
  provider accounts (docs/provider-accounts.md).
EOF
