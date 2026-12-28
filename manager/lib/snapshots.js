import fs from 'node:fs';
import path from 'node:path';
import { loadManagerConfig, readEnvFile, saveManagerConfig, updateEnvFile } from './store.js';
import { docker, containerState, MINECRAFT_CONTAINER } from './dockerctl.js';
import { IMAGE, DRIVE_GUARD, DRIVE_GONE, briefError, checkDestination, loadBackupConfig } from './drive.js';
import { STACK_HOST, STACK_LOCAL } from './paths.js';
import { rcon } from './minecraft.js';
import { cancelRequested } from './jobs.js';

/**
 * Dated copies of the Minecraft server's data and of the panel's own settings,
 * kept on the backup drive, and putting one of them back.
 *
 * A world is only useful whole and from one moment: one copied while the
 * server was writing it is not a backup of anything. So each is an archive
 * made from a still moment, once a night, and a few of them are kept so that a
 * mistake noticed the day after can still be undone.
 *
 * Everything lives on the drive, under one folder, one folder per service and
 * one per copy, each with a manifest.json saying what it is. Nothing about the
 * copies is remembered anywhere else, deliberately: a machine that has been
 * reinstalled from nothing finds them by looking at the drive, which is the
 * moment they matter most.
 */

/** The folder on the drive. */
export const ROOT = 'Minecraft Panel backups';

// .env keys that belong to this machine rather than to a backup of it.
const MACHINE_KEYS = ['STACK_DIR', 'GUI_PORT', 'MANAGER_BIND'];

/*
 * Each service and how to copy it.
 *
 * `items` are what is taken from the volume (or, for the panel, the stack
 * folder): "." for all of it. `exclude` is what is left out of an archive and
 * left alone on a restore -- caches and downloads the app rebuilds by itself,
 * which would make every copy bigger and slower for nothing.
 */
export const SERVICES = [
    {
        key: 'minecraft',
        label: 'Minecraft',
        what: 'The worlds, the allow list, operators and server settings. The game downloads the rest again by itself.',
        volume: 'minecraft-panel-minecraft-data',
        items: ['.'],
        exclude: ['./cache', './libraries', './versions', './logs'],
        app: MINECRAFT_CONTAINER,
        // The server keeps running and players stay in: it is only told to
        // stop writing the world until the copy is done.
        pauseSaving: true,
    },
    {
        key: 'panel',
        label: 'Panel settings',
        what: 'The panel\'s password, its Cloudflare token and the server\'s settings (.env and conf). Anyone holding the drive can read these, so keep it somewhere safe.',
        hostDir: STACK_HOST,
        items: ['.env', 'conf'],
        exclude: [],
    },
];

const byKey = new Map(SERVICES.map((s) => [s.key, s]));
export const serviceFor = (key) => byKey.get(key) ?? null;

// ------------------------------------------------------------------ config ---

export const NIGHTLY_HOUR = 3;
/*
 * A night that started late still gets its copy -- the machine was off at 3,
 * or the panel was restarting -- but not one that would start mid-morning,
 * while somebody is playing.
 */
const NIGHTLY_UNTIL = 6;

export const DEFAULT_SNAPSHOT_CONFIG = {
    enabled: true,
    keep: 3,
    // Only the ones switched off are listed. A service added later is backed
    // up from the start rather than waiting for somebody to notice a box.
    services: {},
    last: {},
    lastNightly: null,
};

export function loadSnapshotConfig() {
    const saved = loadManagerConfig().snapshots ?? {};
    return { ...DEFAULT_SNAPSHOT_CONFIG, ...saved, services: { ...(saved.services ?? {}) }, last: { ...(saved.last ?? {}) } };
}

export function saveSnapshotConfig(next) {
    const cfg = loadManagerConfig();
    cfg.snapshots = { ...loadSnapshotConfig(), ...next };
    saveManagerConfig(cfg);
    return cfg.snapshots;
}

const recordLast = (key, value) => saveSnapshotConfig({ last: { ...loadSnapshotConfig().last, [key]: value } });

export const isIncluded = (cfg, key) => cfg.services[key] !== false;

export function validateSnapshotConfig(input = {}) {
    const errors = [];
    const out = {};
    if ('enabled' in input) out.enabled = Boolean(input.enabled);
    if ('keep' in input) {
        const keep = Number(input.keep);
        if (!Number.isInteger(keep) || keep < 0 || keep > 30) errors.push('Keep between 0 and 30 copies of each.');
        else out.keep = keep;
    }
    if (input.services && typeof input.services === 'object') {
        out.services = {};
        for (const key of SERVICES.map((s) => s.key)) {
            if (key in input.services) out.services[key] = Boolean(input.services[key]);
        }
    }
    return { cfg: out, errors };
}

// -------------------------------------------------------------- timezone ---

/**
 * Takes on the host's timezone.
 *
 * The panel's container runs on UTC, which made "3 AM" mean 10 PM or 11 PM
 * here, and every copy's folder name an hour nobody recognises. Asked of the
 * host's own files rather than configured: it is already set there, by
 * whoever installed the machine. Node picks up a TZ assigned at runtime.
 */
export async function adoptHostTimezone(log = () => {}) {
    if (process.env.TZ) return process.env.TZ;
    try {
        const { stdout } = await docker(
            ['run', '--rm', '-v', '/:/host:ro', IMAGE, 'sh', '-c', 'cat /host/etc/timezone 2>/dev/null || readlink /host/etc/localtime'],
            { timeoutMs: 30_000 },
        );
        const zone = stdout.trim().split('\n')[0].replace(/^.*zoneinfo\//, '');
        // Throws on a name ICU does not know, which leaves UTC in place.
        new Intl.DateTimeFormat('en-US', { timeZone: zone });
        process.env.TZ = zone;
        log(`backups        : using this machine's timezone, ${zone}`);
        return zone;
    } catch {
        return null;
    }
}

const pad = (n) => String(n).padStart(2, '0');
const localDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
/** A folder name that sorts by time and that NTFS and FAT can both store. */
const stampFor = (d) => `${localDate(d)}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;

const ID_RE = /^([a-z]+)\/(\d{4}-\d{2}-\d{2}_\d{6})(_before-restore)?$/;

// ------------------------------------------------------------------- logs ---

/*
 * Every backup and restore keeps its whole log as a file, in one folder of
 * the install (logs/backups), so the page can say what happened in a line
 * and link to the rest. The Update Queue's copy lives only in memory and only
 * for the last ten jobs; these outlast both.
 *
 * Progress lines are left out: they say nothing once the copy is over.
 */
export const LOG_DIR = path.join(STACK_LOCAL, 'logs', 'backups');
const KEEP_LOGS = 60;
const PROGRESS_LINE = /^\s*[\d,]+B?\s+\d+%/;
export const LOG_NAME_RE = /^\d{4}-\d{2}-\d{2}_\d{6} [a-z -]+\.log$/;

/*
 * The panel runs as root and the folder is the user's, so anything it makes
 * there is given to whoever owns the install -- or the uninstaller, running
 * as that user, could not remove it.
 */
function giveToOwner(p) {
    try {
        const { uid, gid } = fs.statSync(STACK_LOCAL);
        fs.chownSync(p, uid, gid);
    } catch {
        /* not root, or not there: nothing to hand over */
    }
}

function openLog(what) {
    const name = `${stampFor(new Date())} ${what}.log`;
    const file = path.join(LOG_DIR, name);
    try {
        fs.mkdirSync(LOG_DIR, { recursive: true });
        giveToOwner(path.dirname(LOG_DIR));
        giveToOwner(LOG_DIR);
    } catch {
        /* a log that cannot be written is not a reason to stop a backup */
    }
    const write = (text) => {
        const lines = String(text).split('\n').filter((l) => !PROGRESS_LINE.test(l));
        if (!lines.some((l) => l.trim())) return;
        try {
            fs.appendFileSync(file, `${lines.join('\n')}\n`);
        } catch {
            /* as above */
        }
    };
    write(`${new Date().toString()}`);
    return {
        name,
        tee: (onLine) => (line) => {
            onLine(line);
            write(line);
        },
        close() {
            giveToOwner(file);
            try {
                const old = fs.readdirSync(LOG_DIR).filter((n) => LOG_NAME_RE.test(n)).sort().reverse().slice(KEEP_LOGS);
                for (const n of old) fs.rmSync(path.join(LOG_DIR, n), { force: true });
            } catch {
                /* as above */
            }
        },
    };
}

/** The newest logs, newest first. */
export function listLogs() {
    try {
        return fs.readdirSync(LOG_DIR).filter((n) => LOG_NAME_RE.test(n)).sort().reverse();
    } catch {
        return [];
    }
}

export function readLog(name) {
    if (!LOG_NAME_RE.test(String(name))) return null;
    try {
        return fs.readFileSync(path.join(LOG_DIR, name), 'utf8');
    } catch {
        return null;
    }
}

/*
 * A result as the page shows it: a sentence, with any progress output cleaned
 * out on the way rather than left to fill the row.
 */
function tidy(text) {
    if (!text) return text;
    let t = String(text);
    if (/docker exited with code 1(43|37)\b/.test(t)) t = `${t.split(/docker exited with code/)[0]}stopped before it finished.`;
    t = t.replace(/\s*[\d,]+B\s+\d+%\s+[\d.]+[KMGT]?B\/s\s+[\d:]+(\s*\(xfr#\d+, to-chk=\d+\/\d+\))?/g, '').trim();
    return t.length > 280 ? `${t.slice(0, 277)}…` : t;
}

// ------------------------------------------------------- on the drive ---

/*
 * Every command that touches the drive runs in a throwaway container with the
 * drive's mount point at /dest-root and the host root beside it for the guard,
 * which refuses to go on if what is mounted turns out to be the internal disk
 * (a drive pulled since it was checked). Inside, $b is the backups folder and
 * the script's own arguments follow; nothing that varies is part of a script.
 */
function onDrive(target, script, args = [], { mounts = [], readOnly = false, interactive = false } = {}) {
    return [
        'run', '--rm',
        ...(interactive ? ['-i'] : []),
        ...mounts.flatMap((m) => ['-v', m]),
        '-v', `${target.anchor}:/dest-root${readOnly ? ':ro' : ''}`,
        '-v', '/:/host:ro',
        IMAGE, 'sh', '-c',
        `set -eu\n${DRIVE_GUARD}\nb="/dest-root/\${1:+$1/}${ROOT}"\nshift\n${script}`,
        'sh', target.rest, ...args,
    ];
}

/** The nightly drive, or the one named (Back up now's, or the one Restore reads from). */
async function driveTarget(destination = loadBackupConfig().destination) {
    if (!destination) throw new Error('No backup drive is chosen yet. Pick one on the Backups page.');
    return checkDestination(destination);
}

function driveError(err) {
    if (err?.code === DRIVE_GONE) return new Error('The backup drive went away part way through. Plug it back in and try again.');
    return err;
}

/** Which of the services' volumes exist: a server never installed has nothing to copy. */
async function existingVolumes() {
    try {
        const { stdout } = await docker(['volume', 'ls', '--format', '{{.Name}}'], { timeoutMs: 20_000 });
        return new Set(stdout.split('\n').map((l) => l.trim()).filter(Boolean));
    } catch {
        return new Set();
    }
}

const isPresent = (s, volumes) => Boolean(s.hostDir) || volumes.has(s.volume);

const sourceMount = (s, { readOnly }) => `${s.hostDir ?? s.volume}:/vol${readOnly ? ':ro' : ''}`;

/**
 * Every copy on the drive, newest first per service. Read from the drive each
 * time, so it is the truth about what can be restored -- including copies made
 * by an earlier install of this machine.
 */
export async function listCopies({ destination } = {}) {
    const target = await driveTarget(destination);
    const script = [
        '[ -d "$b" ] || exit 0',
        'for d in "$b"/*/*/; do',
        '  d=${d%/}',
        '  case "$d" in *.partial) continue;; esac',
        '  [ -f "$d/manifest.json" ] || continue',
        '  printf "@@%s\\t%s\\n" "${d#$b/}" "$(du -sk "$d" | cut -f1)"',
        '  cat "$d/manifest.json"; echo',
        'done',
    ].join('\n');
    let stdout;
    try {
        ({ stdout } = await docker(onDrive(target, script, [], { readOnly: true }), { timeoutMs: 60_000 }));
    } catch (err) {
        throw driveError(err);
    }
    const out = {};
    for (const chunk of stdout.split('@@').slice(1)) {
        const nl = chunk.indexOf('\n');
        const [id, kb] = chunk.slice(0, nl).split('\t');
        const m = ID_RE.exec(id);
        if (!m || !byKey.has(m[1])) continue;
        let manifest = {};
        try {
            manifest = JSON.parse(chunk.slice(nl + 1).trim());
        } catch {
            continue;
        }
        (out[m[1]] ??= []).push({
            id,
            createdAt: manifest.createdAt ?? null,
            kind: manifest.kind ?? (m[3] ? 'before-restore' : 'manual'),
            bytes: Number(kb) * 1024,
        });
    }
    for (const list of Object.values(out)) list.sort((a, b) => (a.id < b.id ? 1 : -1));
    return out;
}

// ----------------------------------------------------------------- backup ---

async function archive(s, target, file, onLine) {
    // Only what exists is archived -- a panel that has never saved a setting
    // may have no conf folder yet -- and the exclusions go in as a file of patterns.
    const script = [
        'set -o pipefail',
        'out="$b/$1"; printf "%s\\n" "$2" > /tmp/exclude; shift 2',
        'cd /vol',
        'n=$#',
        'for i in "$@"; do [ -e "$i" ] && set -- "$@" "$i"; done',
        'shift $n',
        '[ $# -gt 0 ] || { echo "There is nothing in it to copy." >&2; exit 1; }',
        'tar -czf "$out" --numeric-owner -X /tmp/exclude "$@"',
    ].join('\n');
    await docker(onDrive(target, script, [file, s.exclude.join('\n'), ...s.items], { mounts: [sourceMount(s, { readOnly: true })] }), {
        onLine,
        timeoutMs: 4 * 60 * 60_000,
    });
}

/**
 * Runs `fn` with the service holding still: Minecraft not saving. Whatever
 * was paused is resumed however `fn` ends.
 */
async function heldStill(s, onLine, fn) {
    const running = s.app ? (await containerState(s.app)).running : false;
    if (s.stopWhileCopying && running) {
        onLine(`Stopping ${s.label} while it is copied...`);
        await docker(['stop', '-t', '60', s.app], { timeoutMs: 120_000 });
        try {
            return await fn();
        } finally {
            onLine(`Starting ${s.label} again...`);
            await docker(['start', s.app], { timeoutMs: 120_000 }).catch((err) => onLine(`${s.label} did not start again: ${err.message}`));
        }
    }
    if (s.pauseSaving && running) {
        let paused = false;
        try {
            await rcon('save-off');
            paused = true;
            await rcon('save-all flush', { timeoutMs: 180_000 });
            onLine('The world is saved and paused while it is copied; players can keep playing.');
        } catch {
            onLine('The server did not answer, so the world is copied as it is on disk.');
        }
        try {
            return await fn();
        } finally {
            if (paused) await rcon('save-on').catch(() => onLine('Could not tell the server to start saving again; restart Minecraft.'));
        }
    }
    return fn();
}

/** One copy of one service. Returns its id and size. */
async function copyService(s, target, { kind, onLine }) {
    const now = new Date();
    const id = `${s.key}/${stampFor(now)}${kind === 'before-restore' ? '_before-restore' : ''}`;
    const work = `${id}.partial`;

    // Made beside where it will end up and renamed into place only when
    // whole, so a copy that dies -- the drive pulled, the machine off --
    // leaves a .partial nobody lists rather than a copy that looks fine.
    await docker(onDrive(target, 'rm -rf "$b/$1"; mkdir -p "$b/$1"', [work]), { timeoutMs: 60_000 });
    try {
        onLine(`${s.label}: copying its files...`);
        await heldStill(s, onLine, () => archive(s, target, `${work}/files.tar.gz`, onLine));

        const manifest = {
            format: 1,
            service: s.key,
            label: s.label,
            kind,
            createdAt: now.toISOString(),
            database: null,
            files: 'files.tar.gz',
            items: s.items,
        };
        const { stdout } = await docker(
            onDrive(target, 'printf "%s\\n" "$2" > "$b/$1.partial/manifest.json"\nmv "$b/$1.partial" "$b/$1"\ndu -sk "$b/$1" | cut -f1', [id, JSON.stringify(manifest, null, 2)]),
            { timeoutMs: 120_000 },
        );
        return { id, bytes: Number(stdout.trim()) * 1024 || null };
    } catch (err) {
        await docker(onDrive(target, 'rm -rf "$b/$1"', [work]), { timeoutMs: 120_000 }).catch(() => {});
        throw driveError(err);
    }
}

/**
 * Removes the oldest copies beyond `keep`. Copies made just before a restore
 * are counted on their own, so restoring three times in an evening cannot
 * push the nightly copies off the drive -- and neither kind can push out the
 * other.
 */
/* Which of the kept counts a copy falls in: nightly, made by hand, or saved before a restore. */
export const keepGroup = (kind) => (kind === 'before-restore' ? 'before-restore' : kind === 'nightly' ? 'nightly' : 'manual');

/*
 * Keeps the newest `keep` of each kind of copy, apart: three presses of Back
 * up now in a day used to push out the last three nightly copies, which are
 * the ones there for the mistake noticed the next morning. Also clears away
 * unfinished copies (.partial) a run cut off left behind -- only one job runs
 * at a time, so none of them is still being written.
 */
async function prune(s, target, keep, onLine) {
    const list = [
        '[ -d "$b/$1" ] || exit 0',
        'cd "$b/$1" || exit 0',
        'for d in */; do',
        '  n=${d%/}',
        '  k=$(grep -o \'"kind": *"[a-z-]*"\' "$n/manifest.json" 2>/dev/null | head -n 1 | sed \'s/.*"\\([a-z-]*\\)"$/\\1/\')',
        '  printf "%s\\t%s\\n" "$n" "$k"',
        'done',
    ].join('\n');
    const { stdout } = await docker(onDrive(target, list, [s.key], { readOnly: true }), { timeoutMs: 60_000 });
    const rows = stdout.split('\n').map((l) => l.split('\t')).filter(([n]) => n);
    const copies = rows.filter(([n]) => ID_RE.test(`${s.key}/${n}`));
    const partial = rows.map(([n]) => n).filter((n) => /\.partial$/.test(n) && ID_RE.test(`${s.key}/${n.replace(/\.partial$/, '')}`));
    const old = [];
    for (const group of ['nightly', 'manual', 'before-restore']) {
        const mine = copies
            .filter(([n, k]) => keepGroup(n.endsWith('_before-restore') ? 'before-restore' : k) === group)
            .map(([n]) => n)
            .sort()
            .reverse();
        old.push(...mine.slice(keep));
    }
    if (old.length) onLine(`${s.label}: removing ${old.length} older cop${old.length === 1 ? 'y' : 'ies'} (keeping ${keep} of each kind).`);
    if (partial.length) onLine(`${s.label}: clearing away ${partial.length} unfinished cop${partial.length === 1 ? 'y' : 'ies'} an earlier run left.`);
    if (!old.length && !partial.length) return;
    await docker(onDrive(target, 'cd "$b/$1"; shift; for d in "$@"; do rm -rf "./$d"; done', [s.key, ...old, ...partial]), { timeoutMs: 10 * 60_000 });
}

/**
 * Removes, for each service, the copies beyond what is kept now. Run when the
 * number is lowered, after the page has listed what will go and been told
 * yes, rather than leaving it for the next night to do unseen.
 */
export async function removeExtraCopies({ destinations = [], onLine = () => {} } = {}) {
    const { keep } = loadSnapshotConfig();
    // The drives the page listed and was told yes for: the nightly one unless named.
    const drives = destinations.length ? [...new Set(destinations)] : [loadBackupConfig().destination];
    for (const where of drives) {
        const target = await driveTarget(where);
        onLine(`\n> ${where}`);
        for (const s of SERVICES) {
            if (cancelRequested()) break;
            await prune(s, target, keep, onLine);
        }
    }
    onLine(keep ? `Done. Each keeps at most ${keep} cop${keep === 1 ? 'y' : 'ies'}.` : 'Done. No dated copies are left on the drive.');
}

/**
 * Copies every service that is switched on and installed (or just `only`).
 * One failing does not stop the rest; the job fails at the end, naming them.
 */
export async function backUp(opts = {}) {
    const log = openLog(opts.kind === 'nightly' ? 'nightly backup' : opts.only ? `backup ${opts.only}` : 'backup');
    const onLine = log.tee(opts.onLine ?? (() => {}));
    try {
        return await backUpEach({ ...opts, onLine, logName: log.name });
    } catch (err) {
        onLine(`\n${err.message}`);
        throw err;
    } finally {
        log.close();
    }
}

async function backUpEach({ kind = 'manual', only = null, destination, onLine = () => {}, logName = null } = {}) {
    const where = destination || loadBackupConfig().destination;
    const target = await driveTarget(where);
    const cfg = loadSnapshotConfig();
    const volumes = await existingVolumes();
    // Keeping none means no dated copies at all.
    if (cfg.keep === 0) {
        if (only) throw new Error('Dated copies are switched off (keep the last 0), so there is nothing to back up.');
        onLine('Dated copies are switched off (keep the last 0), so nothing is backed up.');
        return { copied: 0 };
    }
    const chosen = only ? [serviceFor(only)].filter(Boolean) : SERVICES.filter((s) => isIncluded(cfg, s.key));

    const failed = [];
    let copied = 0;

    for (const s of chosen) {
        // Cancel ends the step that is running; this is what stops the rest.
        if (cancelRequested()) break;
        if (!isPresent(s, volumes)) {
            if (only) throw new Error(`${s.label} is not installed, so there is nothing to back up.`);
            continue;
        }
        onLine(`\n> ${s.label}`);
        try {
            const { id, bytes } = await copyService(s, target, { kind, onLine });
            await prune(s, target, cfg.keep, onLine).catch((err) => onLine(`Could not remove older copies: ${err.message}`));
            recordLast(s.key, { at: new Date().toISOString(), ok: true, id, bytes, result: 'Backed up.', log: logName });
            onLine(`${s.label}: done.`);
            copied += 1;
        } catch (err) {
            if (cancelRequested()) {
                // Its earlier copies are untouched -- older ones are only
                // removed after a new one is whole -- so there is nothing to
                // warn about beyond tonight's not being there.
                recordLast(s.key, { at: new Date().toISOString(), ok: false, result: 'Cancelled before it finished. Its earlier copies are still on the drive.', log: logName });
                onLine(`${s.label}: cancelled. Nothing it already had on the drive was touched.`);
                break;
            }
            const said = briefError(err);
            recordLast(s.key, { at: new Date().toISOString(), ok: false, result: said, log: logName });
            onLine(`${s.label}: failed. ${said}`);
            failed.push(s.label);
            // Nothing else will get further on a drive that has gone.
            if (/drive went away|not on a drive of its own/.test(err.message)) break;
        }
    }
    if (failed.length) throw new Error(`Could not back up ${failed.join(', ')}. The log says why.`);
    onLine(`\n${copied ? `Backed up ${copied} item${copied === 1 ? '' : 's'} to ${where}/${ROOT}.` : 'Nothing to do: nothing is switched on to back up.'}`);
    return { copied };
}

// ---------------------------------------------------------------- restore ---

async function unpack(s, target, id, onLine) {
    // Whole-volume services lose everything but what the archive leaves out
    // (caches, logs), then take the archive. The panel's settings lose only
    // the items the archive has, so the rest of the install folder stays.
    const whole = s.items.includes('.');
    const script = [
        'src="$b/$1/files.tar.gz"; printf "%s\\n" "$2" > /tmp/exclude; shift 2',
        '[ -f "$src" ] || { echo "This copy has no files archive." >&2; exit 1; }',
        // Read through once before anything is removed: a damaged archive is
        // found while the current data is still all there.
        'gzip -t "$src" || { echo "This copy is damaged, so nothing was changed." >&2; exit 1; }',
        'cd /vol',
        whole
            ? 'for e in ./* ./.[!.]* ./..?*; do [ -e "$e" ] || continue; grep -qxF "$e" /tmp/exclude && continue; rm -rf "$e"; done'
            : 'for i in "$@"; do rm -rf "./$i"; done',
        'tar -xzf "$src" --numeric-owner -C /vol',
    ].join('\n');
    await docker(onDrive(target, script, [id, s.exclude.join('\n'), ...s.items], { mounts: [sourceMount(s, { readOnly: false })], readOnly: true }), {
        onLine,
        timeoutMs: 4 * 60 * 60_000,
    });
}

/**
 * Puts one copy back.
 *
 * First, unless asked not to, the service as it is now is copied, so that the
 * restore itself can be undone from the same list. Then the service is
 * stopped, its data replaced, and started again if it was running.
 *
 * `restartPanel` is called for the panel's own settings, which are only read
 * when the panel starts.
 */
export async function restore(opts) {
    const key = String(opts?.id ?? '').split('/')[0];
    const log = openLog(`restore ${byKey.has(key) ? key : 'unknown'}`);
    const onLine = log.tee(opts.onLine ?? (() => {}));
    try {
        return await restoreOne({ ...opts, onLine });
    } catch (err) {
        onLine(`\n${err.message}`);
        throw err;
    } finally {
        log.close();
    }
}

async function restoreOne({ id, saveFirst = true, destination, onLine = () => {}, restartPanel = async () => {} }) {
    const m = ID_RE.exec(String(id ?? ''));
    const s = m && serviceFor(m[1]);
    if (!s) throw new Error('That is not a backup this panel made.');
    const target = await driveTarget(destination);

    const copies = (await listCopies({ destination }))[s.key] ?? [];
    const copy = copies.find((c) => c.id === id);
    if (!copy) throw new Error('That copy is not on the drive any more.');

    if (saveFirst) {
        onLine(`\n> Saving ${s.label} as it is now, so this can be undone`);
        try {
            const saved = await copyService(s, target, { kind: 'before-restore', onLine });
            // At least the one just made: it is what undoes this restore.
            await prune(s, target, Math.max(1, loadSnapshotConfig().keep), onLine).catch(() => {});
            onLine(`Saved as ${saved.id}.`);
        } catch (err) {
            throw new Error(
                `Could not save ${s.label} as it is now (${err.message}), so nothing was restored. ` +
                    'If it is broken badly enough that it cannot be copied, restore again without saving it first.',
            );
        }
    }

    onLine(`\n> Restoring ${s.label} from ${new Date(copy.createdAt).toLocaleString()}`);
    const wasRunning = s.app ? (await containerState(s.app)).running : false;
    if (wasRunning) {
        onLine(`Stopping ${s.label}...`);
        await docker(['stop', '-t', '120', s.app], { timeoutMs: 180_000 });
    }

    // This machine's own .env values, kept through a restore of the panel's
    // settings: a copy made on another machine, or in another folder, would
    // otherwise bring the panel back pointing at a folder that is not there.
    const here = s.key === 'panel' ? readEnvFile() : {};
    try {
        onLine('Putting the files back...');
        await unpack(s, target, id, onLine);
        if (s.key === 'panel') {
            updateEnvFile(Object.fromEntries(MACHINE_KEYS.filter((k) => here[k] !== undefined).map((k) => [k, here[k]])));
        }
    } catch (err) {
        // Started again either way: a half-restored app that is running says
        // what is wrong with it, one left stopped only says it is stopped.
        if (wasRunning) await docker(['start', s.app], { timeoutMs: 120_000 }).catch(() => {});
        throw driveError(err);
    }

    if (s.key === 'panel') {
        onLine('Restarting the panel so it reads its restored settings. This page reconnects by itself.');
        await restartPanel();
        return { id };
    }

    if (wasRunning) {
        onLine(`Starting ${s.label}...`);
        await docker(['start', s.app], { timeoutMs: 120_000 });
    }

    onLine(`\n${s.label} is restored.`);
    return { id };
}

// ----------------------------------------------------------------- status ---

export async function status() {
    const cfg = loadSnapshotConfig();
    const volumes = await existingVolumes();
    return {
        config: { enabled: cfg.enabled, keep: cfg.keep, hour: NIGHTLY_HOUR, timezone: process.env.TZ || 'UTC' },
        logs: listLogs().slice(0, 20),
        logFolder: path.join(STACK_HOST, 'logs', 'backups'),
        nextRunAt: nextRun(cfg),
        root: ROOT,
        services: SERVICES.map((s) => ({
            key: s.key,
            label: s.label,
            what: s.what,
            present: isPresent(s, volumes),
            included: isIncluded(cfg, s.key),
            last: cfg.last[s.key] ? { ...cfg.last[s.key], result: tidy(cfg.last[s.key].result) } : null,
        })),
    };
}

function nextRun(cfg) {
    if (!cfg.enabled || !loadBackupConfig().destination) return null;
    const now = new Date();
    const at = new Date(now);
    at.setHours(NIGHTLY_HOUR, 0, 0, 0);
    if (cfg.lastNightly === localDate(now) || now.getHours() >= NIGHTLY_UNTIL) at.setDate(at.getDate() + 1);
    else if (now > at) return now.toISOString();
    return at.toISOString();
}

// --------------------------------------------------------------- schedule ---

let timer = null;

/**
 * Once a minute, asks whether tonight's copy is due. Marked as done before it
 * runs, so a run that fails is reported and not retried every minute until
 * six; the next night tries again.
 */
export function schedule(enqueue, log = () => {}) {
    if (timer) clearInterval(timer);
    const tick = () => {
        try {
            const cfg = loadSnapshotConfig();
            if (!cfg.enabled || !loadBackupConfig().destination) return;
            const now = new Date();
            if (now.getHours() < NIGHTLY_HOUR || now.getHours() >= NIGHTLY_UNTIL) return;
            const today = localDate(now);
            if (cfg.lastNightly === today) return;
            saveSnapshotConfig({ lastNightly: today });
            enqueue();
        } catch (err) {
            log(`backups        : ${err.message}`);
        }
    };
    timer = setInterval(tick, 60_000);
    timer.unref?.();
}
