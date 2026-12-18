import fs from 'node:fs';
import path from 'node:path';
import { COMPOSE_FILE, CONF_DIR } from './paths.js';
import { readJson, writeJson, updateEnvFile, readEnvFile } from './store.js';
import { builtOn, envMap, resolveTag } from './registry.js';

/**
 * The application this panel runs: one Minecraft server.
 *
 * It lives behind a compose profile, so it does not exist until it is
 * installed, and it declares everything the rest of the panel needs to know
 * about it: which services it is made of, which container decides whether it
 * is installed, and which of its ports are published to the host.
 *
 * Kept as a table of one rather than folded into the code that uses it: the
 * routes, the lifecycle units and the update checks all look an app up by key.
 */

export const APPS_STATE_FILE = path.join(CONF_DIR, 'apps.json');
export const APPS_PORTS_OVERRIDE = path.join(CONF_DIR, 'apps-ports.yml');

export const APPS = {
    minecraft: {
        label: 'Minecraft',
        // Pulled, not built: itzg/minecraft-server is the image nearly every
        // self-hosted server runs, and it fetches the server itself (Paper) and
        // the Bedrock bridge (Geyser and Floodgate) when it starts.
        profile: 'minecraft',
        services: ['minecraft'],
        container: 'quickstart-home-minecraft',
        ports: {
            java: { port: 25565, label: 'Java Edition', hostPort: 25565, protocol: 'tcp' },
            bedrock: { port: 19132, label: 'Bedrock Edition', hostPort: 19132, protocol: 'udp' },
        },
    },
};

export const DEFAULT_APPS_CONFIG = {
    minecraft: {
        enabled: false,
        // Mojang's licence, which the server refuses to start without. Off
        // until the person running it ticks the box: agreeing to somebody's
        // terms is theirs to do, not a default.
        eula: false,
        // The ports a game client assumes when none is typed. Moving either
        // works, but then everybody has to type it.
        javaPort: 25565,
        bedrockPort: 19132,
        // LATEST follows each new release as Paper supports it, which is also
        // what keeps Bedrock working: Geyser tracks the newest Java version.
        version: 'LATEST',
        memory: '2G',
        motd: 'A Minecraft server at home',
        gamemode: 'survival',
        difficulty: 'easy',
        hardcore: false,
        pvp: true,
        maxPlayers: 10,
        viewDistance: 10,
        simulationDistance: 10,
        spawnProtection: 16,
        allowNether: true,
        allowFlight: false,
        commandBlocks: false,
        forceGamemode: false,
        // Java players must own the game, checked with Mojang. Bedrock players
        // sign in with Xbox through Floodgate whatever this says.
        onlineMode: true,
        // Lets Xbox, PlayStation and Switch players in, through the Friends
        // tab. Off by default because it signs a Microsoft account into the
        // server, and which account that is should be somebody's decision.
        consoles: false,
        // The folder in the data volume that is the world. Changed from the
        // Worlds page, and always a folder name: see MINECRAFT_WORLD_RE.
        level: 'world',
        // Only read when the world is first made.
        seed: '',
        levelType: 'minecraft:normal',
    },
};

/**
 * A world's folder name. It goes through .env and server.properties and sits
 * beside the server's own folders, so it stays plain.
 */
export const MINECRAFT_WORLD_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;
export const MINECRAFT_RESERVED_FOLDERS = new Set(['plugins', 'libraries', 'logs', 'versions', 'config', 'cache']);

/** What the Minecraft settings can be. The page builds its menus from the same words. */
export const MINECRAFT_CHOICES = {
    gamemode: ['survival', 'creative', 'adventure', 'spectator'],
    difficulty: ['peaceful', 'easy', 'normal', 'hard'],
    memory: ['1G', '2G', '3G', '4G', '6G', '8G', '12G', '16G'],
    levelType: ['minecraft:normal', 'minecraft:flat', 'minecraft:large_biomes', 'minecraft:amplified'],
};

/**
 * Host ports the stack already publishes, so the server cannot be pointed at
 * one of them. Docker's own error for this arrives long after the button was
 * pressed and reads like an internal fault, which is no help at all when the
 * fix is simply to pick another number.
 */
export function reservedHostPorts() {
    // Read from .env as well as this process's environment: the panel's port
    // can be moved, and .env is what the next start of this container uses.
    const panel = Number(readEnvFile().GUI_PORT || process.env.GUI_PORT || 8420);
    return new Map([[panel, 'this control panel']]);
}

export function loadAppsConfig() {
    const stored = readJson(APPS_STATE_FILE, {});

    // Defaults are filled in per app and per key, not just when the whole file
    // is missing: a file written before a setting existed has no key for it,
    // and returning that as-is hands the page a config with a hole in it.
    const cfg = structuredClone(DEFAULT_APPS_CONFIG);
    for (const [name, defaults] of Object.entries(DEFAULT_APPS_CONFIG)) {
        cfg[name] = { ...defaults, ...(stored[name] ?? {}) };
    }
    return cfg;
}

export const saveAppsConfig = (cfg) => writeJson(APPS_STATE_FILE, cfg);

// ------------------------------------------------------------- validation --

// A host path has to be absolute and safe to hand to a bind mount and to the
// scripts in throwaway containers. Spaces are allowed -- "My Drive" is an
// ordinary name -- but quotes, colons, newlines and control characters are not,
// and nor are $, ` or a backslash: compose interpolates $NAME, a backslash is
// an escape inside a double-quoted string, and a backtick has no business in a
// path that travels through shell scripts.
const HOST_PATH_RE = /^\/[^\0-\x1f\x7f"':$`\\]*$/;

/** Whether a host path can be mounted and handed to a script safely. */
export const isSafeHostPath = (p) => typeof p === 'string' && HOST_PATH_RE.test(p) && !p.split('/').includes('..');

/**
 * Checks a whole apps document and returns the clean version of it.
 */
export function validateAppsConfig(input) {
    const errors = [];
    const cfg = structuredClone(DEFAULT_APPS_CONFIG);
    validateMinecraft(input.minecraft ?? {}, cfg, errors);
    return { cfg, errors };
}

/*
 * The server's message under its name in the multiplayer list. It travels
 * through .env unquoted, where a # starts a comment and a $ starts a variable,
 * so those are kept out along with line breaks. An apostrophe is fine except
 * as the first character, where compose would read it as an opening quote --
 * "Bob's world" is the message half of all servers want. The section sign is
 * allowed: it is how Minecraft writes colours (§a is green).
 */
const MOTD_RE = /^(?!')[\p{L}\p{N} .,!?&()\-:+*@%/§|~^_<>[\]{}']{0,59}$/u;
const SEED_RE = /^[A-Za-z0-9_-]{0,32}$/;
const MC_VERSION_RE = /^(LATEST|\d+\.\d+(\.\d+)?)$/;

function validateMinecraft(m, cfg, errors) {
    const d = DEFAULT_APPS_CONFIG.minecraft;
    const out = cfg.minecraft;
    const bool = (key) => (m[key] === undefined ? d[key] : Boolean(m[key]));
    const pick = (key, label) => {
        const value = String(m[key] ?? d[key]);
        if (MINECRAFT_CHOICES[key].includes(value)) return value;
        errors.push(`${label} must be one of: ${MINECRAFT_CHOICES[key].join(', ')}.`);
        return d[key];
    };
    const int = (key, label, lo, hi) => {
        const value = Number(m[key] ?? d[key]);
        if (Number.isInteger(value) && value >= lo && value <= hi) return value;
        errors.push(`${label} must be a whole number from ${lo} to ${hi}.`);
        return d[key];
    };

    out.enabled = Boolean(m.enabled);
    out.eula = Boolean(m.eula);
    for (const key of ['hardcore', 'pvp', 'allowNether', 'allowFlight', 'commandBlocks', 'forceGamemode', 'onlineMode', 'consoles']) {
        out[key] = bool(key);
    }
    out.gamemode = pick('gamemode', 'Game mode');
    out.difficulty = pick('difficulty', 'Difficulty');
    out.memory = pick('memory', 'Memory');
    out.levelType = pick('levelType', 'World type');
    out.maxPlayers = int('maxPlayers', 'Max players', 1, 200);
    out.viewDistance = int('viewDistance', 'View distance', 3, 32);
    out.simulationDistance = int('simulationDistance', 'Simulation distance', 3, 32);
    out.spawnProtection = int('spawnProtection', 'Spawn protection', 0, 256);

    const version = String(m.version ?? d.version).trim().toUpperCase();
    if (!MC_VERSION_RE.test(version)) errors.push('Minecraft version is LATEST or a release number like 1.21.4.');
    else out.version = version;

    const motd = String(m.motd ?? d.motd).trim();
    if (!MOTD_RE.test(motd)) {
        errors.push('The server message can be up to 59 characters, without double quotes, #, $ or line breaks, and cannot start with an apostrophe.');
    } else {
        out.motd = motd;
    }

    const level = String(m.level ?? d.level).trim();
    if (!MINECRAFT_WORLD_RE.test(level) || MINECRAFT_RESERVED_FOLDERS.has(level)) errors.push(`"${level}" cannot be a world's folder name.`);
    else out.level = level;

    const seed = String(m.seed ?? '').trim();
    if (!SEED_RE.test(seed)) errors.push('A seed is a number or a word: letters, digits, - and _, up to 32 of them.');
    else out.seed = seed;

    // The Java port is TCP, so it shares a space with the panel's own; the
    // Bedrock port is UDP, which nothing else in this stack uses.
    const jport = Number(m.javaPort ?? d.javaPort);
    const jtaken = reservedHostPorts().get(jport);
    if (!Number.isInteger(jport) || jport < 1024 || jport > 65535) {
        errors.push('The Java Edition port must be between 1024 and 65535.');
    } else if (jtaken) {
        errors.push(`Port ${jport} is already used by ${jtaken}, so Minecraft cannot take it.`);
    } else {
        out.javaPort = jport;
    }

    const bport = Number(m.bedrockPort ?? d.bedrockPort);
    if (!Number.isInteger(bport) || bport < 1024 || bport > 65535) {
        errors.push('The Bedrock Edition port must be between 1024 and 65535.');
    } else {
        out.bedrockPort = bport;
    }
}

/**
 * Reasons the server cannot be switched on right now. Without the licence
 * accepted the server prints one line and exits, and a switch that flips on
 * and straight back off explains nothing.
 */
export function appBlockers(name, cfg = loadAppsConfig()) {
    if (name === 'minecraft' && !cfg.minecraft?.eula) {
        return ["Minecraft only starts once you have accepted Mojang's EULA. Tick the box under Settings."];
    }
    return [];
}

// ------------------------------------------------------------------ env ---

/** Writes the settings the compose file reads for the server. */
export function writeAppsEnv(cfg) {
    updateEnvFile(minecraftEnv(cfg.minecraft));
}

/**
 * The Minecraft settings, as the variables the image turns into
 * server.properties on every start.
 *
 * Every start rather than once, which is what makes these settings and not
 * suggestions: change the difficulty here and the next start has it. The one
 * exception is the world's shape -- seed and type are only read the first time
 * a world is made, which the page says next to them.
 */
function minecraftEnv(m) {
    const yes = (v) => (v ? 'true' : 'false');
    return {
        MINECRAFT_EULA: m.eula ? 'TRUE' : 'FALSE',
        MINECRAFT_VERSION: m.version,
        MINECRAFT_LEVEL: m.level,
        MINECRAFT_MEMORY: m.memory,
        MINECRAFT_MOTD: m.motd,
        MINECRAFT_MODE: m.gamemode,
        MINECRAFT_DIFFICULTY: m.difficulty,
        MINECRAFT_HARDCORE: yes(m.hardcore),
        MINECRAFT_PVP: yes(m.pvp),
        MINECRAFT_MAX_PLAYERS: String(m.maxPlayers),
        MINECRAFT_VIEW_DISTANCE: String(m.viewDistance),
        MINECRAFT_SIMULATION_DISTANCE: String(m.simulationDistance),
        MINECRAFT_SPAWN_PROTECTION: String(m.spawnProtection),
        MINECRAFT_ALLOW_NETHER: yes(m.allowNether),
        MINECRAFT_ALLOW_FLIGHT: yes(m.allowFlight),
        MINECRAFT_COMMAND_BLOCKS: yes(m.commandBlocks),
        MINECRAFT_FORCE_GAMEMODE: yes(m.forceGamemode),
        MINECRAFT_ONLINE_MODE: yes(m.onlineMode),
        MINECRAFT_SEED: m.seed,
        MINECRAFT_LEVEL_TYPE: m.levelType,
    };
}

// -------------------------------------------------------------- port file --

/**
 * Whether the base compose file actually defines a service.
 *
 * This override is merged into every compose command, so a block naming a
 * service the base file has never heard of does not break one app: it makes the
 * whole project invalid ("neither an image nor a build context specified"), and
 * every compose call the panel makes stops working.
 *
 * That state is reachable whenever the manager is newer than the stack files on
 * disk, which is exactly what an update looks like from the inside. Skipping the
 * block is the graceful version: the server cannot publish a port until its
 * service exists, and nothing else is affected.
 */
function composeDefines(service) {
    try {
        return new RegExp(`^\\s{2}${service}:\\s*$`, 'm').test(fs.readFileSync(COMPOSE_FILE, 'utf8'));
    } catch {
        // Unreadable compose file: write nothing rather than risk poisoning it.
        return false;
    }
}

export function renderAppsPortsOverride(cfg) {
    const header = [
        '# Generated by the Quick Start Home panel - edits here are overwritten.',
        '#',
        '# The ports the Minecraft server is published on, which are only knowable',
        '# once somebody has said so.',
    ];
    const blocks = [];
    const published = { minecraft: [] };

    if (composeDefines('minecraft')) {
        // Always published: a game server nobody can connect to is not a
        // setting anyone wants. Java on TCP, Bedrock on UDP, and the container
        // side of each stays at the default so neither Paper nor Geyser needs
        // its own configuration touched when the host side moves.
        blocks.push('  minecraft:');
        blocks.push('    ports:');
        blocks.push(`      - "0.0.0.0:${cfg.minecraft.javaPort}:25565/tcp"`);
        blocks.push(`      - "0.0.0.0:${cfg.minecraft.bedrockPort}:19132/udp"`);
        published.minecraft = [cfg.minecraft.javaPort, cfg.minecraft.bedrockPort];
    }

    // `services:` is only written when something goes under it. A bare
    // `services:` key parses as null, which compose rejects outright with
    // "services must be a mapping" -- and this file is merged into every
    // compose call the panel makes, so that one line would break all of them.
    // A comment-only override is valid YAML and merges to nothing.
    const lines = blocks.length ? [...header, 'services:', ...blocks] : header;

    fs.mkdirSync(CONF_DIR, { recursive: true });
    fs.writeFileSync(APPS_PORTS_OVERRIDE, `${lines.join('\n')}\n`, 'utf8');
    return published;
}

// ----------------------------------------------------------- build record --

/** When the image was last fetched, if anything recorded it. */
export function buildRecordFile(name) {
    return path.join(CONF_DIR, `${name}-build.json`);
}

export function readBuildRecord(name) {
    return readJson(buildRecordFile(name), { sha: null, ref: null, builtAt: null });
}

export function writeBuildRecord(name, record) {
    writeJson(buildRecordFile(name), record);
}

/**
 * How the last attempt to start or stop the server turned out.
 *
 * Without this, a server whose start failed looks exactly like one that is
 * still starting. The job that failed is in memory only, so it is gone the
 * moment the manager restarts, and the reason for the failure goes with it.
 */
const lastRunFile = (name) => path.join(CONF_DIR, `${name}-lastrun.json`);

export function readLastRun(name) {
    return readJson(lastRunFile(name), { ok: null, error: null, at: null, enabled: null });
}

export function writeLastRun(name, record) {
    writeJson(lastRunFile(name), { ...record, error: summarizeError(record.error), at: new Date().toISOString() });
}

/**
 * Picks the one line worth showing out of a failed run.
 *
 * Docker reports itself with a page of context; the sentence that says what
 * actually went wrong is somewhere in the middle, so it gets found and the rest
 * is left to the log.
 */
export function summarizeError(error) {
    if (!error) return null;
    const lines = String(error)
        .split('\n')
        // BuildKit stamps every line with its step number and a timestamp
        // ("#25 6.607 error: ..."), which hides the start of the real message.
        .map((l) => l.trim().replace(/^#\d+\s+[\d.]+\s+/, ''))
        .filter(Boolean);

    const pick =
        // A tool saying why, which is the most useful thing there is.
        lines.find((l) => /^error(\[[^\]]+\])?:/i.test(l)) ??
        // BuildKit's summary of which step died.
        lines.find((l) => l.startsWith('failed to solve:')) ??
        lines[0];

    const trimmed = pick.length > 240 ? `${pick.slice(0, 237)}...` : pick;
    return trimmed.endsWith('.') ? trimmed : `${trimmed}.`;
}

// ------------------------------------------------------------ base image --

/*
 * Whether the server's image has moved on at Docker Hub. The Update button used
 * to stay lit whether or not anything had changed upstream; this is what lets
 * it say something true.
 */

/** The Docker Hub tag the server is made from: the tag an Update would fetch. */
function upstreamImage(name) {
    if (name === 'minecraft') {
        // The .env pin -- the same expression compose itself uses -- not the
        // tag the container happens to have been created from.
        return `itzg/minecraft-server:${readEnvFile().MINECRAFT_IMAGE_VERSION || 'latest'}`;
    }
    throw new Error(`${APPS[name]?.label ?? name} is not made from a Docker Hub image.`);
}

/** The versions worth showing, read from an image's env and labels. */
function imageVersions(name, env) {
    // The image's own version, not Minecraft's: the game is downloaded by the
    // container when it starts, so no image says which one it will be.
    if (name === 'minecraft') return [['Java', env.JAVA_VERSION]];
    return [];
}

const major = (v) => String(v ?? '').match(/^\d+/)?.[0] ?? null;

/**
 * Whether the running container is on the version of its tag that Docker Hub
 * has now.
 *
 * Compared by layers rather than by a recorded digest: a pulled image is
 * exactly the tag's layers, so "is the tag's current layer list the start of
 * the running image's?" answers the question and needs nothing written at pull
 * time.
 */
export async function checkBaseImage(name, docker) {
    const app = APPS[name];
    const image = upstreamImage(name);
    const upstream = await resolveTag(image);

    let local = null;
    try {
        const { stdout: id } = await docker(['inspect', '-f', '{{.Image}}', app.container], { timeoutMs: 15_000 });
        const { stdout } = await docker(['image', 'inspect', id.trim(), '-f', '{{json .}}'], { timeoutMs: 15_000 });
        local = JSON.parse(stdout);
    } catch {
        local = null;
    }

    const upVersions = imageVersions(name, upstream.env, upstream.labels);
    const base = {
        image,
        digest: upstream.digest,
        shortSha: (upstream.digest ?? '').replace(/^sha256:/, '').slice(0, 12),
        date: upstream.created,
    };
    if (!local) {
        return {
            ...base,
            neverBuilt: true,
            updateAvailable: false,
            versions: upVersions.map(([label, latest]) => ({ label, running: null, latest: latest ?? null })),
        };
    }

    const runVersions = imageVersions(name, envMap(local.Config?.Env), local.Config?.Labels ?? {});
    const versions = upVersions.map(([label, latest], i) => ({
        label,
        running: runVersions[i]?.[1] ?? null,
        latest: latest ?? null,
    }));
    // A major version change is called out rather than presented like a patch.
    const majorChanges = versions.filter((v) => v.running && v.latest && major(v.running) !== major(v.latest));

    return {
        ...base,
        neverBuilt: false,
        updateAvailable: !builtOn(local.RootFS?.Layers ?? [], upstream.diffIds),
        versions,
        majorChanges: majorChanges.map((v) => v.label),
    };
}
