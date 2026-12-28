/*
 * A name of your own for the server, like mc.example.com, kept pointing at
 * this home's public address.
 *
 * Not a Cloudflare tunnel, as the Home panel uses for websites: on Cloudflare's
 * free plan a tunnel only carries web traffic, and Minecraft is not that. So
 * this is plain DNS -- an A record, not proxied, that says "this name is this
 * address" -- with the router's port forwarding doing the rest. Home
 * connections get a new address now and then, so the panel checks every few
 * minutes and moves the record when it changes.
 *
 * One API token does it, with two permissions:
 *
 *   Zone  DNS   Edit
 *   Zone  Zone  Read
 *
 * The token lives in .env, which only this panel reads. Everything else is in
 * conf/domain.json. Zero dependencies: Node's own fetch.
 */

import fs from 'node:fs';
import path from 'node:path';
import { CONF_DIR } from './paths.js';
import { readEnvFile, updateEnvFile } from './store.js';

const API = (process.env.CLOUDFLARE_API_BASE || 'https://api.cloudflare.com/client/v4').replace(/\/+$/, '');
const FILE = path.join(CONF_DIR, 'domain.json');
// Marks the records this panel made, so it never moves or deletes anyone else's.
const COMMENT = 'Minecraft Panel: this home\'s address, kept current by the panel';
const CHECK_EVERY = 5 * 60_000;

const userError = (message, status = 400) => Object.assign(new Error(message), { status });

// ----------------------------------------------------------------- storage ---

function load() {
    try {
        return JSON.parse(fs.readFileSync(FILE, 'utf8'));
    } catch {
        return {};
    }
}

function save(next) {
    fs.mkdirSync(CONF_DIR, { recursive: true });
    const tmp = `${FILE}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, FILE);
}

const token = () => (readEnvFile().CLOUDFLARE_API_TOKEN || '').trim();

// ------------------------------------------------------------- cloudflare ---

async function call(tok, method, apiPath, body) {
    let res;
    try {
        res = await fetch(`${API}${apiPath}`, {
            method,
            headers: { Authorization: `Bearer ${tok}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
            body: body ? JSON.stringify(body) : undefined,
            signal: AbortSignal.timeout(30_000),
        });
    } catch (err) {
        throw userError(`Could not reach Cloudflare: ${err.cause?.code || err.message}`, 502);
    }
    let data = null;
    try {
        data = await res.json();
    } catch {
        /* not JSON */
    }
    if (!res.ok || data?.success === false) {
        const errors = data?.errors ?? [];
        const detail = errors.map((e) => e.message).filter(Boolean).join('; ');
        if (res.status === 401) throw userError('Cloudflare did not accept that API token. Check it was copied whole.', 400);
        if (res.status === 403 || errors.some((e) => e.code === 10000)) {
            throw userError(`The API token is missing a permission. It needs Zone > DNS > Edit and Zone > Zone > Read.${detail ? ` Cloudflare said: ${detail}` : ''}`, 400);
        }
        throw userError(detail || `Cloudflare answered ${res.status}.`, 502);
    }
    return data?.result;
}

async function listZones(tok) {
    const zones = await call(tok, 'GET', '/zones?per_page=50&status=active');
    return (zones ?? []).map((z) => ({ id: z.id, name: z.name }));
}

async function findRecords(tok, zoneId, hostname) {
    return (await call(tok, 'GET', `/zones/${zoneId}/dns_records?name.exact=${encodeURIComponent(hostname)}`)) ?? [];
}

const ours = (record) => record?.type === 'A' && record.comment === COMMENT;

// ------------------------------------------------------- public address ---

/*
 * This home's address as the internet sees it. Asked of Mullvad's own checker
 * first, because it also says whether the answer is a Mullvad exit: with the
 * VPN on, every lookup from this machine sees Mullvad's address, and pointing
 * the name there would send players to a stranger's server.
 */
export async function homeAddress() {
    const ipv4 = (ip) => (/^\d{1,3}(\.\d{1,3}){3}$/.test(String(ip)) ? String(ip) : null);
    try {
        const res = await fetch('https://ipv4.am.i.mullvad.net/json', { signal: AbortSignal.timeout(8000) });
        if (res.ok) {
            const j = await res.json();
            if (ipv4(j.ip)) return { ip: j.ip, vpn: Boolean(j.mullvad_exit_ip) };
        }
    } catch {
        /* try the other one */
    }
    try {
        const res = await fetch('https://api.ipify.org?format=json', { signal: AbortSignal.timeout(8000) });
        const { ip } = await res.json();
        if (ipv4(ip)) return { ip, vpn: false };
    } catch {
        /* below */
    }
    throw userError('Could not find this home\'s public address just now.', 502);
}

const VPN_MESSAGE =
    'This machine is on Mullvad, so the internet sees Mullvad\'s address, not your home\'s. The name was left where it was. Disconnect Mullvad on this machine, then press Check now.';

// -------------------------------------------------------------- operations ---

export function status() {
    const c = load();
    return {
        connected: Boolean(token()),
        zones: c.zones ?? [],
        hostname: c.hostname ?? null,
        zoneId: c.zoneId ?? null,
        ip: c.ip ?? null,
        checkedAt: c.checkedAt ?? null,
        changedAt: c.changedAt ?? null,
        problem: c.problem ?? null,
    };
}

export async function connect(raw) {
    const tok = String(raw ?? '').trim();
    if (!tok) throw userError('Paste the API token from Cloudflare first.');
    if (!/^[A-Za-z0-9_-]{20,}$/.test(tok)) throw userError('That does not look like a Cloudflare API token.');
    const zones = await listZones(tok);
    if (!zones.length) {
        throw userError('That token works, but it cannot see any domain. Give it Zone > Zone > Read and Zone > DNS > Edit on your domain, and check the domain shows as Active in Cloudflare.');
    }
    updateEnvFile({ CLOUDFLARE_API_TOKEN: tok });
    save({ ...load(), zones });
    return status();
}

/** Points <subdomain>.<zone> at this home, making or taking over only a record the panel made. */
export async function setName({ zoneId, subdomain }) {
    const tok = token();
    if (!tok) throw userError('Connect Cloudflare first.', 409);
    const c = load();
    const zone = (c.zones ?? []).find((z) => z.id === zoneId);
    if (!zone) throw userError('Pick one of your domains.');
    const sub = String(subdomain ?? '').trim().toLowerCase();
    if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(sub)) {
        throw userError('Use one word for the name, like mc or play: letters, numbers and dashes.');
    }
    const hostname = `${sub}.${zone.name}`;

    const { ip, vpn } = await homeAddress();
    if (vpn) throw userError(VPN_MESSAGE, 409);

    const existing = await findRecords(tok, zone.id, hostname);
    const foreign = existing.filter((r) => !ours(r));
    if (foreign.length) {
        const r = foreign[0];
        throw userError(`${hostname} already has a ${r.type} record pointing at ${r.content}. The panel will not replace a record it did not make: remove it in Cloudflare first, or pick another name.`, 409);
    }

    let record = existing.find(ours);
    const body = { type: 'A', name: hostname, content: ip, proxied: false, ttl: 60, comment: COMMENT };
    record = record
        ? await call(tok, 'PATCH', `/zones/${zone.id}/dns_records/${record.id}`, body)
        : await call(tok, 'POST', `/zones/${zone.id}/dns_records`, body);

    // Moving to a new name: the old one goes, if it is still the panel's.
    if (c.hostname && c.hostname !== hostname && c.recordId && c.zoneId) {
        await removeRecord(tok, c.zoneId, c.recordId).catch(() => {});
    }

    const now = new Date().toISOString();
    save({ ...c, zoneId: zone.id, hostname, recordId: record.id, ip, checkedAt: now, changedAt: now, problem: null });
    return status();
}

async function removeRecord(tok, zoneId, recordId) {
    let record;
    try {
        record = await call(tok, 'GET', `/zones/${zoneId}/dns_records/${recordId}`);
    } catch {
        return false;
    }
    // Repointed by hand since? Then it is someone's now, and it stays.
    if (!ours(record)) return false;
    await call(tok, 'DELETE', `/zones/${zoneId}/dns_records/${recordId}`);
    return true;
}

/** The every-few-minutes check, and the Check now button. */
export async function refresh() {
    const c = load();
    // Written back over what is there now, not over this copy: the checks
    // below take up to a minute of network calls, and a name set, removed or
    // disconnected meanwhile has to stay that way.
    const put = (fields) => {
        const fresh = load();
        if (fresh.recordId !== c.recordId || fresh.hostname !== c.hostname) return;
        save({ ...fresh, ...fields });
    };
    const tok = token();
    if (!tok || !c.hostname || !c.recordId) return status();
    const now = new Date().toISOString();
    let found;
    try {
        found = await homeAddress();
    } catch (err) {
        put({ checkedAt: now, problem: err.message });
        return status();
    }
    if (found.vpn) {
        put({ checkedAt: now, problem: VPN_MESSAGE });
        return status();
    }
    try {
        let changedAt = c.changedAt;
        if (found.ip !== c.ip) {
            const record = await call(tok, 'GET', `/zones/${c.zoneId}/dns_records/${c.recordId}`);
            if (!ours(record)) throw userError(`${c.hostname} was changed in Cloudflare by hand, so the panel no longer moves it. Set the name again here to take it back.`);
            await call(tok, 'PATCH', `/zones/${c.zoneId}/dns_records/${c.recordId}`, { content: found.ip });
            changedAt = now;
        }
        put({ ip: found.ip, checkedAt: now, changedAt, problem: null });
    } catch (err) {
        put({ checkedAt: now, problem: err.message });
    }
    return status();
}

/** Takes the name away again. The token stays, so a new one is a click. */
export async function removeName() {
    const c = load();
    const tok = token();
    if (tok && c.zoneId && c.recordId) await removeRecord(tok, c.zoneId, c.recordId);
    const { hostname, recordId, ip, checkedAt, changedAt, problem, ...rest } = c;
    save(rest);
    return status();
}

/** Removes the name and forgets the token. */
export async function disconnect() {
    await removeName().catch(() => {});
    updateEnvFile({ CLOUDFLARE_API_TOKEN: '' });
    save({});
    return status();
}

export function startWatcher(log = () => {}) {
    const tick = () => refresh().then((s) => s.problem && log(`domain: ${s.problem}`)).catch(() => {});
    setTimeout(tick, 20_000).unref?.();
    setInterval(tick, CHECK_EVERY).unref?.();
}
