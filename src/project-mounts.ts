import path from "node:path";
import fsp from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { parse as parseYaml } from "yaml";
import { isValidIngressIdentifier } from "./ingress.js";
import { getStateDir } from "./installation-paths.js";
import { PROJECT_MOUNTS_ROOT } from "./security.js";

/** A project mount whose source was validated and pinned as a volume subpath. */
export interface PinnedProjectMount {
    name: string;
    /** Per-base bind volume (see pinMountSource). */
    volume: string;
    subpath: string;
}

const GROUP_TARGET = "/workspace/group";

/**
 * Generated Compose file holding one read-only volume-subpath mount per
 * project. It lives in the box state directory: the agent container never
 * mounts it, the stacks directory is read-only to the box, and the name keeps
 * the `docker-compose.override.` prefix out of reach of a caller COMPOSE_FILE.
 * Undefined for a name that is not a plain Compose project identifier.
 */
export function projectMountsComposePath(projectName: string): string | undefined {
    if (!isValidIngressIdentifier(projectName)) return undefined;
    return path.join(getStateDir(), "project-mounts", `${projectName}.yml`);
}

/** Services of the given Compose files that mount the group directory: the agent sandbox. */
async function groupMountServices(stackDir: string, composeFileEnv: string | undefined): Promise<string[]> {
    const services = new Set<string>();
    for (const file of (composeFileEnv || "docker-compose.yml").split(":")) {
        const model = parseYaml(await fsp.readFile(path.join(stackDir, file), "utf8")) as
            { services?: Record<string, { volumes?: unknown } | null> } | null;
        for (const [service, config] of Object.entries(model?.services ?? {})) {
            const volumes = Array.isArray(config?.volumes) ? config.volumes : [];
            const mountsGroup = volumes.some((volume: unknown) => typeof volume === "string"
                ? volume.split(":")[1] === GROUP_TARGET
                : (volume as { target?: unknown } | null)?.target === GROUP_TARGET);
            if (mountsGroup) services.add(service);
        }
    }
    return [...services];
}

/**
 * Rewrite (or remove) the generated project mounts for one start. An empty
 * list deletes the file, so a start without the key drops every project mount.
 */
export async function writeProjectMountsCompose(
    stackDir: string,
    projectName: string,
    composeFileEnv: string | undefined,
    mounts: PinnedProjectMount[],
): Promise<void> {
    const file = projectMountsComposePath(projectName);
    if (mounts.length === 0) {
        if (file) await fsp.rm(file, { force: true });
        return;
    }
    if (!file) throw new Error(`Cannot attach project mounts: invalid project name "${projectName}"`);
    if (file.includes(":")) throw new Error(`Project mounts file path contains ":": ${file}`);
    const services = await groupMountServices(stackDir, composeFileEnv);
    if (services.length === 0) {
        throw new Error(`Cannot attach project mounts: no service of the stack mounts ${GROUP_TARGET}`);
    }
    const volumes = mounts.map((mount) => ({
        type: "volume",
        source: mount.volume,
        target: `${PROJECT_MOUNTS_ROOT}/${mount.name}`,
        read_only: true,
        volume: { nocopy: true, subpath: mount.subpath },
    }));
    const model = {
        services: Object.fromEntries(services.map((service) => [service, { volumes }])),
        volumes: Object.fromEntries(mounts.map((mount) => [mount.volume, { external: true, name: mount.volume }])),
    };
    // JSON is valid YAML. Compose interpolates "$" in every file it loads.
    const text = JSON.stringify(model, null, 2).replace(/\$/g, () => "$$");
    await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${randomUUID()}.tmp`;
    await fsp.writeFile(temporary, text, { mode: 0o600 });
    await fsp.rename(temporary, file);
}
