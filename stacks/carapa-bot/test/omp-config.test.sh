#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
test_home=$(mktemp -d)
trap 'rm -rf "$test_home"' EXIT

run_entrypoint() {
  HOME="$test_home" \
  OMP_MODELS_TEMPLATE="$root/omp-models.json" \
  OMP_SETTINGS_TEMPLATE="$root/omp-settings.json" \
  OMP_LSP_TEMPLATE="$root/omp-lsp.json" \
  CARAPA_SKIP_LOCAL_RESPONDER=1 \
    bash "$root/entrypoint.sh" /bin/true
}

run_entrypoint

models="$test_home/.omp/agent/models.yml"
settings="$test_home/.omp/agent/config.yml"
lsp="$test_home/.omp/agent/lsp.json"
jq -e '.providers["carapa-llama"].baseUrl == "http://llama-proxy:8881/v1"' "$models" >/dev/null
jq -e '.providers["carapa-codex"].baseUrl == "http://api-relay:8080/codex"' "$models" >/dev/null
jq -e '.startup.setupWizard == false' "$settings" >/dev/null
jq -e '.enabledModels | index("carapa-llama/qwen3.8") != null' "$settings" >/dev/null
jq -e '.servers["typescript-native"].command == "tsc"' "$lsp" >/dev/null
jq -e '.servers.clangd.fileTypes | index(".cu") != null and index(".cuh") != null' "$lsp" >/dev/null

jq '.providers.custom = {baseUrl:"http://custom.invalid/v1",api:"openai-completions",auth:"none",models:[]}' \
  "$models" > "$models.tmp"
mv "$models.tmp" "$models"
jq '.theme = {dark:"custom"}' "$settings" > "$settings.tmp"
mv "$settings.tmp" "$settings"
jq '.idleTimeoutMs = 300000 | .servers.custom = {command:"custom-lsp",fileTypes:[".custom"],rootMarkers:[".git"]}' \
  "$lsp" > "$lsp.tmp"
mv "$lsp.tmp" "$lsp"

run_entrypoint

jq -e '.providers.custom.baseUrl == "http://custom.invalid/v1"' "$models" >/dev/null
jq -e '.providers["carapa-codex"].models | length == 6' "$models" >/dev/null
jq -e '.theme.dark == "custom" and .startup.setupWizard == false' "$settings" >/dev/null
jq -e '.idleTimeoutMs == 300000 and .servers.custom.command == "custom-lsp"' "$lsp" >/dev/null
jq -e '.servers["typescript-native"].args == ["--lsp", "--stdio"]' "$lsp" >/dev/null

# Invalid OMP templates must warn and continue, leaving existing files untouched.
omp_dir="$test_home/.omp/agent"
bad_omp_models="$test_home/bad-omp-models.json"
bad_omp_settings="$test_home/bad-omp-settings.json"
bad_omp_lsp="$test_home/bad-omp-lsp.json"
printf '{"providers": {\n' > "$bad_omp_models"
printf '{"startup":\n' > "$bad_omp_settings"
printf '{"servers": {\n' > "$bad_omp_lsp"
cp "$models" "$test_home/omp-models-before.yml"
cp "$settings" "$test_home/omp-settings-before.yml"
cp "$lsp" "$test_home/omp-lsp-before.json"
omp_err="$test_home/omp-template-err.log"
HOME="$test_home" \
PI_MODELS_TEMPLATE=/nonexistent \
PRIME_AGENT_MODELS_TEMPLATE=/nonexistent \
PRIME_AGENT_SETTINGS_TEMPLATE=/nonexistent \
OMP_MODELS_TEMPLATE="$bad_omp_models" \
OMP_SETTINGS_TEMPLATE="$bad_omp_settings" \
OMP_LSP_TEMPLATE="$bad_omp_lsp" \
CARAPA_SKIP_LOCAL_RESPONDER=1 \
  bash "$root/entrypoint.sh" /bin/true 2>"$omp_err"
grep -F "WARNING:" "$omp_err" | grep -Fq "$bad_omp_models"
grep -F "WARNING:" "$omp_err" | grep -Fq "$bad_omp_settings"
grep -F "WARNING:" "$omp_err" | grep -Fq "$bad_omp_lsp"
cmp -s "$test_home/omp-models-before.yml" "$models"
cmp -s "$test_home/omp-settings-before.yml" "$settings"
cmp -s "$test_home/omp-lsp-before.json" "$lsp"
[ -z "$(compgen -G "${omp_dir}/.models.yml.tmp.*" || true)" ]
[ -z "$(compgen -G "${omp_dir}/.config.yml.tmp.*" || true)" ]
[ -z "$(compgen -G "${omp_dir}/.lsp.json.tmp.*" || true)" ]

# Failed OMP merges (valid templates, existing targets that pass jq -e but fail jq -s)
# must warn, remove temp files, and leave existing targets byte-identical.
printf '1\n{"providers":{}}\n' > "$models"
printf '1\n{}\n' > "$settings"
printf '1\n{"servers":{}}\n' > "$lsp"
cp "$models" "$test_home/omp-models-merge-before.yml"
cp "$settings" "$test_home/omp-settings-merge-before.yml"
cp "$lsp" "$test_home/omp-lsp-merge-before.json"
omp_merge_err="$test_home/omp-merge-err.log"
HOME="$test_home" \
PI_MODELS_TEMPLATE=/nonexistent \
PRIME_AGENT_MODELS_TEMPLATE=/nonexistent \
PRIME_AGENT_SETTINGS_TEMPLATE=/nonexistent \
OMP_MODELS_TEMPLATE="$root/omp-models.json" \
OMP_SETTINGS_TEMPLATE="$root/omp-settings.json" \
OMP_LSP_TEMPLATE="$root/omp-lsp.json" \
CARAPA_SKIP_LOCAL_RESPONDER=1 \
  bash "$root/entrypoint.sh" /bin/true 2>"$omp_merge_err"
grep -F "WARNING:" "$omp_merge_err" | grep -Fq "$root/omp-models.json"
grep -F "WARNING:" "$omp_merge_err" | grep -Fq "$root/omp-settings.json"
grep -F "WARNING:" "$omp_merge_err" | grep -Fq "$root/omp-lsp.json"
cmp -s "$test_home/omp-models-merge-before.yml" "$models"
cmp -s "$test_home/omp-settings-merge-before.yml" "$settings"
cmp -s "$test_home/omp-lsp-merge-before.json" "$lsp"
[ -z "$(compgen -G "${omp_dir}/.models.yml.tmp.*" || true)" ]
[ -z "$(compgen -G "${omp_dir}/.config.yml.tmp.*" || true)" ]
[ -z "$(compgen -G "${omp_dir}/.lsp.json.tmp.*" || true)" ]

printf 'OMP managed configuration tests passed\n'
