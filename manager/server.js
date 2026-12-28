import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CONF_DIR, ensureDirs, STACK_HOST } from './lib/paths.js';
import { readEnvFile, updateEnvFile } from './lib/store.js';
import * as dockerctl from './lib/dockerctl.js';
import * as apps from './lib/apps.js';
import * as drive from './lib/drive.js';
import * as snapshots from './lib/snapshots.js';
import * as host from './lib/host.js';
import * as selfservice from './lib/selfservice.js';
import * as lifecycle from './lib/lifecycle.js';
import * as minecraft from './lib/minecraft.js';
import * as updates from './lib/updates.js';
import * as domain from './lib/domain.js';
import { jobs, requestContext } from './lib/jobs.js';
import {
    authConfigured,
    authRequired,
    clearCookie,
    hashPassword,
    passwordUnusable,
    isAuthenticated,
    issueSession,
    revokeSession,
    sessionCookie,
    sessionToken,
    verifyPassword,
} from './lib/auth.js';

// Identifies this manager process, and nothing more. The panel reads it on
// every status poll and reloads itself when it changes, so a tab left open
// overnight is never running the code of a build that has already been
// replaced -- after the panel updates itself, and after every restart while
// `dev.sh watch` is rebuilding it.
const BOOT_ID = crypto.randomUUID();

const PANEL_VERSION = (() => {
    try {
        return JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'package.json'), 'utf8')).version;
    } catch {
        return '1.0.0';
    }
})();

const PORT = Number(process.env.PORT || 8080);
const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');

const log = (...args) => console.log(new Date().toISOString(), ...args);

// ------------------------------------------------------------- http helpers --

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.png': 'image/png',
    // Served with the right type or the browser ignores the manifest entirely
    // and the panel is silently not installable.
    '.webmanifest': 'application/manifest+json; charset=utf-8',
    '.woff2': 'font/woff2',
    '.json': 'application/json; charset=utf-8',
};

function sendJson(res, status, body, headers = {}) {
    const payload = JSON.stringify(body);
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        ...headers,
    });
    res.end(payload);
}

const fail = (res, status, message, extra = {}) => sendJson(res, status, { error: message, ...extra });

async function readBody(req, limit = 512 * 1024) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
        size += chunk.length;
        if (size > limit) throw new Error('Request body too large.');
        chunks.push(chunk);
    }
    if (!chunks.length) return {};
    try {
        return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
        throw new Error('Request body is not valid JSON.');
    }
}

function serveStatic(req, res, urlPath) {
    const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
    const file = path.resolve(PUBLIC_DIR, rel);
    // Path traversal guard: the resolved file must stay inside PUBLIC_DIR.
    if (!file.startsWith(`${PUBLIC_DIR}${path.sep}`) && file !== path.join(PUBLIC_DIR, 'index.html')) {
        return fail(res, 403, 'Forbidden');
    }
    fs.readFile(file, (err, data) => {
        if (err) {
            // Unknown paths fall back to the single page app entry point.
            return fs.readFile(path.join(PUBLIC_DIR, 'index.html'), (err2, html) => {
                if (err2) return fail(res, 404, 'Not found');
                res.writeHead(200, { 'Content-Type': MIME['.html'] });
                res.end(html);
            });
        }
        res.writeHead(200, {
            'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
            'Cache-Control': 'no-cache',
            'X-Content-Type-Options': 'nosniff',
            'Referrer-Policy': 'same-origin',
        });
        res.end(data);
    });
}

function sse(req, res) {
    res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');
    const send = (event, data) => {
        if (res.writableEnded) return;
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    // A named event rather than a comment: the page cannot see comments, and
    // it needs something regular to tell a quiet stream from a dead one.
    const keepAlive = setInterval(() => !res.writableEnded && res.write('event: ping\ndata: 0\n\n'), 20_000);
    const close = () => clearInterval(keepAlive);
    req.on('close', close);
    res.on('close', close);
    return { send, onClose: (fn) => req.on('close', fn) };
}

// ------------------------------------------------------------------ helpers --

/** Where the panel's own port is published, which .env records. */
const managerBind = () => (readEnvFile().MANAGER_BIND || '0.0.0.0').trim();
const isLoopbackBind = () => ['127.0.0.1', '::1', 'localhost'].includes(managerBind());

/**
 * Notes when the server's image was fetched. It is pulled as a published
 * image, so there is no commit to record: only the date is kept.
 */
async function recordBuild(name) {
    apps.writeBuildRecord(name, { sha: null, ref: null, builtAt: new Date().toISOString() });
}

/*
 * Applies what is saved for one app, as it is when the job runs.
 *
 * The settings are read here, at the start of the job, and not handed in from
 * the request that queued it. A job can wait behind a forty-minute build, and
 * a copy taken at the click is a copy of the settings as they were then: it
 * was saved back at the end, undoing every change made to the other apps --
 * or to this one -- while it waited. What is saved now is what was asked for
 * last, so that is what is applied.
 */
async function applyAppConfig(name, onLine = () => {}) {
    const app = apps.APPS[name];
    const cfg = apps.loadAppsConfig();
    const settings = cfg[name];

    apps.writeAppsEnv(cfg);
    apps.renderAppsPortsOverride(cfg);

    if (!settings.enabled) {
        onLine(`${app.label} disabled - removing its containers.`);
        await dockerctl.compose(['rm', '-sf', ...app.services], { onLine, profile: app.profile, timeoutMs: 10 * 60_000 });
        return { enabled: false };
    }

    /*
     * Minecraft's settings are saved, not started. Applying them recreates the
     * container, which is a restart that puts everybody out of the game -- fine
     * when it is running and they asked, and wrong when it is off: changing the
     * difficulty is not a request to switch the server on. A stopped one picks
     * the new settings up when its switch next starts it, which recreates it.
     */
    if (!(await dockerctl.containerState(app.container)).running) {
        onLine('Saved. Minecraft is stopped, so it uses these the next time it starts.');
        return { enabled: true };
    }
    onLine('Restarting Minecraft with the new settings. Players are disconnected for about a minute.');
    await minecraft.syncConsoleBridge(settings.consoles, onLine);
    // Forced: the console bridge is a file in the world volume, not part of
    // the container's configuration, so switching only it on or off would
    // otherwise leave compose with nothing to recreate.
    await dockerctl.compose(['up', '-d', '--no-deps', '--force-recreate', ...app.services], {
        onLine,
        profile: app.profile,
        timeoutMs: 10 * 60_000,
    });
    onLine('Minecraft is starting with the new settings.');
    return { enabled: true };
}

// --------------------------------------------------------------- the routes --

const routes = [];
const route = (method, pattern, handler, { auth = true } = {}) =>
    routes.push({ method, pattern, handler, auth });

route('GET', /^\/healthz$/, async (req, res) => sendJson(res, 200, { ok: true }), { auth: false });

route(
    'GET',
    /^\/api\/session$/,
    async (req, res) =>
        sendJson(res, 200, {
            // `required` false means no password is set. The installer always
            // sets one, so this is the state of an install whose .env was edited
            // by hand -- the panel says so loudly rather than quietly allowing it.
            required: authRequired(),
            authenticated: !authRequired() || isAuthenticated(req),
            // A stored hash that cannot be verified would otherwise present as
            // "your password is wrong", forever.
            passwordUnusable: passwordUnusable(),
            panelVersion: PANEL_VERSION,
        }),
    { auth: false },
);

/*
 * Wrong passwords, counted.
 *
 * Half a second per wrong guess was the only brake, and a script that asks
 * twenty at a time does not notice half a second. So each
 * client gets five wrong guesses in fifteen minutes and is then told to wait,
 * and all clients together get a larger allowance, so that a guesser spread
 * over many addresses is slowed down too. The second limit can lock the owner
 * out for a quarter of an hour during an attack, which is the trade: an
 * attacker who can cause that is one who would otherwise be guessing freely.
 *
 * "Client" is the address the request came from.
 */
const LOGIN_WINDOW_MS = 15 * 60_000;
const LOGIN_PER_CLIENT = 5;
const LOGIN_GLOBAL = 50;
const loginFailures = new Map(); // client -> [timestamps]
let globalFailures = [];

const recent = (list, now = Date.now()) => list.filter((t) => now - t < LOGIN_WINDOW_MS);

const plainAddress = (a) => String(a ?? '').replace(/^::ffff:/, '');

async function clientId(req) {
    return plainAddress(req.socket.remoteAddress) || 'unknown';
}

function loginLimited(client) {
    const now = Date.now();
    globalFailures = recent(globalFailures, now);
    const mine = recent(loginFailures.get(client) ?? [], now);
    if (mine.length) loginFailures.set(client, mine);
    else loginFailures.delete(client);
    if (mine.length >= LOGIN_PER_CLIENT) {
        return { minutes: Math.ceil((LOGIN_WINDOW_MS - (now - mine[0])) / 60_000), everyone: false };
    }
    if (globalFailures.length >= LOGIN_GLOBAL) {
        return { minutes: Math.ceil((LOGIN_WINDOW_MS - (now - globalFailures[0])) / 60_000), everyone: true };
    }
    return null;
}

function recordLoginFailure(client) {
    const now = Date.now();
    const mine = [...recent(loginFailures.get(client) ?? [], now), now];
    loginFailures.set(client, mine);
    globalFailures = [...recent(globalFailures, now), now];
    // Bounded, so a flood from many addresses cannot grow this without end.
    if (loginFailures.size > 5000) loginFailures.delete(loginFailures.keys().next().value);
    // The address and the count, never what was typed.
    log(`login          : wrong password from ${client} (${mine.length} in the last 15 minutes, ${globalFailures.length} from everyone)`);
}

route(
    'POST',
    /^\/api\/login$/,
    async (req, res) => {
        const body = await readBody(req);
        if (!authRequired()) return sendJson(res, 200, { ok: true, required: false });
        const client = await clientId(req);
        const limited = loginLimited(client);
        if (limited) {
            const wait = `${limited.minutes} minute${limited.minutes === 1 ? '' : 's'}`;
            return fail(
                res,
                429,
                limited.everyone
                    ? `Too many wrong passwords have been tried on this panel recently, so signing in is paused for everyone. Try again in ${wait}.`
                    : `Too many wrong passwords from this device. Try again in ${wait}.`,
                { retryAfterMinutes: limited.minutes },
            );
        }
        if (!(await verifyPassword(String(body.password ?? '')))) {
            recordLoginFailure(client);
            // Constant-ish delay so the endpoint is not a fast password oracle.
            await new Promise((r) => setTimeout(r, 500));
            return fail(res, 401, 'Incorrect password.');
        }
        // A right password forgives this client's earlier typos.
        loginFailures.delete(client);
        const { token } = issueSession();
        const secure = (req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
        sendJson(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(token, { secure }) });
    },
    { auth: false },
);

// Ended here as well as in the browser, so a copy of the cookie stops working
// too. See revokeSession.
route(
    'POST',
    /^\/api\/logout$/,
    async (req, res) => {
        revokeSession(sessionToken(req));
        sendJson(res, 200, { ok: true }, { 'Set-Cookie': clearCookie() });
    },
    { auth: false },
);

// ----------------------------------------------------------------- overview --

/**
 * The machine, not the server: how much disk is left, what is running, how
 * long it has been up -- plus whatever job is in flight, which every screen
 * needs anyway.
 */
route('GET', /^\/api\/status$/, async (req, res) => {
    const [snapshot, services] = await Promise.all([host.snapshot(), lifecycle.statusAll()]);
    sendJson(res, 200, {
        host: snapshot,
        services,
        bootId: BOOT_ID,
        panelVersion: PANEL_VERSION,
        job: jobs.snapshot(),
    });
});

route('GET', /^\/api\/host$/, async (req, res) => sendJson(res, 200, await host.snapshot()));

// --------------------------------------------------------------------- logs --

const containerFor = (url) => {
    const wanted = url.searchParams.get('container');
    return dockerctl.STACK_CONTAINERS.find((c) => c.key === wanted)?.name ?? dockerctl.MANAGER_CONTAINER;
};

route('GET', /^\/api\/logs$/, async (req, res, match, url) => {
    const tail = Math.min(Number(url.searchParams.get('tail')) || 300, 5000);
    sendJson(res, 200, { text: await dockerctl.logs(containerFor(url), tail) });
});

route('GET', /^\/api\/logs\/stream$/, async (req, res, match, url) => {
    const { send, onClose } = sse(req, res);
    const stop = dockerctl.streamLogs(containerFor(url), (line) => send('line', { line }));
    onClose(stop);
});

route('GET', /^\/api\/logs\/containers$/, async (req, res) => {
    const rows = await Promise.all(
        dockerctl.STACK_CONTAINERS.map(async (c) => ({ ...c, state: await dockerctl.containerState(c.name) })),
    );
    sendJson(res, 200, { containers: rows.filter((c) => c.state.exists) });
});

/**
 * Every container's log at once, and it keeps up with the stack.
 *
 * Deliberately multiplexed rather than one EventSource per tile: browsers allow
 * only about six concurrent HTTP/1.1 connections per origin, so a tile each
 * would consume the entire budget and stall the status polling that drives the
 * rest of the panel.
 *
 * What is on the machine changes while somebody is watching this page:
 * installing creates a container, a switch starts one, uninstalling takes one
 * away. The set used to be read once, when the page connected -- so a container
 * that appeared afterwards never got a tile, and one that restarted went quiet
 * for good, because `docker logs --follow` ends when its container does and
 * nothing reattached. Rescanned every few seconds instead.
 */
route('GET', /^\/api\/logs\/stream-all$/, async (req, res) => {
    const { send, onClose } = sse(req, res);

    const followers = new Map(); // name -> { stop, startedAt, exited }
    let listed = null;
    let closed = false;

    const detach = (name) => {
        const follower = followers.get(name);
        if (!follower) return;
        followers.delete(name);
        try {
            follower.stop();
        } catch {
            /* already exited */
        }
    };

    const scan = async () => {
        if (closed) return;

        const present = [];
        for (const c of dockerctl.STACK_CONTAINERS) {
            const state = await dockerctl.containerState(c.name);
            if (state.exists) present.push({ ...c, state });
        }

        // The browser rebuilds every tile when this arrives, losing what is in
        // them, so it is sent when the set itself changed and not on every scan.
        const signature = present.map((c) => `${c.key}:${c.state.running ? 1 : 0}`).join(',');
        if (signature !== listed) {
            listed = signature;
            // Every tile starts empty again, so every log starts again too.
            // Only restarting the one that changed left the rest blank until
            // their containers next happened to print something.
            for (const name of [...followers.keys()]) detach(name);
            send('containers', {
                containers: present.map(({ key, label, name, state }) => ({
                    key,
                    label,
                    name,
                    running: state.running,
                })),
            });
        }

        const names = new Set(present.map((c) => c.name));
        for (const name of [...followers.keys()]) if (!names.has(name)) detach(name);

        for (const c of present) {
            const follower = followers.get(c.name);
            // startedAt is what tells one run of a container from the next, and
            // a new run means the old `docker logs` has already exited.
            // A `docker logs` that ended while its container kept running is
            // picked up again, from new lines only: the tile already has the
            // rest. One for a stopped container ends by itself, and stays ended.
            const revive = follower?.exited && c.state.running;
            if (follower && follower.startedAt === c.state.startedAt && !revive) continue;
            detach(c.name);
            const entry = { startedAt: c.state.startedAt, exited: false };
            entry.stop = dockerctl.streamLogs(c.name, (line) => send('line', { key: c.key, line }), {
                tail: revive ? 0 : 60,
                onExit: () => {
                    entry.exited = true;
                },
            });
            followers.set(c.name, entry);
        }
    };

    await scan();
    const timer = setInterval(() => scan().catch(() => {}), 5000);
    onClose(() => {
        closed = true;
        clearInterval(timer);
        for (const name of [...followers.keys()]) detach(name);
    });
});

// --------------------------------------------------------------------- jobs --

// -------------------------------------------------------------------- backup --

/**
 * Which drive the backups go to, and which drives there are.
 *
 * The drive list is discovered rather than typed: a path is easy to get subtly
 * wrong, and a wrong one here does not fail -- Docker creates a bind mount
 * source that is missing, so a typo backs up onto the internal disk and reports
 * success.
 */
route('GET', /^\/api\/backup$/, async (req, res, match, url) => {
    // ?drives=0 skips the look for drives, which starts a container: a page
    // that only needs the settings should not pay for it.
    const drives = url.searchParams.get('drives') === '0' ? null : await drive.listDestinations();
    sendJson(res, 200, { config: drive.loadBackupConfig(), drives });
});

route('PUT', /^\/api\/backup$/, async (req, res) => {
    const body = await readBody(req);
    const { cfg, errors } = drive.validateBackupConfig(body ?? {});
    if (errors.length) return fail(res, 400, errors[0], { details: errors });
    sendJson(res, 200, { ok: true, config: drive.saveBackupConfig(cfg) });
});

// ----------------------------------------------------------- app backups --

/*
 * The Backups page: dated copies of the server's world and the panel's own
 * settings, made nightly, and putting one back. See lib/snapshots.js.
 */
route('GET', /^\/api\/snapshots$/, async (req, res) => {
    sendJson(res, 200, await snapshots.status());
});

/** What is on the drive. Read from the drive, which takes a container. */
route('GET', /^\/api\/snapshots\/copies$/, async (req, res, match, url) => {
    try {
        const errors = [];
        const destination = drive.checkDrivePath(url.searchParams.get('drive') ?? '', errors);
        if (errors.length) throw new Error(errors[0]);
        sendJson(res, 200, { copies: await snapshots.listCopies({ destination: destination || undefined }) });
    } catch (err) {
        sendJson(res, 200, { copies: {}, error: err.message });
    }
});

/** One backup or restore log, as text. Names are checked against the folder's own pattern. */
route('GET', /^\/api\/snapshots\/logs\/([^/]+)$/, async (req, res, match) => {
    const text = snapshots.readLog(decodeURIComponent(match[1]));
    if (text === null) return fail(res, 404, 'There is no such log.');
    res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
    });
    res.end(text);
});

route('PUT', /^\/api\/snapshots$/, async (req, res) => {
    const { cfg, errors } = snapshots.validateSnapshotConfig((await readBody(req)) ?? {});
    if (errors.length) return fail(res, 400, errors[0], { details: errors });
    if (cfg.enabled && !drive.loadBackupConfig().destination) {
        return fail(res, 400, 'Pick a drive to back up to first.');
    }
    snapshots.saveSnapshotConfig(cfg);
    sendJson(res, 200, { ok: true, ...(await snapshots.status()) });
});

route('POST', /^\/api\/snapshots\/run$/, async (req, res) => {
    const body = (await readBody(req)) ?? {};
    const only = body.service ? String(body.service) : null;
    if (only && !snapshots.serviceFor(only)) return fail(res, 404, 'There is no such thing to back up.');
    // Back up now goes to the drive picked for it, which is remembered for next time.
    const errors = [];
    const destination = drive.checkDrivePath(body.destination ?? '', errors);
    if (errors.length) return fail(res, 400, errors[0]);
    if (!destination) return fail(res, 400, 'Pick a drive to back up to first.');
    drive.saveBackupConfig({ manualDestination: destination });
    const job = enqueueSnapshots({ kind: 'manual', only, destination });
    sendJson(res, 202, { ok: true, jobId: job.id });
});

// After the kept number is lowered: the page has already listed what goes.
route('POST', /^\/api\/snapshots\/remove-extra$/, async (req, res) => {
    const body = (await readBody(req)) ?? {};
    const errors = [];
    const destinations = (Array.isArray(body.destinations) ? body.destinations : [])
        .slice(0, 4)
        .map((d) => drive.checkDrivePath(d, errors))
        .filter(Boolean);
    if (errors.length) return fail(res, 400, errors[0]);
    const job = jobs.start('Remove older backup copies', (onLine) => snapshots.removeExtraCopies({ destinations, onLine }), {
        key: 'snapshots:remove-extra',
    });
    sendJson(res, 202, { ok: true, jobId: job.id });
});

route('POST', /^\/api\/snapshots\/restore$/, async (req, res) => {
    const body = (await readBody(req)) ?? {};
    const id = String(body.id ?? '');
    const service = snapshots.serviceFor(id.split('/')[0]);
    if (!service) return fail(res, 400, 'That is not a backup this panel made.');
    const errors = [];
    const destination = drive.checkDrivePath(body.destination ?? '', errors);
    if (errors.length) return fail(res, 400, errors[0]);
    const job = jobs.start(`Restore ${service.label}`, (onLine) =>
        snapshots.restore({
            id,
            destination: destination || undefined,
            saveFirst: body.saveFirst !== false,
            onLine,
            restartPanel: () => selfservice.restartManager(),
        }),
    // Marks the job as touching the server while it is stopped and being put
    // back. Not cancellable: stopped half way, the server would be left with
    // part of its data replaced and part not.
    { app: service.key, noCancel: true });
    sendJson(res, 202, { ok: true, jobId: job.id });
});

// Keyed, so the nightly run asked for while a manual one waits is the same run.
function enqueueSnapshots({ kind, only = null, destination }) {
    const name = only ? `Back up ${snapshots.serviceFor(only).label}` : kind === 'nightly' ? 'Nightly backup' : 'Back up';
    return jobs.start(name, (onLine) => snapshots.backUp({ kind, only, destination, onLine }), {
        key: `snapshots:${kind}:${only ?? 'all'}:${destination ?? ''}`,
    });
}

route('GET', /^\/api\/jobs\/stream$/, async (req, res) => {
    const { send, onClose } = sse(req, res);
    const snapshot = jobs.snapshot();
    if (snapshot) send('snapshot', snapshot);
    const onLine = (e) => send('line', e);
    const onStart = (job) =>
        send('start', { id: job.id, name: job.name, queued: job.queued, startedAt: job.startedAt, pending: jobs.pending });
    const onEnd = (job) =>
        send('end', {
            id: job.id,
            name: job.name,
            queued: job.queued,
            status: job.status,
            error: job.error,
            pending: jobs.pending,
        });
    // Asked for but not started. Without this the browser has no way to show
    // that a second request was accepted rather than swallowed.
    const onQueued = (job) => send('queued', job);
    jobs.on('line', onLine);
    jobs.on('start', onStart);
    jobs.on('end', onEnd);
    jobs.on('queued', onQueued);
    onClose(() => {
        jobs.off('line', onLine);
        jobs.off('start', onStart);
        jobs.off('end', onEnd);
        jobs.off('queued', onQueued);
    });
});

route('GET', /^\/api\/jobs\/current$/, async (req, res) => sendJson(res, 200, { job: jobs.snapshot(), busy: jobs.busy }));

/** Running, waiting and the last ten finished -- everything the Update Queue page shows. */
route('GET', /^\/api\/jobs\/queue$/, async (req, res) => sendJson(res, 200, jobs.view()));

/*
 * How a job went, asked for rather than waited for. The overlay watches the job
 * stream, but a dropped connection loses the one event that says a job ended,
 * and there is no second delivery -- so the overlay also asks here on a timer.
 *
 * Registered after /stream and /current on purpose: this pattern matches both of
 * those names, and the first matching route wins.
 */
route('GET', /^\/api\/jobs\/([a-z0-9-]+)$/, async (req, res, match) => {
    const job = jobs.find(match[1]);
    // Old enough to have fallen out of the history. Not an error: it is not
    // running, which is the only thing the caller is really asking.
    if (!job) return sendJson(res, 200, { job: null, gone: true });
    sendJson(res, 200, { job });
});

/**
 * Stop a job. What it had already done stays done -- the overlay says so before
 * it asks -- and the next job in the queue starts as soon as this one lets go.
 */
route('POST', /^\/api\/jobs\/([a-z0-9-]+)\/cancel$/, async (req, res, match) => {
    const result = jobs.cancel(match[1]);
    if (!result.cancelled) return fail(res, 409, result.reason ?? 'That job cannot be cancelled.');
    sendJson(res, 202, { ok: true, ...result });
});

// --------------------------------------------------------------- panel port --

/**
 * Moves the panel itself to another port.
 *
 * Same shape as setting a password: .env holds it, the container reads it when
 * it is created, so a sidecar recreates this container a moment after the
 * answer goes out. The browser has to be told where to look next, because the
 * address it is on stops working.
 */
/*
 * What else already has a port on this machine.
 *
 * Moving the panel onto a port something else holds does not fail when it is
 * asked for: the panel restarts, Docker cannot publish the port, and the
 * container that was the panel is gone with nothing in its place -- reachable
 * only from a terminal. So the move is refused up front, for anything this
 * stack publishes and for anything at all that is listening on the host.
 *
 * The server's ports are known from its settings, even while it is off (they
 * are waiting for it). Everything else is read from the host's
 * own socket table, in a throwaway container on the host's network: that sees
 * every listener on the machine, whether Docker made it or not.
 */
async function portsInUse() {
    const taken = new Map();
    const cfg = apps.loadAppsConfig();
    const add = (port, what) => {
        const n = Number(port);
        if (Number.isInteger(n) && n > 0 && !taken.has(n)) taken.set(n, what);
    };
    add(cfg.minecraft.javaPort, 'Minecraft (Java Edition)');
    add(cfg.minecraft.bedrockPort, 'Minecraft (Bedrock Edition)');

    for (const c of dockerctl.STACK_CONTAINERS) {
        if (c.name === dockerctl.MANAGER_CONTAINER) continue;
        for (const p of await dockerctl.publishedPorts(c.name)) {
            add(String(p.host ?? '').split(':').pop(), c.label);
        }
    }

    try {
        const { stdout } = await dockerctl.docker(
            ['run', '--rm', '--network', 'host', 'minecraft-panel/manager:1', 'cat', '/proc/net/tcp', '/proc/net/tcp6'],
            { timeoutMs: 30_000 },
        );
        for (const line of stdout.split('\n')) {
            // "  sl  local_address rem_address   st ..." -- 0A is LISTEN.
            const cols = line.trim().split(/\s+/);
            if (cols[3] !== '0A') continue;
            add(parseInt(cols[1].split(':').pop(), 16), 'another program on this machine');
        }
    } catch (err) {
        log(`panel port     : could not read the host's listening ports: ${err.message}`);
    }
    return taken;
}

/**
 * Moves the panel itself to another port.
 *
 * Same shape as setting a password: .env holds it, the container reads it when
 * it is created, so a sidecar recreates this container a moment after the
 * answer goes out. The browser has to be told where to look next, because the
 * address it is on stops working.
 */
route('POST', /^\/api\/panel\/port$/, async (req, res) => {
    const body = await readBody(req);
    const wanted = Number(body.port);
    if (!Number.isInteger(wanted) || wanted < 1 || wanted > 65535) return fail(res, 400, 'That is not a port number.');

    const env = readEnvFile();
    const current = Number(env.GUI_PORT) || 8425;
    if (wanted === current) return sendJson(res, 200, { ok: true, unchanged: true });

    const taken = (await portsInUse()).get(wanted);
    if (taken) {
        return fail(res, 409, `Port ${wanted} is already used by ${taken}, so the panel cannot move there.`, {
            details: ['Pick another port. Moving onto a port that is taken would leave the panel unable to start.'],
        });
    }

    if (refuseWhileWorking(res)) return;
    updateEnvFile({ GUI_PORT: String(wanted) });
    await selfservice.restartManager();
    sendJson(res, 202, { ok: true, port: wanted, restarting: true });
});

// --------------------------------------------------------------------- apps --

route('GET', /^\/api\/apps$/, async (req, res) => {
    const cfg = apps.loadAppsConfig();

    const state = {};
    for (const [name, app] of Object.entries(apps.APPS)) {
        const [container, published] = await Promise.all([
            dockerctl.containerState(app.container),
            dockerctl.publishedPorts(app.container),
        ]);
        state[name] = {
            label: app.label,
            container,
            published,
            build: apps.readBuildRecord(name),
            blockers: apps.appBlockers(name, cfg),
            lastRun: apps.readLastRun(name),
        };
    }
    sendJson(res, 200, { config: cfg, apps: state });
});

route('PUT', /^\/api\/apps\/(minecraft)$/, async (req, res, match) => {
    const name = match[1];
    const body = await readBody(req);

    // Validate the whole document so one app's edit cannot corrupt another's
    // stored settings, then apply only the app that was asked for.
    const current = apps.loadAppsConfig();
    const merged = { ...current, [name]: { ...current[name], ...(body.config ?? {}) } };
    const { cfg, errors } = apps.validateAppsConfig(merged);
    if (errors.length) return fail(res, 400, 'The configuration has problems.', { details: errors });

    // Applying only restarts a server that is already running, so its
    // blockers -- the licence -- only matter then. Otherwise the box could not
    // be ticked and saved along with everything else on the same page.
    const blockers = apps.appBlockers(name, cfg);
    const starting = (await dockerctl.containerState(apps.APPS.minecraft.container)).running;
    if (blockers.length && starting) {
        return fail(res, 409, `${apps.APPS[name].label} cannot start yet.`, { details: blockers });
    }

    apps.saveAppsConfig(cfg);
    // Keyed, so saving twice while the first is still waiting is one apply:
    // the job reads the saved settings when it runs, so the second save is
    // already in it and running it twice would only do the same work again.
    const job = jobs.start(`Apply settings to ${apps.APPS[name].label}`, async (onLine) => {
        const enabled = apps.loadAppsConfig()[name].enabled;
        // Remember how this turned out. The job itself only lives in memory, so
        // without a record on disk a failed build is indistinguishable from one
        // that is still running as soon as the manager restarts.
        apps.writeLastRun(name, { ok: null, error: null, enabled });

        // Docker's own error says which step died but not why; the reason is a
        // line printed further up, which only ever appears in the streamed
        // output. Keeping the tail of it means the panel can say something more
        // useful than "exit code 1".
        const output = [];
        const capture = (line) => {
            output.push(line);
            if (output.length > 400) output.shift();
            onLine(line);
        };

        try {
            const result = await applyAppConfig(name, capture);
            apps.writeLastRun(name, { ok: true, error: null, enabled });
            return result;
        } catch (err) {
            apps.writeLastRun(name, {
                ok: false,
                error: `${output.join('\n')}\n${err.message}`,
                enabled,
            });
            throw err;
        }
    }, { key: `apply:${name}`, app: name });
    sendJson(res, 202, { ok: true, jobId: job.id, config: cfg });
});

route('GET', /^\/api\/apps\/(minecraft)\/check$/, async (req, res, match) => {
    try {
        sendJson(res, 200, await updates.checkApp(match[1]));
    } catch (err) {
        fail(res, 502, err.message);
    }
});

route('POST', /^\/api\/apps\/(minecraft)\/update$/, async (req, res, match) => {
    const name = match[1];
    if (!apps.loadAppsConfig()[name].enabled) return fail(res, 409, `${apps.APPS[name].label} is switched off.`);

    const app = apps.APPS[name];
    const job = jobs.start(`Update ${app.label}`, async (onLine) => {
        // Read when the job runs, not when it was asked for.
        const cfg = apps.loadAppsConfig();
        // Nothing is built here, so updating is fetching a newer image.
        onLine(`Downloading the newest ${app.label} image...`);
        await dockerctl.compose(['pull', ...app.services], {
            onLine,
            profile: app.profile,
            timeoutMs: 60 * 60_000,
        });
        // The new image is in place either way; what was stopped stays stopped
        // and comes up on it whenever somebody starts it.
        if ((await lifecycle.status(name))?.running) {
            await minecraft.syncConsoleBridge(cfg.minecraft.consoles, onLine);
            await dockerctl.compose(['up', '-d', '--no-deps', '--force-recreate', ...app.services], {
                onLine,
                profile: app.profile,
                timeoutMs: 20 * 60_000,
            });
        } else {
            // Recreated without starting, because a container keeps the image it
            // was made from. Left alone, this one would still be on the old image
            // and would go on reporting the update just installed.
            await dockerctl.compose(['create', '--force-recreate', ...app.services], {
                onLine,
                profile: app.profile,
                timeoutMs: 20 * 60_000,
            });
            onLine(`${app.label} is stopped, so it stays stopped. It runs the new image when you start it.`);
        }
        await recordBuild(name);
        await updates.rescan(name);
    }, { app: name });
    sendJson(res, 202, { ok: true, jobId: job.id });
});

route('POST', /^\/api\/apps\/(minecraft)\/(start|stop|restart)$/, async (req, res, match) => {
    const [, name, action] = match;
    const app = apps.APPS[name];
    if (action !== 'stop' && apps.appBlockers(name).length) {
        return fail(res, 409, `${app.label} cannot start yet.`, { details: apps.appBlockers(name) });
    }
    const job = jobs.start(`${action} ${app.label}`, async (onLine) => {
        // A Minecraft restart is a recreate, because `restart` brings back the
        // container as it was created -- with the settings it had then, not
        // the ones saved since. It is also how Paper and Geyser get updated:
        // both are downloaded fresh as the server starts.
        const verb =
            action === 'start'
                ? ['up', '-d']
                : name === 'minecraft' && action === 'restart'
                  ? ['up', '-d', '--no-deps', '--force-recreate']
                  : [action];
        if (name === 'minecraft' && action !== 'stop') {
            await minecraft.syncConsoleBridge(apps.loadAppsConfig().minecraft.consoles, onLine);
        }
        await dockerctl.compose([...verb, ...app.services], { onLine, profile: app.profile, timeoutMs: 10 * 60_000 });
    }, { key: `power:${name}:${action}`, app: name });
    sendJson(res, 202, { ok: true, jobId: job.id });
});

// ---------------------------------------------------------------- minecraft --

/*
 * Who is on, who may join, who runs the server and who is banned. Answered on
 * the spot rather than queued: each is one console command or one small file,
 * and a queue entry for "let Sam in" would be more ceremony than the change.
 * lib/minecraft.js has why the server's own files are the record.
 */
route('GET', /^\/api\/apps\/minecraft\/players$/, async (req, res) => sendJson(res, 200, await minecraft.snapshot()));

route('POST', /^\/api\/apps\/minecraft\/players$/, async (req, res) => {
    const body = await readBody(req);
    try {
        const message = await minecraft.act(body ?? {}, apps.loadAppsConfig());
        sendJson(res, 200, { ok: true, message });
    } catch (err) {
        fail(res, err.status ?? 500, err.message);
    }
});

route('POST', /^\/api\/apps\/minecraft\/attempts\/dismiss$/, async (req, res) => {
    const body = await readBody(req);
    try {
        minecraft.dismissAttempt(body.name);
        sendJson(res, 200, { ok: true });
    } catch (err) {
        fail(res, err.status ?? 500, err.message);
    }
});

route('POST', /^\/api\/apps\/minecraft\/command$/, async (req, res) => {
    const body = await readBody(req);
    try {
        sendJson(res, 200, { ok: true, output: await minecraft.command(body.command) });
    } catch (err) {
        fail(res, err.status ?? 500, err.message);
    }
});

/*
 * Xbox, PlayStation and Switch: whether the bridge is signed in, and the code
 * to sign it in with when it is not. lib/minecraft.js has how it works.
 */
route('GET', /^\/api\/apps\/minecraft\/consoles$/, async (req, res) =>
    sendJson(res, 200, await minecraft.consoleStatus(apps.loadAppsConfig())));

/** Signs the bridge out, so the next start asks for an account again. */
route('POST', /^\/api\/apps\/minecraft\/consoles\/reset$/, async (req, res) => {
    try {
        await minecraft.resetConsoleAccount();
    } catch (err) {
        return fail(res, err.status ?? 500, err.message);
    }
    const app = apps.APPS.minecraft;
    if (!(await dockerctl.containerState(app.container)).running) return sendJson(res, 200, { ok: true, restarting: false });
    const job = jobs.start('Restart Minecraft to sign in again', async (onLine) => {
        await minecraft.syncConsoleBridge(apps.loadAppsConfig().minecraft.consoles, onLine);
        await dockerctl.compose(['up', '-d', '--no-deps', '--force-recreate', ...app.services], {
            onLine,
            profile: app.profile,
            timeoutMs: 10 * 60_000,
        });
    }, { key: 'minecraft-console-reset', app: 'minecraft' });
    sendJson(res, 202, { ok: true, restarting: true, jobId: job.id });
});

/*
 * The worlds in the server's volume. Adding one is a job, since a world can be
 * gigabytes, and it only ever adds: nothing here can overwrite or delete one.
 */
route('GET', /^\/api\/apps\/minecraft\/worlds$/, async (req, res) => {
    try {
        sendJson(res, 200, await minecraft.listWorlds(apps.loadAppsConfig()));
    } catch (err) {
        fail(res, err.status ?? 500, err.message);
    }
});

// Before readBody on purpose: the body is the file, and it is not JSON.
route('POST', /^\/api\/apps\/minecraft\/worlds\/upload$/, async (req, res, match, url) => {
    let saved;
    try {
        saved = await minecraft.saveUpload(req);
    } catch (err) {
        if (res.destroyed) return;
        return fail(res, err.status ?? 500, err.message);
    }
    const suggestedName = url.searchParams.get('filename') ?? '';
    const job = jobs.start('Add a Minecraft world', async (onLine) => {
        try {
            return await minecraft.importWorld({ source: saved.source, suggestedName, onLine });
        } finally {
            fs.rmSync(saved.file, { force: true });
        }
    });
    sendJson(res, 202, { ok: true, jobId: job.id });
});

// Lists one folder on this machine, for the Browse button. Read-only.
route('GET', /^\/api\/apps\/minecraft\/browse$/, async (req, res, match, url) => {
    try {
        sendJson(res, 200, await minecraft.browseFolder(url.searchParams.get('path')));
    } catch (err) {
        fail(res, err.status ?? 500, err.message);
    }
});

route('POST', /^\/api\/apps\/minecraft\/worlds\/import$/, async (req, res) => {
    const body = await readBody(req);
    let source;
    try {
        source = minecraft.checkImportPath(body.path);
    } catch (err) {
        return fail(res, err.status ?? 400, err.message);
    }
    const job = jobs.start('Add a Minecraft world', async (onLine) =>
        minecraft.importWorld({ source, suggestedName: source, onLine }));
    sendJson(res, 202, { ok: true, jobId: job.id });
});

route('POST', /^\/api\/apps\/minecraft\/worlds\/switch$/, async (req, res) => {
    const body = await readBody(req);
    const cfg = apps.loadAppsConfig();
    const { worlds, running } = await minecraft.listWorlds(cfg);
    const target = worlds.find((w) => w.name === body.name);
    if (!target) return fail(res, 404, 'That world is not on this server.');
    if (target.current) return sendJson(res, 200, { ok: true, message: `${target.name} is already the world in use.` });

    // Only the world changes, on settings read at the moment it is applied.
    // The job can wait behind others, and saving the copy read above would put
    // back whatever else was changed in the meantime.
    const apply = () => {
        const fresh = apps.loadAppsConfig();
        fresh.minecraft.level = target.name;
        apps.saveAppsConfig(fresh);
        apps.writeAppsEnv(fresh);
        return fresh;
    };
    if (!running) {
        apply();
        return sendJson(res, 200, { ok: true, message: `Minecraft will play ${target.name} the next time it starts.` });
    }
    const app = apps.APPS.minecraft;
    const job = jobs.start(`Switch Minecraft to ${target.name}`, async (onLine) => {
        const fresh = apply();
        onLine(`Switching to ${target.name}. The current world is saved and kept.`);
        await minecraft.syncConsoleBridge(fresh.minecraft.consoles, onLine);
        await dockerctl.compose(['up', '-d', '--no-deps', '--force-recreate', ...app.services], {
            onLine,
            profile: app.profile,
            timeoutMs: 10 * 60_000,
        });
    }, { app: 'minecraft' });
    sendJson(res, 202, { ok: true, jobId: job.id });
});

route('GET', /^\/api\/apps\/minecraft\/public-address$/, async (req, res) => {
    try {
        sendJson(res, 200, { address: await minecraft.publicAddress() });
    } catch (err) {
        fail(res, err.status ?? 502, err.message);
    }
});

// ---------------------------------------------------------- own address --

/*
 * A name like mc.example.com kept pointing at this home, through Cloudflare
 * DNS. lib/domain.js says why it is DNS and not a tunnel.
 */
const domainRoute = (method, name, fn) =>
    route(method, new RegExp(`^/api/domain${name}$`), async (req, res) => {
        try {
            const body = method === 'POST' ? await readBody(req) : {};
            sendJson(res, 200, await fn(body));
        } catch (err) {
            fail(res, err.status ?? 500, err.message);
        }
    });
domainRoute('GET', '', () => domain.status());
domainRoute('POST', '/connect', (b) => domain.connect(b.token));
domainRoute('POST', '/name', (b) => domain.setName({ zoneId: b.zoneId, subdomain: b.subdomain }));
domainRoute('POST', '/check', () => domain.refresh());
domainRoute('POST', '/remove', () => domain.removeName());
domainRoute('POST', '/disconnect', () => domain.disconnect());

// -------------------------------------------------------- admin password --

/**
 * Sets, changes or clears the panel's own password.
 *
 * The hash lives in .env and is read into the process once at startup, so this
 * writes the file and then has a sidecar replace this container. Nothing is
 * lost: the server keeps running, and the browser is told to expect
 * a few seconds of silence.
 */
route('POST', /^\/api\/auth\/password$/, async (req, res) => {
    const body = await readBody(req);

    // Counted with the sign-in attempts: this is a password check too, and one
    // a stolen session could otherwise use to guess at the real one.
    const client = await clientId(req);
    if (authConfigured()) {
        const limited = loginLimited(client);
        if (limited) return fail(res, 429, `Too many wrong passwords. Try again in ${limited.minutes} minute${limited.minutes === 1 ? '' : 's'}.`);
        if (!(await verifyPassword(String(body.current || '')))) {
            recordLoginFailure(client);
            return fail(res, 403, 'That is not the current password.');
        }
    }

    if (body.clear) {
        if (!authConfigured()) return sendJson(res, 200, { ok: true, unchanged: true });
        // Removing the password is only sane while the panel is on loopback and
        // reachable no other way; anything else leaves the Docker socket open.
        if (!isLoopbackBind()) {
            return fail(res, 409, `This panel is bound to ${managerBind()}, not to loopback, so it needs a password.`, {
                details: ['Anything on your network can reach it, and it holds the Docker socket.'],
            });
        }
        if (refuseWhileWorking(res)) return;
        updateEnvFile({ ADMIN_PASSWORD_HASH: '' });
        await selfservice.restartManager();
        return sendJson(res, 202, { ok: true, cleared: true, restarting: true });
    }

    const password = String(body.password || '');
    if (password.length < 8) return fail(res, 400, 'Use at least 8 characters.');
    if (password.length > 200) return fail(res, 400, 'That is longer than 200 characters.');

    if (refuseWhileWorking(res)) return;
    updateEnvFile({ ADMIN_PASSWORD_HASH: hashPassword(password) });
    await selfservice.restartManager();
    sendJson(res, 202, { ok: true, restarting: true });
});

// -------------------------------------------------------------- lifecycle --

/**
 * Install, start, stop, uninstall, for every service that is a container.
 *
 * One set of endpoints rather than a set per service, because the difference
 * between them is a table and the mistake worth avoiding -- a switch that
 * quietly deletes an hour of building -- is the same mistake everywhere.
 */
route('GET', /^\/api\/services$/, async (req, res) => {
    sendJson(res, 200, { services: await lifecycle.statusAll() });
});

route('POST', /^\/api\/services\/([a-z-]+)\/install$/, async (req, res, match) => {
    const key = match[1];
    const unit = lifecycle.unitFor(key);
    if (!unit) return fail(res, 404, 'No such service.');

    const job = jobs.start(`Install ${unit.label}`, async (onLine) => {
        // Whatever the service needs written before it starts. Enabling it in
        // the apps config keeps the rest of the panel agreeing with reality.
        const appsCfg = apps.loadAppsConfig();
        if (appsCfg[key]) {
            appsCfg[key].enabled = true;
            apps.saveAppsConfig(appsCfg);
            apps.writeAppsEnv(appsCfg);
            apps.renderAppsPortsOverride(appsCfg);
        }

        await lifecycle.install(key, onLine);
        // Installing is what fetches the image, so it is what has something to
        // record. Without this the Updates page says "not installed yet" about
        // a server that was just installed.
        if (apps.APPS[key]) {
            await recordBuild(key);
            await updates.rescan(key);
        }
    }, { app: key });
    sendJson(res, 202, { ok: true, jobId: job.id });
});

route('POST', /^\/api\/services\/([a-z-]+)\/(start|stop)$/, async (req, res, match) => {
    const unit = lifecycle.unitFor(match[1]);
    if (!unit) return fail(res, 404, 'No such service.');

    const running = match[2] === 'start';
    const state = await lifecycle.status(match[1]);
    if (!state.installed) return fail(res, 409, `${unit.label} is not installed yet.`);
    // Said before anything is queued, so the switch springs back with the
    // reason rather than starting something that exits a second later.
    const blockers = running ? apps.appBlockers(match[1]) : [];
    if (blockers.length) return fail(res, 409, `${unit.label} cannot start yet.`, { details: blockers });

    const job = jobs.start(`${running ? 'Start' : 'Stop'} ${unit.label}`, async (onLine) => {
        // Placed before the server comes up, because Geyser only looks for
        // extensions while it is starting.
        if (running && match[1] === 'minecraft') {
            await minecraft.syncConsoleBridge(apps.loadAppsConfig().minecraft.consoles, onLine);
        }
        await lifecycle.setRunning(match[1], running, onLine);
    }, { key: `power:${match[1]}:${running ? 'start' : 'stop'}`, app: match[1] });
    sendJson(res, 202, { ok: true, jobId: job.id });
});

route('POST', /^\/api\/services\/([a-z-]+)\/uninstall$/, async (req, res, match) => {
    const key = match[1];
    const unit = lifecycle.unitFor(key);
    if (!unit) return fail(res, 404, 'No such service.');
    const body = await readBody(req);

    // Deleting somebody's world is not a thing to do on a mis-click, so the
    // request has to name the service it means.
    if (String(body.confirm ?? '') !== key) {
        return fail(res, 400, 'The uninstall request did not confirm which service it meant.');
    }

    const keepData = body.keepData === true;
    const job = jobs.start(`Uninstall ${unit.label}`, async (onLine) => {
        const removed = await lifecycle.uninstall(key, { keepData, onLine });
        updates.forget(key);

        // Back to how it looked before it was ever installed.
        const appsCfg = apps.loadAppsConfig();
        if (appsCfg[key]) {
            appsCfg[key] = structuredClone(apps.DEFAULT_APPS_CONFIG[key]);
            apps.saveAppsConfig(appsCfg);
            apps.writeAppsEnv(appsCfg);
            apps.renderAppsPortsOverride(appsCfg);
            onLine('Its settings are back to their defaults.');
        }
        return removed;
    }, { app: key });
    sendJson(res, 202, { ok: true, jobId: job.id });
});

// ------------------------------------------------------------ global system --

route('GET', /^\/api\/system$/, async (req, res) => {
    sendJson(res, 200, {
        panelVersion: PANEL_VERSION,
        stackDir: STACK_HOST,
        stackRepo: selfservice.STACK_REPO,
        lastUpdate: selfservice.lastUpdate(),
        panelPort: Number(readEnvFile().GUI_PORT) || 8425,
        panelBind: managerBind(),
    });
});

route('GET', /^\/api\/system\/panel-latest$/, async (req, res, match, url) => {
    const repo = (url.searchParams.get('repo') || selfservice.STACK_REPO).trim();
    const ref = (url.searchParams.get('ref') || 'main').trim();
    try {
        sendJson(res, 200, await updates.checkPanel({ repo, ref }));
    } catch (err) {
        fail(res, 400, err.message);
    }
});

// What the background scan has found, for the banner along the top of the panel.
route('GET', /^\/api\/system\/updates$/, async (req, res) => {
    sendJson(res, 200, { items: await updates.pending() });
});

/*
 * How the running update is getting on. Polled by the overlay, because the
 * updater replaces this process and so cannot report through the job queue.
 * Deliberately cheap and unauthenticated-shaped: it reads one small file.
 */
route('GET', /^\/api\/system\/panel-update\/status$/, async (req, res) =>
    sendJson(res, 200, selfservice.updateProgress()));

route('GET', /^\/api\/system\/panel-update\/log$/, async (req, res, match, url) =>
    sendJson(res, 200, selfservice.updateLog(Number(url.searchParams.get('from')) || 0)));

/*
 * The panel restarting itself (an update, a new port, a password set or
 * cleared) recreates the container every job runs in. With a backup under way
 * that cut it off between the world being told to stop saving and being told
 * to start again, and a restore between the server stopping and starting; so
 * it waits until the queue is empty.
 */
function refuseWhileWorking(res) {
    if (!jobs.busy && !jobs.pending.length) return false;
    fail(res, 409, 'Something is still running in the Update Queue. Try again once it has finished: the panel restarting now would cut it off part way.');
    return true;
}

route('POST', /^\/api\/system\/panel-update$/, async (req, res) => {
    const body = await readBody(req);
    if (refuseWhileWorking(res)) return;
    try {
        const started = await selfservice.updatePanel({
            repo: String(body.repo || selfservice.STACK_REPO).trim(),
            ref: String(body.ref || 'main').trim(),
        });
        log(`panel update started in ${started.container}`);
        sendJson(res, 200, started);
    } catch (err) {
        fail(res, 400, err.message);
    }
});

route('POST', /^\/api\/system\/teardown$/, async (req, res) => {
    const body = await readBody(req);
    // Typed rather than clicked. This removes the server, its worlds and this
    // panel, and there is no undo anywhere in the flow.
    if (String(body.confirm || '') !== 'DELETE EVERYTHING') {
        return fail(res, 400, 'Type DELETE EVERYTHING to confirm.');
    }

    // A job, so the overlay is where it reports. The removal itself runs in a
    // container of its own, because it has to delete the image this panel is
    // running from and docker will not remove an image a running container is
    // using. Its output is the only account of what happened, so it is
    // followed and republished here -- right up until the step that removes
    // this panel and takes the log with it.
    const job = jobs.start('Remove everything', async (onLine) => {
        onLine('Removing everything this stack put on the machine. Docker itself is left installed.');

        const started = await selfservice.teardown();
        log(`teardown started in ${started.container}; this panel is about to go away`);
        onLine('This panel goes last, and its disappearing is what finishing looks like.');

        for (let attempt = 0; attempt < 20; attempt += 1) {
            if ((await dockerctl.containerState(started.container)).exists) break;
            await new Promise((r) => setTimeout(r, 500));
        }

        await new Promise((resolve) => {
            const stop = dockerctl.streamLogs(started.container, onLine, { tail: 0 });
            // Nothing here resolves in the ordinary case: this container is
            // removed part-way through and the process ends with it. The
            // timeout is only so a teardown that somehow fails to reach us
            // does not leave a job running for the rest of the day.
            setTimeout(() => {
                try {
                    stop();
                } catch {
                    /* already gone */
                }
                resolve();
            }, 30 * 60_000).unref?.();
        });
    });

    sendJson(res, 202, { ok: true, jobId: job.id });
});

// ------------------------------------------------------------------- server --

// Node gives a whole request five minutes by default, which an upload of a
// large world over Wi-Fi can outlast. headersTimeout stays at its default, so a
// client that never finishes sending its headers is still dropped.
const WHOLE_REQUEST_TIMEOUT_MS = 12 * 60 * 60_000;

/*
 * Which names the panel answers to while it has no password.
 *
 * DNS rebinding: a web page anywhere on the internet can make the browser
 * that opened it send requests to an address on the home network, by giving
 * its own name a second, private address. To the panel those requests are
 * ordinary same-origin ones -- they carry the attacker's name in Host, and
 * nothing else gives them away. With a password that gains the page nothing,
 * since it never has the session cookie. Without one it is the Docker socket,
 * from a web page, on a machine bound to 127.0.0.1 for safety.
 *
 * So with no password set, a request has to name the panel by something the
 * panel can recognise as its own: an IP address, localhost, a .local or
 * .ts.net name, this machine's hostname (on any local domain the router adds
 * to it), or the manager's name on the stack network. PANEL_ALLOWED_HOSTS in
 * .env adds more, space or comma separated, for a name the router's DNS gives
 * the machine that none of those cover.
 *
 * Not applied once there is a password. Then it would protect nothing the
 * cookie does not already, and would lock out whoever reaches the panel by a
 * name this list cannot know about.
 */
let machineName = os.hostname().toLowerCase();
host.hostname().then((n) => {
    if (n) machineName = String(n).toLowerCase();
}).catch(() => {});

function hostOnly(header) {
    const raw = String(header ?? '').trim().toLowerCase();
    if (!raw) return '';
    if (raw.startsWith('[')) return raw.slice(1, raw.indexOf(']') > 0 ? raw.indexOf(']') : undefined);
    return raw.replace(/:\d*$/, '').replace(/\.$/, '');
}

function hostAllowed(header) {
    const name = hostOnly(header);
    // HTTP/1.0 without a Host is not something a browser sends.
    if (!name) return true;
    if (net.isIP(name)) return true;
    if (name === 'localhost' || name.endsWith('.localhost')) return true;
    if (name.endsWith('.local') || name.endsWith('.ts.net')) return true;
    if (['manager', 'minecraft-panel-manager', machineName, os.hostname().toLowerCase()].includes(name)) return true;
    if (machineName && name.split('.')[0] === machineName) return true;
    const extra = String(readEnvFile().PANEL_ALLOWED_HOSTS || '').toLowerCase().split(/[\s,]+/).filter(Boolean);
    return extra.includes(name);
}

// The base for reading the path out of the request line. Never the Host
// header, which is the client's to fill in: an unparseable one used to throw
// straight out of the handler.
const URL_BASE = 'http://panel.invalid';

async function handle(req, res) {
    let url;
    try {
        url = new URL(req.url, URL_BASE);
        if (url.origin !== URL_BASE) throw new Error('absolute URL for another host');
    } catch {
        return fail(res, 400, 'That request could not be understood.');
    }

    const isApi = url.pathname.startsWith('/api/') || url.pathname === '/healthz';

    if (!isApi) return serveStatic(req, res, url.pathname);

    const match = routes.find((r) => r.method === req.method && r.pattern.test(url.pathname));
    if (!match) return fail(res, 404, 'Not found');

    if (!authConfigured() && url.pathname !== '/healthz' && !hostAllowed(req.headers.host)) {
        return fail(
            res,
            421,
            `This panel has no password, so it only answers to its own addresses, and "${hostOnly(req.headers.host).slice(0, 100)}" is not one of them. Open it by this machine's IP address or name, or set a password.`,
        );
    }

    if (match.auth && authRequired() && !isAuthenticated(req)) {
        return fail(res, 401, 'Not signed in.');
    }

    // Same-origin guard for state changes. The session cookie is SameSite=Strict
    // already; this closes the gap for clients that ignore that.
    if (['POST', 'PUT', 'DELETE'].includes(req.method)) {
        const origin = req.headers.origin;
        if (origin) {
            let sameHost = false;
            try {
                sameHost = new URL(origin).host === req.headers.host;
            } catch {
                sameHost = false;
            }
            if (!sameHost) return fail(res, 403, 'Cross-origin request refused.');
        }
    }

    try {
        // What the button asked for, read once here rather than threaded through
        // every route: whether this job belongs on the Update Queue page instead
        // of the blocking overlay, what to call it there, and whether it is one
        // of the few that must run to the end once started.
        //
        // The title is percent-encoded by the client because a header is latin-1
        // and these are sentences; a malformed one is dropped rather than
        // failing the request, since the job matters more than its label.
        let title = null;
        try {
            title = decodeURIComponent(String(req.headers['x-qsh-queue-title'] || '')).slice(0, 120) || null;
        } catch {
            title = null;
        }
        const asked = {
            queued: req.headers['x-qsh-queue'] === '1',
            title,
            noCancel: req.headers['x-qsh-no-cancel'] === '1',
        };
        await requestContext.run(asked, () => match.handler(req, res, match.pattern.exec(url.pathname), url));
    } catch (err) {
        log('request failed', url.pathname, err);
        // A refusal with a status of its own -- a value .env cannot hold, say
        // -- is the client's mistake and is answered as one.
        const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
        if (!res.headersSent) fail(res, status, err.message || 'Internal error');
    }
}

/*
 * Nothing a request does may take the process with it.
 *
 * The handler is async, so anything it threw outside the try above -- and
 * cookie parsing and URL parsing both used to -- became an unhandled
 * rejection, which Node answers by exiting. One malformed header from anything
 * on the network was enough to stop the panel, every running job with it.
 */
const server = http.createServer({ requestTimeout: WHOLE_REQUEST_TIMEOUT_MS }, (req, res) => {
    handle(req, res).catch((err) => {
        log('request crashed', String(req.url).slice(0, 200), err);
        try {
            if (!res.headersSent) fail(res, 500, 'Internal error');
            else res.destroy();
        } catch {
            /* the socket is already gone */
        }
    });
});

// A malformed request line or header is answered here, by Node, before any
// handler sees it. Logged once and closed rather than left to the default.
server.on('clientError', (err, socket) => {
    if (socket.writable && !socket.destroyed) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    else socket.destroy();
});

/*
 * The last line of defence, for whatever escapes everything above.
 *
 * A rejection nobody handled is a bug in some job or timer, and it is logged
 * and survived: the state it leaves is that one operation's, and the queue
 * moves on. An exception is harder to call, because it can leave anything
 * half-done -- so one is logged and survived as well, but a run of them is
 * taken as the process being in a state it cannot get out of, and it exits.
 * Docker's restart policy then starts a clean one.
 */
process.on('unhandledRejection', (reason) => {
    log('unhandled rejection (kept running):', reason);
});

let recentCrashes = [];
process.on('uncaughtException', (err) => {
    const now = Date.now();
    recentCrashes = [...recentCrashes.filter((t) => now - t < 60_000), now];
    log('uncaught exception:', err);
    if (recentCrashes.length >= 10) {
        log('ten uncaught exceptions in a minute; exiting so Docker starts a fresh panel');
        process.exit(1);
    }
});

// -------------------------------------------------------------------- boot ---

async function bootstrap() {
    ensureDirs();

    const appsCfg = apps.loadAppsConfig();
    apps.writeAppsEnv(appsCfg);
    apps.renderAppsPortsOverride(appsCfg);

    log(`stack dir      : ${CONF_DIR}`);
    log(`panel version  : ${PANEL_VERSION}`);
    if (passwordUnusable()) {
        log('auth           : the stored password hash is unusable and no password will be accepted.');
        log('                 It was truncated by docker compose reading a $ in .env, which is fixed now.');
        log(`                 Clear ADMIN_PASSWORD_HASH in ${STACK_HOST}/.env, recreate this container, and set a new one.`);
    }
    if (authRequired()) {
        log('auth           : password required');
    } else {
        log(`auth           : NONE, and this panel is bound to ${managerBind()}.`);
        if (!isLoopbackBind()) {
            log('                 Anything on your network can drive the Docker daemon through it.');
            log('                 Set a password under Panel settings now.');
        }
    }

    minecraft.clearUploads();

    // Queued rather than run directly, so the nightly copy shares the one-at-
    // a-time queue with everything else and cannot start while an image is
    // downloading or a container is being recreated underneath it.
    // 3 in the morning here, not in UTC.
    await snapshots.adoptHostTimezone(log);
    snapshots.schedule(() => enqueueSnapshots({ kind: 'nightly' }), log);
    // A backup cut off by a restart (the machine, or the panel) left the world
    // told not to save. Saving back on is harmless when it already is.
    setTimeout(() => minecraft.resumeSaving(log).catch(() => {}), 30_000).unref?.();

    updates.start(log);
    domain.startWatcher(log);
}

bootstrap()
    .then(() => {
        // A port that cannot be had is not survivable, and is not an uncaught
        // exception to be shrugged off either: say so and stop.
        server.on('error', (err) => {
            console.error('cannot listen', err);
            process.exit(1);
        });
        server.listen(PORT, '0.0.0.0', () => log(`Minecraft Panel listening on :${PORT}`));
    })
    .catch((err) => {
        console.error('failed to start', err);
        process.exit(1);
    });

for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => {
        log(`received ${signal}, shutting down`);
        server.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 3000).unref();
    });
}
