import { test, expect, spyOn } from 'bun:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { appNginxRoutePresent, checkAppNginxHostname, refreshAppNginxRoute, registerNginxProxyRoute, renderRoute, setAppNginxRoute } from './nginx-proxy.js';
import { controlAppPublication, projectPublishedHostnames, reconcileAppPublicationRoutes } from './app-publications.js';
import { logger } from './logger.js';

test('app HTTPS routing prevents hostname takeover, rolls back reload failures and removes only its own route', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'carapa-app-route-'));
    const previous = {
        ENABLE_NGINX_PROXY: process.env.ENABLE_NGINX_PROXY,
        NGINX_PROXY_DIR: process.env.NGINX_PROXY_DIR,
    };
    Object.assign(process.env, {
        ENABLE_NGINX_PROXY: 'true',
        NGINX_PROXY_DIR: dir,
    });
    const reload = async () => {};
    try {
        await fs.writeFile(
            path.join(dir, 'existing.conf'),
            'server { server_name existing.ex.test; }',
        );
        await expect(
            setAppNginxRoute(
                'demo',
                'app',
                { hostname: 'existing.ex.test', port: 22000 },
                reload,
            ),
        ).rejects.toThrow('already assigned');
        await expect(
            setAppNginxRoute(
                'demo',
                'app',
                { hostname: 'bad; include /secrets;', port: 22000 },
                reload,
            ),
        ).rejects.toThrow('valid hostname');
        await setAppNginxRoute(
            'demo',
            'app',
            { hostname: 'app.ex.test', port: 22000 },
            reload,
        );
        const file = path.join(
            dir,
            (await fs.readdir(dir)).find((name) => name.startsWith('app-'))!,
        );
        const original = await fs.readFile(file, 'utf8');
        expect(original).toContain('server_name app.ex.test;');
        expect(original).toContain(':22000;');
        await expect(
            setAppNginxRoute(
                'demo',
                'app',
                { hostname: 'new.ex.test', port: 22001 },
                async () => {
                    throw new Error('reload failed');
                },
            ),
        ).rejects.toThrow('reload failed');
        expect(await fs.readFile(file, 'utf8')).toBe(original);
        await expect(
            setAppNginxRoute('demo', 'app', undefined, async () => {
                throw new Error('reload failed');
            }),
        ).rejects.toThrow('reload failed');
        await expect(
            setAppNginxRoute('demo', 'app', undefined, async () => {
                throw new Error('reload still failed');
            }),
        ).rejects.toThrow('reload still failed');
        await setAppNginxRoute('demo', 'app', undefined, reload);
        expect(await fs.readdir(dir)).toEqual(['existing.conf']);
    } finally {
        for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        await fs.rm(dir, { recursive: true, force: true });
    }
});

const ENV_KEYS = ['ENABLE_NGINX_PROXY', 'NGINX_PROXY_DIR', 'NGINX_PROXY_DOMAIN', 'NGINX_PROXY_DOMAIN2'];

async function withProxyDir(run: (dir: string) => Promise<void>): Promise<void> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'carapa-app-route-'));
    const previous = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
    Object.assign(process.env, {
        ENABLE_NGINX_PROXY: 'true',
        NGINX_PROXY_DIR: dir,
        NGINX_PROXY_DOMAIN: 'ex.test',
        NGINX_PROXY_DOMAIN2: 'b.lin',
    });
    try {
        await run(dir);
    } finally {
        for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        await fs.rm(dir, { recursive: true, force: true });
    }
}

const execCompose = async () => ({ code: 0, stdout: '0.0.0.0:23000\n', stderr: '' });
const squatter = 'server {\n    server_name victim.ex.test;\n}\n';

test('app route cannot claim another project default hostname on any configured domain', async () => {
    await withProxyDir(async (dir) => {
        const reload = async () => {};
        for (const hostname of ['victim.ex.test', 'victim.b.lin']) {
            await expect(
                setAppNginxRoute('demo', 'app', { hostname, port: 22000 }, reload),
            ).rejects.toThrow('reserved');
        }
        expect(await fs.readdir(dir)).toEqual([]);
        // Multi-label hosts under a project domain and the caller's own label stay allowed.
        await setAppNginxRoute('demo', 'app', { hostname: 'x.victim.ex.test', port: 22000 }, reload);
        const own = createHash('sha256').update(JSON.stringify(['demo', 'own'])).digest('hex').slice(0, 16);
        await setAppNginxRoute('demo', 'own', { hostname: `app-${own}.ex.test`, port: 22001 }, reload);
        await expect(
            setAppNginxRoute('other', 'own', { hostname: `app-${own}.ex.test`, port: 22001 }, reload),
        ).rejects.toThrow('reserved');
        // The publishing project's own default hostname and admin aliases are allowed; others' are not.
        await setAppNginxRoute('victim', 'app', { hostname: 'victim.ex.test', port: 22002, ownHostnames: ['victim.ex.test', 'Blog.Ex.Test.'] }, reload);
        await setAppNginxRoute('victim', 'blog', { hostname: 'blog.ex.test', port: 22003, ownHostnames: ['victim.ex.test', 'Blog.Ex.Test.'] }, reload);
        await expect(
            setAppNginxRoute('demo', 'app', { hostname: 'victim.b.lin', port: 22000, ownHostnames: ['demo.b.lin'] }, reload),
        ).rejects.toThrow('reserved');
    });
});

test('registering a project removes app routes squatting its hostnames', async () => {
    await withProxyDir(async (dir) => {
        const stackDir = path.join(dir, 'stack-victim');
        await fs.mkdir(stackDir);
        const squat = path.join(dir, 'app-squat.carapa.conf');
        const unrelated = path.join(dir, 'app-other.carapa.conf');
        await fs.writeFile(squat, squatter);
        await fs.writeFile(unrelated, 'server { server_name other.ex.test; }');
        let reloads = 0;
        const url = await registerNginxProxyRoute(
            stackDir, 'victim', execCompose, undefined, async () => { reloads++; },
        );
        expect(url).toContain('victim.ex.test');
        expect(reloads).toBe(1);
        expect((await fs.readdir(dir)).sort()).toEqual(
            ['app-other.carapa.conf', 'stack-victim', 'victim.carapa.conf'],
        );
        expect(await fs.readFile(path.join(dir, 'victim.carapa.conf'), 'utf8')).toContain('victim.ex.test');
    });
});

test('failed reload restores evicted app routes', async () => {
    await withProxyDir(async (dir) => {
        const stackDir = path.join(dir, 'stack-victim');
        await fs.mkdir(stackDir);
        const squat = path.join(dir, 'app-squat.carapa.conf');
        await fs.writeFile(squat, squatter);
        const presentAtReload: boolean[] = [];
        await expect(
            registerNginxProxyRoute(stackDir, 'victim', execCompose, undefined, async () => {
                presentAtReload.push(await fs.access(squat).then(() => true, () => false));
                throw new Error('reload failed');
            }),
        ).rejects.toThrow('reload failed');
        // Evicted before the first reload, restored before the retry reload.
        expect(presentAtReload).toEqual([false, true]);
        expect(await fs.readFile(squat, 'utf8')).toBe(squatter);
        expect((await fs.readdir(dir)).sort()).toEqual(['app-squat.carapa.conf', 'stack-victim']);
    });
});

test('status reports routeMissing instead of a ready URL once a project evicted the app hostname route', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'carapa-app-status-'));
    const settings = { NGINX_PROXY_DOMAIN: 'ex.test', INGRESS_PUBLIC_HOST: '192.168.1.10', INGRESS_STATE_HOST_DIR: '/private/ingress', INGRESS_HTTP_ALLOW_CIDRS: '172.19.0.2/32', INGRESS_SSH_ALLOW_CIDRS: '192.168.1.0/24' };
    const previous = Object.fromEntries(Object.keys(settings).map((key) => [key, process.env[key]]));
    Object.assign(process.env, settings);
    try {
        await fs.mkdir(path.join(directory, 'compose'));
        await fs.mkdir(path.join(directory, 'targets'));
        await fs.writeFile(path.join(directory, 'compose', 'demo.json'), JSON.stringify({ services: { agent: {} } }));
        await fs.writeFile(path.join(directory, 'targets', 'demo.json'), '[]');
        let routePresent = true;
        const deps = {
            directory,
            enabled: () => true,
            proxyEnabled: () => true,
            requireSandbox: async () => {},
            reserve: async () => 22000,
            wait: async () => {},
            endpoints: async () => [{ kind: 'http', service: 'agent', targetPort: 3000, port: 22000 }],
            route: async () => {},
            checkHostname: async () => '',
            routePresent: async () => routePresent,
        } as unknown as Parameters<typeof controlAppPublication>[2]; // endpoints are partial ingress records
        await controlAppPublication('demo', { id: 'app', action: 'publish', service: 'agent', targetPort: 3000, hostname: 'shop.ex.test' }, deps);
        const present = await controlAppPublication('demo', { id: 'app', action: 'status' }, deps);
        expect(present).toMatchObject({ enabled: true, ready: true, url: 'https://shop.ex.test/' });
        expect(present).not.toHaveProperty('routeMissing');
        routePresent = false;
        const evicted = await controlAppPublication('demo', { id: 'app', action: 'status' }, deps);
        expect(evicted).toMatchObject({ enabled: true, ready: false, url: undefined, routeMissing: true, ingressUrl: present.ingressUrl });
        expect(evicted.message).toContain('unpublish and publish with another hostname');
    } finally {
        for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        await fs.rm(directory, { recursive: true, force: true });
    }
});

test('published hostnames list only names nginx routes to the project: its route and live enabled apps', async () => {
    await withProxyDir(async (dir) => {
        const settings = { ENABLE_INGRESS_PROXY: 'true', INGRESS_STATE_DIR: path.join(dir, 'ingress'), INGRESS_PUBLIC_HOST: '192.168.1.10', INGRESS_STATE_HOST_DIR: '/private/ingress', INGRESS_HTTP_ALLOW_CIDRS: '172.19.0.2/32', INGRESS_SSH_ALLOW_CIDRS: '192.168.1.0/24' };
        const previous = Object.fromEntries(Object.keys(settings).map((key) => [key, process.env[key]]));
        const reload = async () => {};
        // The project's own route is registered through published ports, before ingress is enabled.
        await fs.mkdir(path.join(dir, 'stack-demo'));
        await registerNginxProxyRoute(path.join(dir, 'stack-demo'), 'demo', execCompose, undefined, reload);
        Object.assign(process.env, settings);
        try {
            const directory = settings.INGRESS_STATE_DIR;
            await fs.mkdir(path.join(directory, 'compose'), { recursive: true });
            await fs.mkdir(path.join(directory, 'targets'));
            await fs.writeFile(path.join(directory, 'compose', 'demo.json'), JSON.stringify({ services: { agent: {} } }));
            await fs.writeFile(path.join(directory, 'targets', 'demo.json'), '[]');
            let port = 22000;
            const deps = {
                directory,
                enabled: () => true,
                proxyEnabled: () => true,
                requireSandbox: async () => {},
                reserve: async () => port++,
                wait: async () => {},
                endpoints: async () => [],
                route: (project: string, id: string, target?: { hostname: string; port: number }) => setAppNginxRoute(project, id, target, reload),
                checkHostname: checkAppNginxHostname,
                routePresent: appNginxRoutePresent,
            } as unknown as Parameters<typeof controlAppPublication>[2];
            const publish = (id: string, targetPort: number, hostname: string) =>
                controlAppPublication('demo', { id, action: 'publish', service: 'agent', targetPort, hostname }, deps);
            await publish('shop', 3000, 'shop.demo.ex.test');
            await publish('old', 3001, 'old.demo.ex.test');
            await publish('evicted', 3002, 'gone.demo.ex.test');
            await controlAppPublication('demo', { id: 'old', action: 'unpublish' }, deps);
            // Publication still enabled, but its route was removed (as a claiming project does).
            await setAppNginxRoute('demo', 'evicted', undefined, reload);

            expect(await projectPublishedHostnames('demo')).toEqual(['demo.b.lin', 'demo.ex.test', 'shop.demo.ex.test']);
            expect(await projectPublishedHostnames('other')).toEqual([]);
        } finally {
            for (const [key, value] of Object.entries(previous)) {
                if (value === undefined) delete process.env[key];
                else process.env[key] = value;
            }
        }
    });
});

test('re-publishing an app keeps its own earlier reserved hostname while enabled or unpublished, without opening it to other ids, projects, or taken routes', async () => {
    await withProxyDir(async (dir) => {
        const directory = path.join(dir, 'ingress');
        const settings: Record<string, string | undefined> = {
            NGINX_PROXY_DOMAIN: 'ex.test',
            NGINX_PROXY_DOMAIN2: undefined,
            INGRESS_PUBLIC_HOST: '192.168.1.10',
            INGRESS_STATE_HOST_DIR: '/private/ingress',
            INGRESS_HTTP_ALLOW_CIDRS: '172.19.0.2/32',
            INGRESS_SSH_ALLOW_CIDRS: '192.168.1.0/24',
        };
        const previous = Object.fromEntries(Object.keys(settings).map((key) => [key, process.env[key]]));
        for (const [key, value] of Object.entries(settings)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        try {
            await fs.mkdir(path.join(directory, 'compose'), { recursive: true });
            await fs.mkdir(path.join(directory, 'targets'), { recursive: true });
            await fs.mkdir(path.join(directory, 'publications', 'www-site'), { recursive: true });
            for (const project of ['www-site', 'other-project']) {
                await fs.writeFile(path.join(directory, 'compose', `${project}.json`), JSON.stringify({ services: { agent: {} } }));
                await fs.writeFile(path.join(directory, 'targets', `${project}.json`), '[]');
            }
            // Pre-existing publication stored before the reserved-label check existed.
            await fs.writeFile(
                path.join(directory, 'publications', 'www-site', 'app.json'),
                JSON.stringify({ id: 'app', enabled: true, service: 'agent', targetPort: 3000, port: 22000, hostname: 'legacy.ex.test' }),
            );
            const appIdentity = createHash('sha256').update(JSON.stringify(['www-site', 'app'])).digest('hex');
            const appConf = path.join(dir, `app-${appIdentity}.carapa.conf`);
            await fs.writeFile(appConf, '# Generated app route by CarapaBox. Do not edit.\n' + renderRoute(['legacy.ex.test'], 22000));

            let reloads = 0;
            const reload = async () => { reloads++; };
            const deps: Parameters<typeof controlAppPublication>[2] = {
                directory,
                enabled: () => true,
                proxyEnabled: () => true,
                requireSandbox: async () => {},
                reserve: async () => 22000,
                wait: async () => {},
                endpoints: async () => [],
                route: (project, id, target) => setAppNginxRoute(project, id, target, reload),
                checkHostname: checkAppNginxHostname,
                routePresent: appNginxRoutePresent,
            };

            // 1. Re-publishing while enabled ("Update publication") keeps its own earlier hostname.
            const updated = await controlAppPublication('www-site', {
                id: 'app',
                action: 'publish',
                service: 'agent',
                targetPort: 3000,
                hostname: 'legacy.ex.test',
                ownHostnames: ['www-site.ex.test'],
            }, deps);
            expect(updated).toMatchObject({ enabled: true, hostname: 'legacy.ex.test', url: 'https://legacy.ex.test/' });

            // 2. A different publication id or another project cannot claim that hostname.
            await expect(controlAppPublication('www-site', {
                id: 'other-id',
                action: 'publish',
                service: 'agent',
                targetPort: 3001,
                hostname: 'legacy.ex.test',
                ownHostnames: ['www-site.ex.test'],
            }, deps)).rejects.toThrow('reserved');
            await expect(controlAppPublication('other-project', {
                id: 'app',
                action: 'publish',
                service: 'agent',
                targetPort: 3000,
                hostname: 'legacy.ex.test',
                ownHostnames: ['other-project.ex.test'],
            }, deps)).rejects.toThrow('reserved');

            // 3. Unpublish preserves stored hostname so re-publishing with it succeeds.
            await controlAppPublication('www-site', { id: 'app', action: 'unpublish' }, deps);
            expect(await appNginxRoutePresent('www-site', 'app')).toBe(false);
            const republished = await controlAppPublication('www-site', {
                id: 'app',
                action: 'publish',
                service: 'agent',
                targetPort: 3000,
                hostname: 'legacy.ex.test',
                ownHostnames: ['www-site.ex.test'],
            }, deps);
            expect(republished).toMatchObject({ enabled: true, hostname: 'legacy.ex.test', url: 'https://legacy.ex.test/' });
            expect(reloads).toBeGreaterThanOrEqual(2);
            expect(await fs.readFile(appConf, 'utf8')).toContain('server_name legacy.ex.test;');

            // 4. If another route takes the name while unpublished, re-publishing is still refused.
            await controlAppPublication('www-site', { id: 'app', action: 'unpublish' }, deps);
            await fs.writeFile(path.join(dir, 'legacy.carapa.conf'), 'server {\n    server_name legacy.ex.test;\n}\n');
            await expect(controlAppPublication('www-site', {
                id: 'app',
                action: 'publish',
                service: 'agent',
                targetPort: 3000,
                hostname: 'legacy.ex.test',
                ownHostnames: ['www-site.ex.test'],
            }, deps)).rejects.toThrow('already assigned');
        } finally {
            for (const [key, value] of Object.entries(previous)) {
                if (value === undefined) delete process.env[key];
                else process.env[key] = value;
            }
        }
    });
});

test('reconciling app publication routes refreshes enabled routes with bridge directives, skips unchanged/disabled/evicted ones, and isolates failures', async () => {
    await withProxyDir(async (dir) => {
        const directory = path.join(dir, 'ingress');
        const previousBridge = process.env.NGINX_PROXY_APP_BRIDGE_ORIGIN;
        const previousDomain = process.env.NGINX_PROXY_DOMAIN;
        const warn = spyOn(logger, 'warn').mockImplementation(() => logger);
        try {
            process.env.NGINX_PROXY_DOMAIN = 'ex.test';
            delete process.env.NGINX_PROXY_APP_BRIDGE_ORIGIN;
            const pubDir = path.join(directory, 'publications', 'www-site');
            await fs.mkdir(pubDir, { recursive: true });
            await fs.writeFile(
                path.join(pubDir, 'app.json'),
                JSON.stringify({ id: 'app', enabled: true, service: 'agent', targetPort: 3000, port: 22000, hostname: 'legacy.ex.test' }),
            );
            await fs.writeFile(
                path.join(pubDir, 'disabled.json'),
                JSON.stringify({ id: 'disabled', enabled: false, service: 'agent', targetPort: 3001, port: 22001, hostname: 'old.ex.test' }),
            );
            await fs.writeFile(
                path.join(pubDir, 'no-host.json'),
                JSON.stringify({ id: 'no-host', enabled: true, service: 'agent', targetPort: 3002, port: 22002 }),
            );
            await fs.writeFile(
                path.join(pubDir, 'evicted.json'),
                JSON.stringify({ id: 'evicted', enabled: true, service: 'agent', targetPort: 3003, port: 22003, hostname: 'taken.ex.test' }),
            );
            await fs.writeFile(path.join(pubDir, 'corrupt.json'), '{not-json');

            const appIdentity = createHash('sha256').update(JSON.stringify(['www-site', 'app'])).digest('hex');
            const appConf = path.join(dir, `app-${appIdentity}.carapa.conf`);
            const baseline = '# Generated app route by CarapaBox. Do not edit.\n' + renderRoute(['legacy.ex.test'], 22000);
            await fs.writeFile(appConf, baseline);
            await fs.writeFile(path.join(dir, 'taken.carapa.conf'), 'server {\n    server_name taken.ex.test;\n}\n');

            let reloads = 0;
            const deps = {
                directory,
                enabled: () => true,
                proxyEnabled: () => true,
                refreshRoute: (project: string, id: string, target: { hostname: string; port: number }) =>
                    refreshAppNginxRoute(project, id, target, async () => { reloads++; }),
            };

            // With bridge origin unset, the matching file is untouched and nginx is not reloaded.
            await reconcileAppPublicationRoutes(deps);
            expect(reloads).toBe(0);
            expect(await fs.readFile(appConf, 'utf8')).toBe(baseline);
            expect((await fs.readdir(dir)).filter((name) => name.endsWith('.conf')).sort()).toEqual([
                `app-${appIdentity}.carapa.conf`,
                'taken.carapa.conf',
            ]);
            expect(warn).toHaveBeenCalledTimes(1);

            // With a valid bridge origin, the enabled route is rewritten once and disabled/no-host/evicted get no file.
            process.env.NGINX_PROXY_APP_BRIDGE_ORIGIN = 'https://board.example.com';
            await reconcileAppPublicationRoutes(deps);
            expect(reloads).toBe(1);
            const updated = await fs.readFile(appConf, 'utf8');
            expect(updated).toContain('proxy_set_header Accept-Encoding "";');
            expect(updated).toContain("sub_filter '</body>' '<script src=\"https://board.example.com/app-bridge.js\"></script></body>';");
            expect((await fs.readdir(dir)).filter((name) => name.endsWith('.conf')).sort()).toEqual([
                `app-${appIdentity}.carapa.conf`,
                'taken.carapa.conf',
            ]);

            // A second pass with identical content does not rewrite or reload nginx.
            await reconcileAppPublicationRoutes(deps);
            expect(reloads).toBe(1);
        } finally {
            warn.mockRestore();
            if (previousBridge === undefined) delete process.env.NGINX_PROXY_APP_BRIDGE_ORIGIN;
            else process.env.NGINX_PROXY_APP_BRIDGE_ORIGIN = previousBridge;
            if (previousDomain === undefined) delete process.env.NGINX_PROXY_DOMAIN;
            else process.env.NGINX_PROXY_DOMAIN = previousDomain;
        }
    });
});

test('concurrent app route refresh and stack route eviction serialize so an evicted app route is never restored', async () => {
    await withProxyDir(async (dir) => {
        const previousBridge = process.env.NGINX_PROXY_APP_BRIDGE_ORIGIN;
        const stackDir = path.join(dir, 'stack-victim');
        await fs.mkdir(stackDir);
        const appIdentity = createHash('sha256').update(JSON.stringify(['demo', 'app'])).digest('hex');
        const appConf = path.join(dir, `app-${appIdentity}.carapa.conf`);
        try {
            // Case 1: refresh holds the route-dir lock (and fails/rolls back) while a concurrent
            // stack start wants to claim victim.ex.test. Without shared serialization, stack eviction
            // runs mid-refresh and refresh's rollback recreates app-*.carapa.conf alongside victim.carapa.conf.
            delete process.env.NGINX_PROXY_APP_BRIDGE_ORIGIN;
            const baseline = '# Generated app route by CarapaBox. Do not edit.\n' + renderRoute(['victim.ex.test'], 22000);
            await fs.writeFile(appConf, baseline);
            process.env.NGINX_PROXY_APP_BRIDGE_ORIGIN = 'https://board.example.com';

            let refreshEntered!: () => void;
            const refreshInReload = new Promise<void>((resolve) => { refreshEntered = resolve; });
            let releaseRefresh!: () => void;
            const refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve; });
            let refreshReloadCalls = 0;
            let registerReloadSawRefreshCalls = -1;

            const refreshPromise = refreshAppNginxRoute('demo', 'app', { hostname: 'victim.ex.test', port: 22000 }, async () => {
                refreshReloadCalls++;
                if (refreshReloadCalls === 1) {
                    refreshEntered();
                    await refreshGate;
                    throw new Error('transient reload failure');
                }
            }).catch((error: unknown) => error);

            await refreshInReload;
            const registerPromise = registerNginxProxyRoute(stackDir, 'victim', execCompose, undefined, async () => {
                registerReloadSawRefreshCalls = refreshReloadCalls;
            });
            // Let the event loop turn so an unserialized registerNginxProxyRoute would race ahead.
            await new Promise((resolve) => setTimeout(resolve, 15));
            expect(registerReloadSawRefreshCalls).toBe(-1);
            releaseRefresh();

            const refreshError = await refreshPromise;
            expect(refreshError).toBeInstanceOf(Error);
            await registerPromise;

            expect(registerReloadSawRefreshCalls).toBe(2);
            expect((await fs.readdir(dir)).filter((name) => name.endsWith('.conf')).sort()).toEqual(['victim.carapa.conf']);

            // Case 2: stack registration evicts the app route and pauses in reload while a concurrent
            // refresh starts; refresh must wait for registration and skip writing the evicted route.
            await fs.rm(path.join(dir, 'victim.carapa.conf'));
            await fs.writeFile(appConf, baseline);

            let registerEntered!: () => void;
            const registerInReload = new Promise<void>((resolve) => { registerEntered = resolve; });
            let releaseRegister!: () => void;
            const registerGate = new Promise<void>((resolve) => { releaseRegister = resolve; });

            const registerSecond = registerNginxProxyRoute(stackDir, 'victim', execCompose, undefined, async () => {
                registerEntered();
                await registerGate;
            });
            await registerInReload;

            let secondRefreshReloads = 0;
            const refreshSecond = refreshAppNginxRoute('demo', 'app', { hostname: 'victim.ex.test', port: 22000 }, async () => {
                secondRefreshReloads++;
            });
            await new Promise((resolve) => setTimeout(resolve, 15));
            releaseRegister();

            await Promise.all([registerSecond, refreshSecond]);
            expect(secondRefreshReloads).toBe(0);
            expect((await fs.readdir(dir)).filter((name) => name.endsWith('.conf')).sort()).toEqual(['victim.carapa.conf']);
        } finally {
            if (previousBridge === undefined) delete process.env.NGINX_PROXY_APP_BRIDGE_ORIGIN;
            else process.env.NGINX_PROXY_APP_BRIDGE_ORIGIN = previousBridge;
        }
    });
});
