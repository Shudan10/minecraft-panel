import { loadManagerConfig, saveManagerConfig } from './store.js';
import { docker } from './dockerctl.js';
import { isSafeHostPath } from './apps.js';

/**
 * The backup drive: which one, whether it is really plugged in, and the last
 * look at it that every write to it makes.
 *
 * The backups themselves -- dated copies of the world and of the panel's own
 * settings -- are made by snapshots.js. This is the part they share: finding
 * drives, refusing a destination that is really the internal disk, and the
 * guard a throwaway container runs before it writes anything.
 */

export const IMAGE = 'minecraft-panel/manager:1';

/** Where removable drives appear once the desktop has mounted them. */
const SEARCH_ROOTS = ['/media', '/run/media', '/mnt'];

export const DEFAULT_BACKUP_CONFIG = {
    // The drive the nightly copies go to.
    destination: '',
    // The drive Back up now was last pointed at, offered again next time.
    manualDestination: '',
};

/**
 * A failed copy in a sentence or two.
 *
 * Progress lines are dropped and only the last few that say something are
 * kept. 143 and 137 are the copy being stopped (TERM, KILL), which is what
 * Cancel does, not a fault.
 */
export function briefError(err) {
    if (err?.code === 143 || err?.code === 137) return 'Stopped before it finished.';
    const text = `${err?.stderr ?? ''}\n${err?.stdout ?? ''}`;
    const lines = text
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l && !/^[\d,]+B?\s+\d+%/.test(l) && !/^(sent|total size|Number of|Total |Literal|Matched|File list|Number|Speedup)/i.test(l));
    const said = lines.slice(-3).join(' ');
    return said || String(err?.message ?? err).split('\n')[0].slice(0, 300);
}

export function loadBackupConfig() {
    const cfg = loadManagerConfig();
    const saved = { ...(cfg.backup ?? {}) };
    const str = (v) => (typeof v === 'string' ? v : '');
    return { ...DEFAULT_BACKUP_CONFIG, destination: str(saved.destination), manualDestination: str(saved.manualDestination) };
}

export function saveBackupConfig(next) {
    const cfg = loadManagerConfig();
    cfg.backup = { ...loadBackupConfig(), ...next };
    saveManagerConfig(cfg);
    return cfg.backup;
}

/**
 * Drives currently plugged in, with how much room each has.
 *
 * The host's mount table is not visible from in here, and neither are its
 * disks. What is reachable is the filesystem itself, through a throwaway
 * container with the host root mounted read-only -- so this looks where desktop
 * Linux actually mounts removable media and reports what it finds. `df` against
 * a bind-mounted path reports the underlying filesystem, so the free space is
 * the drive's own rather than the container's.
 */
export async function listDestinations() {
    // Two things have to be excluded or the list is worse than useless.
    //
    // /media and /media/<user> are directories on the internal disk that other
    // things get mounted *under*. They look like drives to a glob, and backing
    // up to one copies the disk onto itself. They are recognised by sharing a
    // filesystem with the host root.
    //
    // And an optical disc is a mounted filesystem with a size, so a Blu-ray
    // left in the drive is offered as a destination with 0 bytes free. It is
    // excluded by filesystem type rather than by writability: this probe mounts
    // the host read-only and runs as root, so `test -w` answers yes to
    // everything and discriminates nothing.
    const script =
        `root_fs=$(df -P /host 2>/dev/null | awk 'NR==2 {print $1}')\n` +
        SEARCH_ROOTS.map((r) => `
        for d in /host${r}/*/ /host${r}/*/*/; do
          [ -d "$d" ] || continue
          case "$d" in */lost+found/) continue;; esac
          set -- $(df -PT "$d" 2>/dev/null | awk 'NR==2 {print $1" "$2}')
          [ "$1" = "$root_fs" ] && continue
          case "$2" in iso9660|udf|squashfs|tmpfs|devtmpfs|overlay) continue;; esac
          df -P -k "$d" 2>/dev/null | awk -v p="$d" 'NR==2 {print p"\\t"$2"\\t"$4}'
        done`).join('\n');

    try {
        const { stdout } = await docker(
            ['run', '--rm', '-v', '/:/host:ro', IMAGE, 'sh', '-c', script],
            { timeoutMs: 30_000 },
        );
        const seen = new Set();
        const out = [];
        for (const line of stdout.split('\n')) {
            const [raw, totalK, freeK] = line.split('\t');
            if (!raw || !totalK) continue;
            // Back to the path as the host knows it, and without the trailing
            // slash the shell glob leaves behind.
            const path = raw.replace(/^\/host/, '').replace(/\/+$/, '');
            if (!path || seen.has(path)) continue;
            // Anything on the root filesystem is this machine's own disk, not a
            // drive plugged into it. Offering it would make "back up" mean
            // "copy to the disk you are backing up", which protects nothing.
            seen.add(path);
            out.push({ path, total: Number(totalK) * 1024, free: Number(freeK) * 1024 });
        }
        return out;
    } catch {
        return [];
    }
}

/** A drive path as given, checked; '' for none. Pushes what is wrong onto errors. */
export function checkDrivePath(raw, errors) {
    // It becomes a bind mount, where a colon splits it into source and target,
    // and it is handed to scripts in throwaway containers, where quotes, $ and
    // backslashes do not belong.
    const dest = String(raw ?? '').trim().replace(/\/+$/, '');
    if (dest && !dest.startsWith('/')) errors.push('The destination has to be a full path starting with /.');
    else if (dest.split('/').includes('..')) errors.push('The destination contains "..", so write the real path instead.');
    else if (dest && !isSafeHostPath(dest)) {
        errors.push('The destination contains a character that cannot be used in a folder path here (quotes, colons, $, ` or backslashes, or a line break).');
    } else return dest;
    return null;
}

/** Only the keys given are changed: the nightly drive and Back up now's are set apart. */
export function validateBackupConfig(input) {
    const errors = [];
    const out = {};
    for (const key of ['destination', 'manualDestination']) {
        if (!(key in input)) continue;
        const dest = checkDrivePath(input[key], errors);
        if (dest !== null) out[key] = dest;
    }
    return { cfg: out, errors };
}

/*
 * Is the drive actually there?
 *
 * A path existing proves nothing. /media/<user> is a folder on the internal
 * disk that drives get mounted *under*, so it is there whether or not anything
 * is plugged in -- and the old check, which only asked whether the
 * destination's parent existed, was satisfied by exactly that folder. With the
 * drive unplugged the backup then ran, onto the internal disk it exists to
 * protect, and reported success.
 *
 * So the question is which filesystem the destination would land on. Walk up
 * from it to the nearest folder that exists -- the destination itself once it
 * has been made, the drive's mount point before that -- and that folder has to
 * be on a different filesystem from the host's root. A drive that is not
 * plugged in leaves only folders on the root filesystem to find, and is
 * refused.
 *
 * Two ways of telling filesystems apart, and either one matching is a refusal:
 * the device number `stat` reports, and the device `df` names. The first alone
 * is fooled by btrfs, which gives every subvolume its own device number while
 * they all live on one disk -- /home on Fedora is a different st_dev from / and
 * the same disk entirely.
 *
 * The path is an argument to the script, never part of it.
 */
const ANCHOR_SCRIPT = [
    'd="/host$1"',
    'while [ ! -e "$d" ]; do d=$(dirname "$d"); done',
    '[ -d "$d" ] || { echo "notdir"; exit 0; }',
    'fs() { df -P "$1" 2>/dev/null | awk \'NR==2 {print $1}\'; }',
    'echo "anchor=${d#/host}"',
    'echo "rootdev=$(stat -c %d /host)"',
    'echo "dev=$(stat -c %d "$d")"',
    'echo "rootfs=$(fs /host)"',
    'echo "fs=$(fs "$d")"',
].join('\n');

/**
 * Where a run would write, once it is known to be a drive: the folder to
 * mount, and the rest of the path below it. Throws, with what to do, when the
 * destination is not on a drive of its own.
 */
export async function checkDestination(destination) {
    if (!isSafeHostPath(destination) || !destination.startsWith('/') || destination === '/') {
        throw new Error(`${destination || 'The destination'} is not a folder this can back up to.`);
    }
    let stdout;
    try {
        ({ stdout } = await docker(['run', '--rm', '-v', '/:/host:ro', IMAGE, 'sh', '-c', ANCHOR_SCRIPT, 'sh', destination], {
            timeoutMs: 30_000,
        }));
    } catch (err) {
        throw new Error(`Could not look at ${destination} on this machine: ${err.message}`);
    }
    if (stdout.includes('notdir')) throw new Error(`${destination} is a file, not a folder.`);
    const facts = Object.fromEntries(
        stdout
            .split('\n')
            .map((l) => l.split('='))
            .filter((kv) => kv.length >= 2)
            .map(([k, ...v]) => [k.trim(), v.join('=').trim()]),
    );
    const anchor = facts.anchor || '/';
    const sameDisk =
        anchor === '/' ||
        !facts.dev ||
        facts.dev === facts.rootdev ||
        (facts.fs && facts.fs === facts.rootfs);
    if (sameDisk) {
        throw new Error(
            `${destination} is not on a drive of its own: the nearest folder of it that exists, ${anchor}, is on this machine's internal disk. ` +
                'If it is a removable drive, plug it in and open it once so the system mounts it.',
        );
    }
    // What is left below the mount, made by the copy if it is not there yet.
    const rest = destination === anchor ? '' : destination.slice(anchor.length).replace(/^\/+/, '');
    return { anchor, rest };
}

/*
 * The code a throwaway container exits with when the drive turned out not to be
 * there after all: between the check above and a copy starting, the drive can
 * be pulled, and Docker answers a missing bind source by making an empty folder
 * on the internal disk and mounting that.
 */
export const DRIVE_GONE = 90;

/**
 * The last look at the drive, as shell, for any throwaway container that has
 * the drive's mount point at /dest-root and the host root at /host. Used by
 * every backup and restore in snapshots.js.
 */
export const DRIVE_GUARD = [
    'fs() { df -P "$1" 2>/dev/null | awk \'NR==2 {print $1}\'; }',
    'if [ "$(stat -c %d /dest-root)" = "$(stat -c %d /host)" ] || [ "$(fs /dest-root)" = "$(fs /host)" ]; then',
    `  echo "The backup drive is not mounted any more, so nothing was written." >&2; exit ${DRIVE_GONE}`,
    'fi',
].join('\n');
