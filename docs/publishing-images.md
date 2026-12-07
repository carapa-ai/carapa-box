# Publishing CarapaBox Images

`scripts/publish-images.sh` tags the six locally built CarapaBox images for a Docker Hub namespace and, when `--push` is passed, pushes them. It builds nothing, never runs `docker login`, never writes inside the repository, and never modifies the local source images.

## Image mapping

`<box>` is read from `version` in `package.json`. `<bot>` is read from `stacks/carapa-bot/VERSION`.

| Local image | Published as | Built by |
| --- | --- | --- |
| `carapa-box:latest` | `<ns>/carapa-box:<box>` | `build.sh` |
| `carapa-box-opa:latest` | `<ns>/carapa-box-opa:<box>` | `build.sh` |
| `carapa/egress-proxy-squid:latest` | `<ns>/egress-proxy-squid:<box>` | `egress-proxy/build.sh` |
| `carapa/egress-proxy-api-relay:latest` | `<ns>/egress-proxy-api-relay:<box>` | `egress-proxy/build.sh` |
| `carapa/egress-proxy-llama-proxy:latest` | `<ns>/egress-proxy-llama-proxy:<box>` | `egress-proxy/build.sh` |
| `carapa-bot:<bot>` | `<ns>/carapa-bot:<bot>` | `stacks/carapa-bot/build.sh` |

With `--latest`, the five images other than `carapa-bot` are also tagged and pushed as `:latest`. `carapa-bot` never gets `:latest` (`stacks/carapa-bot/harness.py` requires an explicit version or digest).

## Release procedure

1. **Check out the release tag** so the local images match the tagged source:

   ```bash
   git checkout v0.1.0
   ```

2. **Log in to `dhi.io` and run the three build scripts** (review each CVE scan report before publishing):

   ```bash
   docker login dhi.io
   bash build.sh
   sh egress-proxy/build.sh
   sh stacks/carapa-bot/build.sh
   ```

3. **Log in to Docker Hub** (the publish script never logs in):

   ```bash
   docker login
   ```

4. **Dry run** (default without `--push`): verifies all six local images exist and prints the local images, target references, and image architecture without tagging or pushing:

   ```bash
   bash scripts/publish-images.sh --namespace <namespace>
   ```

5. **Push** the versioned tags (add `--latest` if you also want to update `:latest` for the five non-`carapa-bot` images):

   ```bash
   bash scripts/publish-images.sh --namespace <namespace> --push
   # Optional: also update :latest for the 5 non-carapa-bot images
   bash scripts/publish-images.sh --namespace <namespace> --push --latest
   ```

   At the end of a successful push, the script prints each pushed reference together with its digest.

## Options

```text
scripts/publish-images.sh --namespace <ns> [--push] [--latest] [--force]
```

- `--namespace <ns>` (required, no default): target registry namespace; must match `[a-z0-9][a-z0-9_-]*`.
- `--push`: tag and push images. Omitting `--push` runs a dry run.
- `--latest`: additionally tag and push `:latest` for the five images other than `carapa-bot`.
- `--force`: skip the `docker manifest inspect` check that refuses to overwrite versioned tags that already exist in the registry.

## Installing published images

`bin/quick-install.sh --images prebuilt [--image-namespace <ns>]` (and CarapaBoard's quick installer with the same flags) installs from these images instead of building them. It derives every tag from the checkout it installs, so a tag must exist for that checkout's `package.json` version and its `stacks/carapa-bot/VERSION`; the installer checks all of them with `docker manifest inspect` before changing anything. It then pulls them, refuses an image whose platform differs from the Docker host, and:

- tags the controller, `carapa-box-opa` and egress images with their local names (`carapa-box:latest`, `carapa-box-opa:latest`, `carapa/egress-proxy-*:latest`), which the Compose files, the egress `before-start.sh` hook and Box itself expect;
- sets `CARAPA_BOT_IMAGE` in the carapa-bot stack `.env` to `<ns>/carapa-bot:<bot>`; `PROVIDER_LOGIN_IMAGE` (and CarapaBoard's `WEB_BROWSER_IMAGE`) follow it;
- compiles the OPA policies with the pulled `carapa-box-opa` image, the same compiler stage `build.sh` uses.

The default `--images build` keeps building from source and is what developers use.

## Base images and licensing

These images are built on free **Docker Hardened Images (DHI) community bases** (licensed under Apache-2.0) and are **not** official Docker images. CarapaBox and CarapaBot remain licensed under PolyForm Noncommercial 1.0.0.

- **Pulling published images** from Docker Hub requires **no `dhi.io` login**.
- **Building from source** locally still requires `docker login dhi.io` to fetch the DHI base images.

## Accepted limits

- **Single architecture:** the build scripts produce single-architecture images for the build machine, so `scripts/publish-images.sh` publishes single-architecture images. Multi-architecture publishing is not implemented yet.
- **Best-effort overwrite guard:** before pushing, `docker manifest inspect` probes the six versioned target references (not `:latest`, which is intentionally movable). This is a guard against re-pushing a release by accident, not a security control: any failing probe (missing tag, network error, or not logged in) counts as "tag does not exist".
- **No commit verification on local images:** the script cannot tell which Git commit a local image was built from; follow the release procedure above and build from a clean checkout of the release tag.
