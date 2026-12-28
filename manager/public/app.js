const $ = (id) => document.getElementById(id);
const el = (sel, root = document) => root.querySelector(sel);

// ------------------------------------------------------------------- api ---

async function api(path, { method = 'GET', body, headers = {} } = {}) {
    const res = await fetch(path, {
        method,
        headers: body ? { 'Content-Type': 'application/json', ...headers } : headers,
        body: body ? JSON.stringify(body) : undefined,
    });
    let data = {};
    try {
        data = await res.json();
    } catch {
        /* empty body */
    }
    /*
     * The sign-in form's own request is the one 401 that is an answer rather
     * than a session running out. Treating it like the others put "Not signed
     * in." under a password box somebody had just typed into, which says the
     * opposite of what happened -- the server's "Incorrect password." is the
     * sentence they need. Everything else that 401s really has lost its
     * session, and goes back to the sign-in screen as before.
     */
    const signingIn = path === '/api/login';
    if (res.status === 401 && signingIn) throw new Error(data.error || 'Incorrect password.');
    if (res.status === 401) {
        showLogin();
        throw new Error('Not signed in.');
    }
    // Too many wrong passwords in a row. The server's own words say how long
    // to wait, and a bare "Too Many Requests" would not.
    if (res.status === 429) {
        throw new Error(data.error || 'Too many attempts. Wait a minute, then try again.');
    }
    if (!res.ok) {
        const detail = Array.isArray(data.details) ? `\n• ${data.details.join('\n• ')}` : '';
        throw new Error(`${data.error || res.statusText}${detail}`);
    }
    return data;
}

let toastTimer;
function toast(message, kind = '') {
    const node = $('toast');
    node.textContent = message;
    node.className = `toast ${kind}`;
    // A pill is right for one line and wrong for three: the round ends eat into
    // the first and last lines of a long one. Measured after the text is in,
    // because only the browser knows where it wrapped.
    const line = parseFloat(getComputedStyle(node).lineHeight) || 20;
    const padding = parseFloat(getComputedStyle(node).paddingTop) * 2 || 20;
    node.classList.toggle('multiline', node.offsetHeight - padding > line * 1.5);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => node.classList.add('hidden'), kind === 'bad' ? 8000 : 3500);
}

function debounce(fn, ms) {
    let timer;
    return (...args) => {
        clearTimeout(timer);
        timer = setTimeout(() => fn(...args), ms);
    };
}

const fmtNum = (n) => (n === null || n === undefined || n === '' ? '–' : Number(n).toLocaleString());

// Container names, domains and log lines come from outside this file, so they
// are untrusted input on their way into innerHTML.
const escapeHtml = (value) =>
    String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/*
 * Controls waiting on a request of their own.
 *
 * A button is disabled while its request is out, and then the next poll
 * re-renders the card it sits on and switches it straight back on -- the
 * allow-list switch, for one -- so a second click goes in
 * behind the first while the first is still running. Every render that sets
 * `disabled` asks here first, and a control is let go of on every way its
 * request can end, failures included, so nothing is left greyed out either.
 *
 * Keyed by name rather than by element, because the renders replace the
 * element and the name is what survives.
 */
const pendingControls = new Set();
const isHeld = (name) => pendingControls.has(name);

function holdControl(name, node = $(name)) {
    pendingControls.add(name);
    if (node) node.disabled = true;
}

function releaseControl(name, { node = $(name), enabled = true } = {}) {
    pendingControls.delete(name);
    if (node) node.disabled = !enabled;
}

/**
 * Shows a one-line outcome next to the control that produced it.
 *
 * Called from six places and defined in none of them until now -- every one of
 * those paths threw ReferenceError instead of reporting, so saving a password,
 * moving the panel's port and a failed update all went visibly nowhere. The
 * targets are a mix of <p class="hint"> and <div class="verdict">, so the
 * classes are set here rather than assumed.
 */
function kResult(id, message, bad = false) {
    const el = $(id);
    if (!el) return;
    el.hidden = false;
    el.className = bad ? 'verdict bad' : 'verdict';
    el.textContent = message;
}

/**
 * The panel's own "are you sure", in place of the browser's.
 *
 * confirm() puts the host and port in its title bar, so a question the panel
 * asked arrives looking like it came from a site rather than from the thing in
 * front of you. It also cannot hold the typed-phrase case, which is why
 * uninstalling used prompt() and compared strings by hand.
 *
 * Resolves true only on the confirm button. Escape, the backdrop, the close
 * cross and Cancel all mean no, which is the behaviour confirm() had and the
 * safer reading of someone dismissing a question they were asked.
 */
function askConfirm({ title, body = '', confirmLabel = 'OK', danger = false, requireText = null }) {
    const dialog = $('confirm-dialog');
    const ok = $('confirm-ok');
    const typedWrap = $('confirm-typed-wrap');
    const typed = $('confirm-typed');

    $('confirm-title').textContent = title;
    $('confirm-body').textContent = body;
    ok.textContent = confirmLabel;
    ok.className = danger ? 'primary danger' : 'primary';

    if (requireText) {
        typedWrap.hidden = false;
        $('confirm-typed-label').innerHTML = `Type <code></code> to confirm`;
        $('confirm-typed-label').querySelector('code').textContent = requireText;
        typed.value = '';
        // Armed only once the phrase matches, so the button cannot be hit by
        // someone clicking through on muscle memory.
        ok.disabled = true;
        typed.oninput = () => { ok.disabled = typed.value.trim() !== requireText; };
    } else {
        typedWrap.hidden = true;
        typed.oninput = null;
        ok.disabled = false;
    }

    const cancel = $('confirm-cancel');
    const closeX = dialog.querySelector('.dialog-close');

    return new Promise((resolve) => {
        // Answered from the buttons rather than only from the dialog's close
        // event. Both are wired because they fail in opposite directions: the
        // buttons cannot catch Escape or a click on the backdrop, and `close`
        // is dispatched as a queued task, so anything that is not running those
        // leaves the promise pending for ever -- which for a confirmation means
        // every destructive action quietly hangs instead of asking. Whichever
        // arrives first wins and the rest are torn down.
        let settled = false;
        const finish = (value) => {
            if (settled) return;
            settled = true;
            dialog.removeEventListener('close', onClose);
            dialog.removeEventListener('keydown', onKey);
            ok.removeEventListener('click', onOk);
            cancel.removeEventListener('click', onNo);
            closeX?.removeEventListener('click', onNo);
            typed.oninput = null;
            if (dialog.open) dialog.close();
            resolve(value);
        };

        const matched = () => !requireText || typed.value.trim() === requireText;
        const onOk = () => finish(matched());
        const onNo = () => finish(false);
        const onKey = (e) => { if (e.key === 'Escape') finish(false); };
        // returnValue is '' when Escape or the backdrop closed it, so anything
        // other than the confirm button reads as no.
        const onClose = () => finish(dialog.returnValue === 'ok' && matched());

        ok.addEventListener('click', onOk);
        cancel.addEventListener('click', onNo);
        closeX?.addEventListener('click', onNo);
        dialog.addEventListener('close', onClose);
        dialog.addEventListener('keydown', onKey);

        dialog.returnValue = '';
        dialog.showModal();
        (requireText ? typed : ok).focus();
    });
}

function fmtDuration(iso) {
    if (!iso || iso.startsWith('0001')) return '–';
    const secs = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
    const d = Math.floor(secs / 86400);
    const h = Math.floor((secs % 86400) / 3600);
    const m = Math.floor((secs % 3600) / 60);
    if (d) return `${d}d ${h}h`;
    if (h) return `${h}h ${m}m`;
    return `${m}m`;
}

// ------------------------------------------------------------------ auth ---

function showLogin() {
    $('login').classList.remove('hidden');
    $('app').classList.add('hidden');
    stopPolling();
}

function showApp() {
    $('login').classList.add('hidden');
    $('app').classList.remove('hidden');
    // The heading is static markup until something navigates; seed it from
    // whichever entry starts active so it is not stale on first paint.
    $('page-title').textContent =
        document.querySelector('.nav-item.active .label')?.textContent ??
        document.querySelector('.sys-item.active .sys-label')?.textContent ??
        'Server';
    restorePlace();
    // A panel update under way (this page reloaded, or another tab started it).
    resumeUpdateScreen();
    startPolling();
    loadApps();
    loadMinecraftPlayers();
    loadMinecraftDomain();
    // Drive discovery runs a container, so this is the one load that costs
    // something. Once on sign-in is enough -- Rescan is there for the moment a
    // drive is plugged in afterwards.
    loadBackup().catch(() => {});
    connectJobs();
    connectLogs();
}

$('login-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const err = $('login-error');
    err.hidden = true;
    try {
        await api('/api/login', { method: 'POST', body: { password: $('login-password').value } });
        $('login-password').value = '';
        showApp();
    } catch (e) {
        err.textContent = e.message;
        err.hidden = false;
    }
});

$('logout').addEventListener('click', async () => {
    await fetch('/api/logout', { method: 'POST' });
    // Reloaded rather than hidden: nothing of the session (open streams, logs,
    // what was typed) stays in the page behind the sign-in form.
    location.reload();
});

// --------------------------------------------------------- navigation ---

const SIDEBAR_KEY = 'minecraft-panel-sidebar';
const MOBILE = () => window.matchMedia('(max-width: 860px)').matches;

function selectTab(name) {
    // The dock's More page is a phone's; on a wide screen the sidebar is.
    if (name.startsWith('m-') && !MOBILE()) name = 'server';
    let title = document.getElementById(`tab-${name}`)?.dataset.title ?? name;
    for (const item of document.querySelectorAll('.nav-item')) {
        const active = item.dataset.tab === name;
        item.classList.toggle('active', active);
        // The row carries the highlight so it wraps the switch too.
        item.closest('.nav-row')?.classList.toggle('active', active);
        if (active) title = el('.label', item).textContent;
    }
    // The System screens live in the top banner rather than the sidebar, so
    // they carry their own highlight and their own name for the heading.
    for (const item of document.querySelectorAll('.sys-item')) {
        const active = item.dataset.tab === name;
        item.classList.toggle('active', active);
        if (active) title = el('.sys-label', item).textContent;
    }
    for (const tab of document.querySelectorAll('.tab')) {
        tab.classList.toggle('active', tab.id === `tab-${name}`);
    }
    $('page-title').textContent = title;
    markDock(name);
    // Read on arrival rather than polled: nothing on it changes by itself.
    if (name === 'global' || name === 'updates') loadGlobal().catch(() => {});
    // Asked on arrival, but not on every visit: the hourly scan covers the
    // rest, and Check for update is there for right now.
    if (name === 'updates' && Date.now() - imageCheckedAt > 10 * 60_000) checkMinecraftImage();
    if (name === 'backups') {
        loadBackup().catch(() => {});
        if (activeSubtab('backups') === 'backups-restore') loadRestore().catch(() => {});
    }
    // This one does change by itself, but the stream pushes those changes --
    // this is the first paint.
    if (name === 'queue') loadQueue();
    if (name === 'server') loadMinecraftDomain();
    // The player lists change by themselves -- people join and leave -- so
    // they are fetched on arrival and then kept fresh while the page is open.
    if (name === 'server' || name === 'players') loadMinecraftPlayers();
    if (name === 'worlds') loadMinecraftWorlds();
    if (name === 'log') loadMinecraftLog();
    // On the drawer layout, picking a destination should get out of the way.
    if (MOBILE()) closeDrawer();
    rememberPlace();
}

for (const item of document.querySelectorAll('.nav-item, .sys-item')) {
    item.addEventListener('click', () => selectTab(item.dataset.tab));
}

// --- the dock (narrow screens) ---

/*
 * Five places along the bottom of a phone: Players, Worlds, Server, Settings
 * and More. More is a list of the rest, and its rows are the sidebar's own,
 * moved over, so their dots and links are the ones the panel keeps up to
 * date; the start/stop switch moves onto the Server page. A wide screen gets
 * them all back. All logs and Update Queue stay in the top bar.
 */
const DOCK_PAGES = ['players', 'worlds', 'server', 'settings'];

function dockOf(tab) {
    if (DOCK_PAGES.includes(tab)) return tab;
    if (tab === 'logs' || tab === 'queue') return null;
    return 'more';
}

function markDock(tab) {
    const dock = dockOf(tab);
    for (const b of document.querySelectorAll('.dock-item')) b.classList.toggle('active', b.dataset.dock === dock);
    $('dock-back').hidden = !(dock === 'more' && tab !== 'm-more');
}

// Where each moved thing came from, so it can go back exactly there.
const navHomes = new Map();
function parkIn(node, target) {
    if (!navHomes.has(node)) {
        const mark = document.createComment('dock: moved from here');
        node.before(mark);
        navHomes.set(node, mark);
    }
    if (node.parentElement !== target) target.appendChild(node);
}
function unpark(node) {
    const mark = navHomes.get(node);
    if (mark && node.previousSibling !== mark) mark.after(node);
}

function placeNav() {
    const mobile = MOBILE();
    const moves = [];
    const section = document.querySelector('[data-holds-rows]');
    for (const tab of section.dataset.holdsRows.split(' ')) {
        moves.push([document.querySelector(`#sidebar .nav-item[data-tab="${tab}"], .m-list .nav-item[data-tab="${tab}"]`)?.closest('.nav-row'), section]);
    }
    moves.push([document.querySelector('.nav-group[data-group="panel"]'), document.querySelector('[data-holds="panel"]')]);
    moves.push([document.querySelector('.sidebar-foot'), document.querySelector('.m-foot')]);
    moves.push([navSwitch('minecraft')?.closest('.switch'), $('m-switch-home')]);
    for (const [node, target] of moves) {
        if (!node) continue;
        if (mobile) parkIn(node, target);
        else unpark(node);
    }
    const open = document.querySelector('.tab.active')?.id?.replace(/^tab-/, '') ?? 'server';
    if (!mobile && open.startsWith('m-')) selectTab('server');
    else markDock(open);
}
// Both: some browsers skip the media query's own event when a window is
// resized past it, and placeNav does nothing when nothing needs moving.
window.matchMedia('(max-width: 860px)').addEventListener('change', placeNav);
window.addEventListener('resize', placeNav);

for (const b of document.querySelectorAll('.dock-item')) {
    b.addEventListener('click', () => {
        selectTab(b.dataset.dock === 'more' ? 'm-more' : b.dataset.dock);
        window.scrollTo({ top: 0 });
    });
}
$('dock-back').addEventListener('click', () => selectTab('m-more'));

// A tap anywhere on a list row opens it, the arrow at its end included.
document.querySelector('.m-list').addEventListener('click', (event) => {
    if (event.target.closest('.switch, .nav-item')) return;
    event.target.closest('.nav-row')?.querySelector('.nav-item')?.click();
});

// --- sub-tabs (panels inside one destination) ---

function selectSubtab(section, name) {
    for (const button of section.querySelectorAll('.subtab-btn')) {
        button.classList.toggle('active', button.dataset.subtab === name);
    }
    for (const panel of section.querySelectorAll(':scope > .subtab')) {
        panel.classList.toggle('active', panel.id === `sub-${name}`);
    }
    rememberPlace();
}

for (const button of document.querySelectorAll('.subtab-btn')) {
    button.addEventListener('click', () => selectSubtab(button.closest('section'), button.dataset.subtab));
}

// A button elsewhere on a page that opens one of its sub-tabs.
for (const button of document.querySelectorAll('[data-goto-subtab]')) {
    button.addEventListener('click', () => selectSubtab(button.closest('section'), button.dataset.gotoSubtab));
}

/** The sub-tab currently showing in a section, or null if it has none. */
const activeSubtab = (tab) =>
    document.querySelector(`#tab-${tab} .subtab-btn.active`)?.dataset.subtab ?? null;

// --- where you are survives a refresh ---

/*
 * The page and sub-tab showing are kept in the address, as #page or
 * #page/sub-tab, so reloading comes back to the same place instead of the
 * landing page. Replaced rather than pushed: Back still leaves the panel
 * rather than stepping through every tab that was clicked.
 */
function rememberPlace() {
    const tab = document.querySelector('.tab.active')?.id?.replace(/^tab-/, '');
    if (!tab) return;
    const sub = activeSubtab(tab);
    const hash = `#${tab}${sub ? `/${sub}` : ''}`;
    if (location.hash !== hash) history.replaceState(null, '', hash);
}

/** Opens the page and sub-tab named in the address, if they still exist. */
function restorePlace() {
    const [tab, sub] = decodeURIComponent(location.hash.slice(1)).split('/');
    if (!tab || !document.getElementById(`tab-${tab}`)) return;
    selectTab(tab);
    // Clicked rather than selected, so a sub-tab that loads on arrival does.
    if (sub) document.querySelector(`#tab-${tab} .subtab-btn[data-subtab="${CSS.escape(sub)}"]`)?.click();
}

// --- service switches in the sidebar ---

const navSwitch = (service) => document.querySelector(`[data-service="${service}"]`);
// Now that navSwitch exists: put the rows where this screen's width wants them.
placeNav();

/**
 * The health dot beside a destination.
 *
 * Three states carry meaning and a fourth deliberately does not: a service you
 * switched off is not broken, so it gets a hollow dot rather than a red one.
 * Red is reserved for "you asked for this and it is not there", which is the
 * only case worth walking over to look at.
 */
/**
 * Where a tab's name and its lifecycle key are different words: the Server
 * page carries the Minecraft service's dot.
 */
const HEALTH_KEYS = { server: 'minecraft' };

/**
 * The dot beside a service.
 *
 * Red means installed and not running, which is a thing to look into. Something
 * that was never installed is not unhealthy, and saying so in red sends people
 * looking for a fault in a service they have not asked for yet.
 *
 * Every caller works this out from its own tab's data, and each of them would
 * have to remember to ask whether the thing exists first. Asking here instead
 * means none of them can forget, including the ones written later.
 */
function setNavHealth(tab, state) {
    const dot = document.querySelector(`.nav-dot[data-health="${tab}"]`);
    if (!dot) return;

    const known = serviceState[HEALTH_KEYS[tab] ?? tab];
    if (known && known.installed === false && state !== 'none') state = 'absent';

    dot.className = `nav-dot ${state === 'absent' ? '' : (state ?? '')}`.trim();
    dot.title = {
        ok: 'Running normally',
        warn: 'Running, but not fully ready',
        bad: 'Installed, but not running',
        off: 'Switched off',
        absent: 'Not installed',
        none: '',
    }[state] ?? '';
}

// ------------------------------------------------------- blocking actions ---

/**
 * Installing, starting, stopping and uninstalling take over the screen.
 *
 * They used to run in the background: a toast, and a log in the corner. That
 * reads as though the panel can do several of these at once, and it cannot --
 * there is one docker daemon, and the jobs queue. Clicking a switch while
 * an image was downloading put a five-second stop behind a twenty-minute one,
 * which from the outside is indistinguishable from a switch that does nothing.
 *
 * So: one at a time, everything else covered and blurred while it runs, the log
 * in front of you, and no way out until it is finished. Slower to look at, and
 * it never lies about what is happening.
 */
let pendingAction = null;

/**
 * Lines that arrived before we knew which job was ours.
 *
 * The server queues the job and starts streaming it before it answers the
 * request that asked for it, so the first lines of a fast job can beat their
 * own job id back to the browser. Held by id until an action claims them.
 */
const earlyLines = new Map();
const earlyEnds = new Map();

/**
 * How far along the thing in the overlay is.
 *
 * There is no honest single number for "install the server": it is a docker
 * pull, and docker does not know how long it has left any more than we do. What there is, is a log that says what has happened, so the
 * bar is driven entirely by that -- every position it takes is something the
 * job has actually reported, and it only ever moves forwards.
 *
 * Between two reports it stops, because inventing movement is how a progress
 * bar starts lying. The stripes are what say it is still working; the elapsed
 * clock beside it is the other real number on offer.
 */
const ACTION_MARKS = [
    // Our own phase lines, from lifecycle.js and the routes.
    [/^Building /i, 0.04],
    [/^Removing the .* containers/i, 0.2],
    [/^Deleting volume /i, 0.55],
    [/^Keeping \d+ volume/i, 0.55],
    [/^Starting /i, 0.35],
    [/^Stopping /i, 0.35],
    [/^Creating the .* container/i, 0.86],
    [/^Recreating /i, 0.5],
    [/removed: \d+ container/i, 0.95],
    [/is installed and switched off/i, 0.97],

    // Compose's own progress, which is the tail of nearly every job here.
    [/\bPulling fs layer\b|\bPulling\b.*\.\.\.$/i, 0.1],
    [/\bDownload complete\b|\bPull complete\b/i, 0.3],
    [/Container .* (?:Creating|Created)\b/i, 0.9],
    [/Container .* (?:Starting|Started|Running|Stopping|Stopped|Removing|Removed)\b/i, 0.94],
    [/Volume .* (?:Creating|Created|Removing|Removed)\b/i, 0.9],
    [/Network .* (?:Creating|Created)\b/i, 0.88],

    // cargo, at the end of the long one.
    [/Finished `release` profile/i, 0.82],
];

/**
 * BuildKit's own step counter: "#21 [ourbuild 9/9] RUN cargo build --release",
 * and the line that ends a stage: "#22 DONE 1889.6s".
 *
 * Kept per stage. Two of these build in parallel and report interleaved, so
 * reading whichever line arrived last as "the" progress makes the bar jump to
 * whatever the furthest-along stage has reached while the other is barely
 * started. The average across the stages seen is the honest reading.
 */
const BUILDKIT_STEP = /^(#\d+) \[[^\]]*?(\d+)\/(\d+)\]/;
const BUILDKIT_DONE = /^(#\d+) DONE\b/;

let progressTimer = null;

function resetProgress() {
    const bar = $('action-bar');
    const fill = $('action-bar-fill');
    bar.hidden = false;
    bar.className = 'action-bar working';
    bar.setAttribute('aria-valuenow', '0');
    fill.style.width = '0%';

    clearInterval(progressTimer);
    progressTimer = setInterval(tickElapsed, 1000);
    tickElapsed();
}

function setProgress(fraction) {
    if (!pendingAction || pendingAction.finished) return;
    // Forwards only. Two builds run in parallel and report their steps
    // interleaved, so the raw numbers go up and down; a bar that does the same
    // is worse than no bar.
    const next = Math.max(pendingAction.progress ?? 0, Math.min(fraction, 0.99));
    if (next === pendingAction.progress) return;
    pendingAction.progress = next;
    $('action-bar-fill').style.width = `${(next * 100).toFixed(1)}%`;
    $('action-bar').setAttribute('aria-valuenow', String(Math.round(next * 100)));
}

/** Reads one log line for anything that says where the job has got to. */
function progressFromLine(line) {
    if (!pendingAction) return;
    const stages = (pendingAction.stages ??= new Map());

    const step = BUILDKIT_STEP.exec(line);
    const done = BUILDKIT_DONE.exec(line);
    if (step && Number(step[3]) > 0) stages.set(step[1], Number(step[2]) / Number(step[3]));
    else if (done) stages.set(done[1], 1);

    if (step || done) {
        const mean = [...stages.values()].reduce((a, b) => a + b, 0) / stages.size;
        // The build occupies the middle of the bar: something has already
        // happened before the first step, and creating the container still has
        // to happen after the last one.
        return setProgress(0.06 + 0.74 * mean);
    }

    /*
     * Backups are one step after another, each starting with a "> " line --
     * the server, then the panel's settings -- and the bar moves a step's
     * share at a time.
     *
     * A percentage in a copy's output fills in that step's share. Scoped to
     * the backup action, because the shape is generic enough ("123,456  45%")
     * that letting it run against every job would let some other tool's
     * output drive the bar backwards.
     */
    if (pendingAction.key === 'snapshots') {
        const total = pendingAction.snapTotal || 1;
        // "\n> Minecraft" per thing copied (the job's own "> Back up" title has no newline).
        if (/^\n> /.test(line)) {
            pendingAction.snapIndex = (pendingAction.snapIndex ?? -1) + 1;
            return setProgress(Math.min(0.95, pendingAction.snapIndex / total));
        }
        const pct = /^\s*[\d,]+\s+(\d{1,3})%/.exec(line);
        if (pct) {
            const done = Math.min(100, Number(pct[1])) / 100;
            return setProgress(Math.min(0.98, ((pendingAction.snapIndex ?? 0) + done) / total));
        }
    }

    for (const [re, fraction] of ACTION_MARKS) {
        if (re.test(line)) return setProgress(fraction);
    }
}

function tickElapsed() {
    if (!pendingAction) return;
    const seconds = Math.round((Date.now() - pendingAction.startedAt) / 1000);
    const label = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;
    $('action-elapsed').textContent = label;
}

function openAction({ key, title, note }) {
    const action = { key, title, jobId: null, finished: false, resolve: null, progress: 0, startedAt: Date.now(), lineCount: 0 };
    action.done = new Promise((resolve) => {
        action.resolve = resolve;
    });
    pendingAction = action;

    $('action-title').textContent = title;
    $('action-note').textContent = note ?? '';
    $('action-log').textContent = '';
    $('action-spinner').hidden = false;
    // Docker can take a few seconds to say anything at all, and an empty black
    // box for those seconds reads as nothing having happened.
    actionAppend(`> ${title}…`);
    // Hidden rather than disabled-and-labelled: the bar says how far along this
    // is, and Cancel is the only thing to press until it finishes.
    const close = $('action-close');
    close.disabled = true;
    close.hidden = true;
    const cancel = $('action-cancel');
    cancel.hidden = true;
    cancel.disabled = false;
    cancel.textContent = 'Cancel';
    resetProgress();
    $('action-overlay').hidden = false;
    // Focus goes into the card, onto the card itself while it has no button to
    // offer -- Cancel appears once there is a job id, Close once it is over --
    // so a keyboard is inside the overlay from the start rather than on
    // whatever was clicked behind it.
    el('.action-card').focus();
    return action;
}

/** The buttons in the overlay that can take focus right now. */
const actionFocusables = () =>
    [...document.querySelectorAll('.action-card button')].filter((b) => !b.hidden && !b.disabled);

function actionAppend(line) {
    const log = $('action-log');
    if (!log) return;
    progressFromLine(line);
    const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
    log.textContent += `${line}\n`;
    if (atBottom) log.scrollTop = log.scrollHeight;
}

/*
 * A line of the job's own output, as opposed to the overlay's furniture -- the
 * title it opens with and the verdict it closes with. Only these are counted,
 * because the count is an index into the server's copy of the job's lines, and
 * the furniture is not in that list.
 */
function appendJobLine(line) {
    if (pendingAction) pendingAction.lineCount += 1;
    actionAppend(line);
}

/** Ours, somebody else's, or too early to tell. */
function actionLine(jobId, line) {
    if (!pendingAction || pendingAction.finished) return;
    if (pendingAction.jobId === jobId) return appendJobLine(line);
    if (pendingAction.jobId === null) {
        const held = earlyLines.get(jobId) ?? [];
        held.push(line);
        earlyLines.set(jobId, held);
    }
}

/*
 * The overlay's second opinion.
 *
 * Everything on screen while an action runs comes from one event on the job
 * stream, and an event is delivered once. If that connection drops and comes
 * back across the moment the job finishes -- which the browser does on its own,
 * on a sleeping laptop or a flaky link -- the `end` event is simply gone, and
 * `snapshot` on reconnect only replays a job that is still running. Nothing
 * else ever tells the overlay, so it sat there spinning over a container that
 * had already stopped, with Cancel as the only way out.
 *
 * So it asks as well as listens. The stream stays the fast path; this is the
 * floor under it, and it also collects any log lines that arrived while the
 * stream was away, so the overlay ends up showing the whole run either way.
 */
let actionWatchdog = null;

function stopActionWatchdog() {
    clearInterval(actionWatchdog);
    actionWatchdog = null;
}

function startActionWatchdog() {
    stopActionWatchdog();
    actionWatchdog = setInterval(checkActionJob, 4000);
}

/** The states a job does not leave. */
const FINAL_JOB_STATES = new Set(['succeeded', 'failed', 'cancelled']);

/** What the panel says about a job it has no record of at all. */
const LOST_JOB = 'the panel restarted and lost track of this job — check the result';

/**
 * Asks the server how one job is doing.
 *
 * Resolves with the job as the server has it, with { status: 'queued' } for one
 * still waiting its turn, or with { status: 'gone' } when nothing anywhere
 * knows it. Throws when the panel cannot be reached, which is never an answer.
 *
 * `gone` is checked a second way before it is believed. /api/jobs/<id> only
 * looks at the running job and the finished ones, not at the line waiting --
 * so a job queued behind a half-hour rebuild came back `gone` within seconds of
 * being asked for, and an overlay asking about it declared it done before it
 * had started. The queue view does list the waiting ones, and it carries the
 * history as well, for a job that finished in the gap between the two reads.
 */
async function askJob(id) {
    const payload = await api(`/api/jobs/${id}`);
    if (payload?.job) return payload.job;

    const view = await api('/api/jobs/queue');
    if (view?.current?.id === id) return view.current;
    if ((view?.pending ?? []).some((job) => job.id === id)) return { id, status: 'queued' };
    const finished = (view?.history ?? []).find((job) => job.id === id);
    return finished ?? { id, status: 'gone' };
}

async function checkActionJob() {
    const action = pendingAction;
    if (!action?.jobId || action.finished) return stopActionWatchdog();

    let job;
    try {
        job = await askJob(action.jobId);
    } catch {
        // The panel is unreachable this instant. That is what the update
        // overlay expects to happen to it, so it is never a reason to give up
        // on the job -- the next tick asks again.
        return;
    }
    // Re-checked because the await above is a gap: the stream may have finished
    // this overlay, or the user may have closed it and started another.
    if (pendingAction !== action || action.finished) return stopActionWatchdog();

    if (job.status === 'gone') {
        // No record of it anywhere: the history is held in memory, so this is
        // the panel having restarted underneath the job, or the job being old
        // enough to have fallen out. Either way there is nobody left who knows
        // how it went, and saying "Done" would be a guess dressed as a fact.
        finishAction({ id: action.jobId, status: 'unknown', error: LOST_JOB });
        return;
    }
    if (job.status === 'queued' || job.status === 'running') {
        // Still going, but catch up on anything the stream did not deliver.
        appendMissedLines(action, job.lines);
        return;
    }
    appendMissedLines(action, job.lines);
    finishAction(job);
}

/**
 * Lines the overlay never received. Counted rather than compared, because the
 * same line repeats often here -- three containers all saying "Started" is
 * normal -- so matching on content would drop the duplicates.
 */
function appendMissedLines(action, lines) {
    if (!Array.isArray(lines)) return;
    for (const line of lines.slice(action.lineCount)) actionAppend(line);
    action.lineCount = Math.max(action.lineCount, lines.length);
}

/** Takes ownership of a job id, and of anything it printed before we had it. */
function adoptActionJob(jobId) {
    if (!pendingAction) return;
    pendingAction.jobId = jobId;
    startActionWatchdog();
    // Nothing can be cancelled until there is something to name, and some
    // things are not cancellable at all.
    $('action-cancel').hidden = pendingAction.cancellable === false;
    // The one thing to press now exists, so focus moves onto it -- unless it
    // has already gone somewhere else inside the card.
    if (!$('action-cancel').hidden && document.activeElement === el('.action-card')) $('action-cancel').focus();
    for (const line of earlyLines.get(jobId) ?? []) appendJobLine(line);
    earlyLines.clear();
    const ended = earlyEnds.get(jobId);
    earlyEnds.clear();
    if (ended) finishAction(ended);
}

/** The job is over. Only now is there a way out of this. */
function finishAction(job) {
    if (!pendingAction || pendingAction.finished) return;
    const cancelled = job.status === 'cancelled';
    const ok = job.status === 'succeeded';
    // Neither a success nor a failure: see checkActionJob.
    const unknown = job.status === 'unknown';
    actionAppend(
        cancelled
            ? '\n■ Cancelled. Anything it had already done is still done.'
            : ok
              ? '\n✓ Done.'
              : unknown
                ? `\n? Not known: ${job.error ?? LOST_JOB}.`
                : `\n✗ Failed: ${job.error ?? 'it did not finish'}`,
    );

    pendingAction.finished = true;
    stopActionWatchdog();
    $('action-spinner').hidden = true;
    $('action-cancel').hidden = true;
    $('action-title').textContent = `${pendingAction.title} — ${
        cancelled ? 'cancelled' : ok ? 'done' : unknown ? 'result unknown' : 'failed'
    }`;

    // Full either way: the bar tracks the job reaching its end, not the job
    // succeeding. Which of those happened is the colour, the title and the last
    // line of the log.
    clearInterval(progressTimer);
    progressTimer = null;
    tickElapsed();
    $('action-bar').className = `action-bar${ok || cancelled ? '' : ' failed'}`;
    $('action-bar-fill').style.width = '100%';
    $('action-bar').setAttribute('aria-valuenow', '100');

    const close = $('action-close');
    close.disabled = false;
    close.hidden = false;
    close.focus();
    // Resolved rather than rejected even when the job failed: every caller
    // wants to know how it went, and none of them want an exception for a
    // container that would not start.
    pendingAction.resolve({ ...job, ok });
}

/** Called by the job stream when any job ends, ours or not. */
function actionJobEnded(job) {
    if (!pendingAction || pendingAction.finished) return;
    if (pendingAction.jobId === job.id) return finishAction(job);
    // A job that failed before its request came back -- 'no such service' is
    // instant. Held, or the overlay waits forever for a job that is over.
    if (pendingAction.jobId === null) earlyEnds.set(job.id, job);
}

/** Jobs the overlay has been closed on, so a reconnect does not reopen them. */
const dismissedJobs = new Set();

function closeAction() {
    if (!pendingAction?.finished) return;
    if (pendingAction.jobId) dismissedJobs.add(pendingAction.jobId);
    clearInterval(progressTimer);
    progressTimer = null;
    $('action-overlay').hidden = true;
    pendingAction = null;
    earlyLines.clear();
    earlyEnds.clear();

    // What exists, what is running and what every tab shows can all have
    // changed while this was on screen. Failures here are the panel not
    // knowing something yet, which the next poll fixes.
    //
    // The backup card only when it is on screen. Reading it means discovering
    // drives, which starts a container, and doing that after every install,
    // start and stop was the panel's most expensive habit for a card nobody
    // was looking at. Rescan is there for a drive plugged in meanwhile.
    const reloads = [loadServices, refreshStatus, loadApps];
    if (backupOnScreen()) reloads.push(loadBackup);
    for (const reload of reloads) {
        Promise.resolve(reload()).catch(() => {});
    }
}

/** Whether the Backup card is the one showing. */
const backupOnScreen = () => $('tab-backups')?.classList.contains('active');

$('action-close').addEventListener('click', closeAction);

// Escape is the usual way out of a dialog, and here it must not be one until
// the job has finished. Capturing, so nothing else sees the key first.
document.addEventListener(
    'keydown',
    (event) => {
        if (!pendingAction) return;
        // The confirm dialog asked from in here ("Cancel this job?") is on top
        // and owns the keyboard. Taking Escape from it left the question with
        // no keyboard way to say no; taking Tab left its buttons unreachable.
        // A modal <dialog> already keeps its own focus.
        if ($('confirm-dialog').open) return;
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            if (pendingAction.finished) closeAction();
            return;
        }
        // The overlay stops the mouse reaching the page behind it; tab does not
        // care about overlays, so focus is kept inside by hand: round the
        // buttons that are showing, or on the card when there are none.
        if (event.key === 'Tab') {
            const card = el('.action-card');
            if (!card) return;
            const buttons = actionFocusables();
            const inside = card.contains(document.activeElement);
            if (!buttons.length) {
                event.preventDefault();
                card.focus();
                return;
            }
            const first = buttons[0];
            const last = buttons[buttons.length - 1];
            const at = document.activeElement;
            if (!inside || at === card || (event.shiftKey ? at === first : at === last)) {
                event.preventDefault();
                (event.shiftKey ? last : first).focus();
            }
        }
    },
    true,
);



/**
 * For the one action that ends by removing the panel.
 *
 * Nothing will ever report that it finished, because the thing that would do
 * the reporting is what gets removed. So the panel going quiet is the signal,
 * and it is confirmed rather than assumed: two failed health checks in a row,
 * three seconds apart, so a single dropped request does not declare the stack
 * gone while it is still working.
 */
function watchForPanelGone() {
    let misses = 0;
    const timer = setInterval(async () => {
        if (!pendingAction?.terminal || pendingAction.finished) return clearInterval(timer);
        try {
            const res = await fetch('/healthz', { cache: 'no-store' });
            if (res.ok) {
                misses = 0;
                return;
            }
            misses += 1;
        } catch {
            misses += 1;
        }
        if (misses < 2) return;

        clearInterval(timer);
        actionAppend('');
        actionAppend('The panel has been removed, so there is nothing left here to report from.');
        actionAppend('The last steps -- its own image, the network and the install directory -- finish in the container doing the removing.');
        finishAction({ status: 'succeeded' });
    }, 3000);
}

/**
 * Stop the job the overlay is watching.
 *
 * Confirmed, and the confirmation is the honest part: cancelling does not
 * rewind. A build keeps the layers it finished, an uninstall does not put back
 * what it removed, and a container that was half-way up is left wherever the
 * kill found it. What it buys is not spending the next half hour on something
 * you no longer want.
 */
$('action-cancel').addEventListener('click', async () => {
    const action = pendingAction;
    if (!action?.jobId || action.finished) return;
    const stop = await askConfirm({
        title: `Cancel "${action.title}"?`,
        body:
            'Whatever it has already done stays done -- this stops it where it is rather than undoing it. ' +
            'A build keeps the parts it finished, so starting again does not start from the beginning.',
        confirmLabel: 'Cancel it',
        danger: true,
    });
    if (!stop) return;

    const button = $('action-cancel');
    button.disabled = true;
    button.textContent = 'Cancelling…';
    try {
        await api(`/api/jobs/${action.jobId}/cancel`, { method: 'POST' });
    } catch (e) {
        // It finished on its own between the click and the request, most
        // likely. The end event says which, so this only reports and waits.
        actionAppend(`Could not cancel: ${e.message}`);
        button.disabled = false;
        button.textContent = 'Cancel';
    }
});

/**
 * Runs one of them: opens the overlay, starts the job, and resolves when the
 * job has finished -- not when the overlay is dismissed, which is the user's
 * own time and nothing should wait for it.
 */
async function runAction({ key, title, note, request, cancellable = true, terminal = false }) {
    if (pendingAction) {
        toast('Something else is running. Wait for it to finish.', 'bad');
        return null;
    }
    const action = openAction({ key, title, note });
    // Some things must not be stopped half way. Removing everything is the one:
    // it deletes the panel itself, so a cancel would land on a stack that is
    // partly gone with nothing left to finish taking it apart.
    action.cancellable = cancellable;
    // And this one ends by taking the panel away, so the log stopping is the
    // result rather than a fault.
    action.terminal = terminal;
    if (terminal) watchForPanelGone();

    let response;
    try {
        response = await request();
    } catch (e) {
        finishAction({ status: 'failed', error: e.message });
        return action.done;
    }

    // Something that finished inside the request itself, with no job to watch.
    // "Already on the newest version" is a real answer, and an overlay that
    // only ever says Done would hide it.
    if (!response?.jobId) {
        if (response?.message) actionAppend(response.message);
        finishAction({ status: 'succeeded' });
        return action.done;
    }
    adoptActionJob(response.jobId);
    return action.done;
}

const ACTION_VERBS = { start: 'Starting', stop: 'Stopping', restart: 'Restarting' };

// Each service is switched on in whatever way its own API expects.
/**
 * What a switch does now: start or stop, and nothing else.
 *
 * It used to enable and disable, which for every container service meant
 * building on the way up and removing the container on the way down -- so
 * "off" and "never installed" were the same state, and an hour of building was
 * one careless click from gone. Installing and removing are their own actions
 * now, with their own buttons.
 */
/*
 * Every switch does the same thing to a different key, so the key drives the
 * request directly. There used to be a SERVICE_ACTIONS map here holding one
 * `start(key)` per service, which meant a switch in the markup and an entry in
 * a map had to be kept in step by hand -- and a switch that shipped without
 * its entry died, when toggled off, on "SERVICE_ACTIONS[service] is not a
 * function" instead of stopping the container.
 *
 * The server route is already generic (it validates the key against the
 * lifecycle units and 404s on anything it does not know), so the map was
 * duplicating a list that is authoritative elsewhere. Now a new switch works
 * the moment its markup exists.
 */
const setRunning = (key, on, headers) =>
    api(`/api/services/${key}/${on ? 'start' : 'stop'}`, { method: 'POST', headers });

/* Display names only. A missing entry falls back to the key, which reads badly
   but still works -- unlike the map above, this one cannot break anything. */
const SERVICE_NAMES = {
    minecraft: 'Minecraft',
};

for (const input of document.querySelectorAll('[data-service]')) {
    input.addEventListener('change', async () => {
        const service = input.dataset.service;
        const wanted = input.checked;
        const name = SERVICE_NAMES[service] ?? service;

        // Held across the whole action so the status poll cannot flip the
        // switch back and forth underneath what is happening.
        input.dataset.busy = '1';
        input.disabled = true;

        // Queued rather than taking the screen. The switch still waits for the
        // real answer -- queueAction resolves when the job finishes, not when
        // it is accepted -- so it can go back if the container refused to
        // start, while the rest of the panel stays usable meanwhile.
        const job = await queueAction({
            title: `${wanted ? 'Starting' : 'Stopping'} ${name}`,
            request: (headers) => setRunning(service, wanted, headers),
        });

        // Setting .checked does not fire change, so putting the switch back is
        // not another request.
        if (!job?.ok) input.checked = !wanted;
        input.dataset.busy = '0';
        input.disabled = false;
    });
}

// --- collapse (wide screens) ---

function setCollapsed(collapsed) {
    const sidebar = $('sidebar');
    sidebar.classList.toggle('collapsed', collapsed);
    const toggle = $('sidebar-toggle');
    toggle.setAttribute('aria-expanded', String(!collapsed));
    toggle.setAttribute('aria-label', collapsed ? 'Expand sidebar' : 'Collapse sidebar');
    toggle.title = collapsed ? 'Expand sidebar' : 'Collapse sidebar';
    try {
        localStorage.setItem(SIDEBAR_KEY, collapsed ? 'collapsed' : 'expanded');
    } catch {
        /* private browsing; the preference just will not persist */
    }
}

$('sidebar-toggle').addEventListener('click', () => setCollapsed(!$('sidebar').classList.contains('collapsed')));

try {
    if (localStorage.getItem(SIDEBAR_KEY) === 'collapsed') setCollapsed(true);
} catch {
    /* no stored preference */
}

// --- drawer (narrow screens) ---

function openDrawer() {
    $('sidebar').classList.add('open');
    $('sidebar-scrim').hidden = false;
}
function closeDrawer() {
    $('sidebar').classList.remove('open');
    $('sidebar-scrim').hidden = true;
}

$('sidebar-open').addEventListener('click', openDrawer);
$('sidebar-scrim').addEventListener('click', closeDrawer);
document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeDrawer();
});
// Leaving the drawer width with the drawer "open" would strand the scrim.
window.addEventListener('resize', () => {
    if (!MOBILE()) closeDrawer();
});

// --------------------------------------------------------------- overview ---

/**
 * The machine page: how much disk and memory are left, how long it has been
 * up, and which of the stack's containers are actually running. Disk first,
 * because filling it up is the thing that actually goes wrong.
 */
let pollTimer = null;

/*
 * Whether there is anybody to poll for.
 *
 * A tab left open in the background used to ask for the whole machine's status
 * every four seconds and the services every ten, for as long as the browser
 * kept it -- days, on a desktop -- and kept doing it after signing out, each
 * request a 401 that bounced the sign-in screen again. Nothing reads the
 * answers while the page is hidden or signed out, so nothing is asked.
 */
const panelOpen = () => !$('app').classList.contains('hidden');
const pollable = () => panelOpen() && !document.hidden;

const startPolling = () => {
    refreshStatus();
    // Here rather than only on boot, so signing in from the form gets the
    // sidebar switches straight away instead of on the next ten-second tick.
    loadServices().catch(() => {});
    if (!pollTimer) pollTimer = setInterval(() => pollable() && refreshStatus(), 4000);
};
const stopPolling = () => {
    clearInterval(pollTimer);
    pollTimer = null;
};

// Coming back to the tab gets a fresh picture at once rather than one up to
// ten seconds old, which is what pausing would otherwise cost.
document.addEventListener('visibilitychange', () => {
    if (!pollable()) return;
    refreshStatus();
    loadServices().catch(() => {});
});

// The manager's process id for this run. A change means it restarted with
// different code underneath this tab.
let bootId = null;

/**
 * Reloads the page when the manager comes back as a different process, which is
 * what makes an edit under `dev.sh watch` appear without touching the browser,
 * and what stops a tab surviving a panel update from talking to an API it no
 * longer matches.
 *
 * It waits for a quiet moment first. Reloading out from under a half-typed form
 * or an open dialog would cost more than the staleness does, and the next poll
 * is four seconds away.
 */
function reloadIfManagerRestarted(id) {
    if (!id) return false;
    if (bootId === null) {
        bootId = id;
        return false;
    }
    if (id === bootId) return false;

    const typing = document.activeElement;
    const busy =
        document.querySelector('dialog[open]') ||
        (typing && ['INPUT', 'TEXTAREA', 'SELECT'].includes(typing.tagName));
    if (busy) return false;

    location.reload();
    return true;
}

/** Bytes as something a person reads, which docker's own strings are not. */
function humanBytes(bytes) {
    if (!Number.isFinite(bytes)) return '–';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit += 1;
    }
    return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

function fmtUptime(seconds) {
    if (!Number.isFinite(seconds)) return '–';
    const d = Math.floor(seconds / 86400);
    const h = Math.floor((seconds % 86400) / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    if (d) return `${d}d ${h}h`;
    if (h) return `${h}h ${m}m`;
    return `${m}m`;
}

/**
 * A usage meter. Amber at 75 and red at 90 rather than a single colour, because
 * the whole point of showing a disk bar on a file server is the warning.
 */
function renderMeter(prefix, stats, label) {
    const pct = stats?.percentUsed;
    const bar = $(`${prefix}-bar`);
    const text = $(`${prefix}-pct`);
    const detail = $(`${prefix}-detail`);
    if (!bar || !text || !detail) return;

    if (!stats || !Number.isFinite(pct)) {
        text.textContent = '–';
        bar.style.width = '0%';
        bar.className = 'meter-fill';
        detail.textContent = `${label} could not be read.`;
        return;
    }

    text.textContent = `${pct}%`;
    bar.style.width = `${pct}%`;
    bar.className = `meter-fill${pct >= 90 ? ' bad' : pct >= 75 ? ' warn' : ''}`;
    detail.textContent = stats.detail ?? `${humanBytes(stats.free)} free of ${humanBytes(stats.total)}`;
}

// --- Overview: the Services card, folded behind its counts ---

/**
 * Collapsed, the card is one line: "N running, N stopped, N not installed", each
 * count a filter. Clicking one shows that status's tiles; clicking it again
 * folds the card. The choice holds while the page lives -- the status poll
 * redraws this every few seconds and must not snap it shut -- and starts
 * folded on a fresh load.
 *
 * Taken from Kaspa Quick Start, where the same table had grown long enough that
 * the one fact worth knowing at a glance -- is anything down -- was a scroll
 * away. A count answers that without reading anything.
 */
let svcFilter = null;
let ovContainers = [];

// running, degraded (restarting, dead, or running but failing its healthcheck),
// stopped, not installed -- the order the chips and the tiles both go in.
const svcDegraded = (c) => c.exists && (c.health === 'unhealthy' || c.status === 'restarting' || c.status === 'dead');
const svcGroup = (c) => (!c.exists ? 3 : svcDegraded(c) ? 1 : c.running ? 0 : 2);

function renderContainers(list) {
    if (list) ovContainers = [...list].sort((a, b) => svcGroup(a) - svcGroup(b));
    const box = $('svc-filters');
    const grid = $('ov-services');
    const hint = $('ov-services-hint');
    if (!box || !grid) return;

    if (!ovContainers.length) {
        box.innerHTML = '<span class="muted">Nothing on this machine yet.</span>';
        grid.hidden = true;
        hint.hidden = true;
        return;
    }

    // Each chip carries the same dot its tiles do: green running, red degraded,
    // amber stopped, grey absent. Degraded only appears while something is --
    // a permanent "0 degraded" would teach the eye to skip the red one.
    const groups = [
        [0, 'running', 'ok'],
        [1, 'degraded', 'bad'],
        [2, 'stopped', 'warn'],
        [3, 'not installed', ''],
    ];
    box.innerHTML = groups
        .map(([n, word, dot]) => {
            const count = ovContainers.filter((c) => svcGroup(c) === n).length;
            // A filter whose group has emptied since it was picked folds the
            // card rather than leaving it open on nothing. Checked before the
            // degraded chip is dropped, not after: degraded is the group most
            // likely to empty while open -- something recovers -- and returning
            // first left the card open on an empty grid with no chip lit.
            if (!count && svcFilter === n) svcFilter = null;
            if (!count && n === 1) return '';
            return `<button type="button" class="svc-filter${svcFilter === n ? ' active' : ''}" data-svc-filter="${n}" ${
                count ? '' : 'disabled'
            }><span class="svc-dot ${dot}"></span>${count} ${word}</button>`;
        })
        .join('');

    grid.hidden = svcFilter === null;
    hint.hidden = svcFilter !== 3;
    grid.innerHTML = ovContainers
        .filter((c) => svcFilter !== null && svcGroup(c) === svcFilter)
        .map((c) => {
            const [dot, word] = !c.exists
                ? ['', 'not installed']
                : svcDegraded(c)
                  ? ['bad', c.health === 'unhealthy' ? 'running, failing its health check' : c.status]
                  : c.running
                    ? ['ok', 'running']
                    : ['warn', c.status || 'stopped'];
            const uptime = c.running && c.startedAt ? `, up ${fmtDuration(c.startedAt)}` : '';
            // The whole line as a tooltip: a tile is narrow, and the status that
            // gets cut short is the long one -- which is the one worth reading.
            return `<div class="svc-card${c.exists ? '' : ' absent'}" title="${escapeHtml(`${c.label}: ${word}${uptime}`)}"><span class="svc-dot ${dot}"></span><div class="svc-meta"><strong>${escapeHtml(
                c.label,
            )}</strong><small>${escapeHtml(word + uptime)}</small></div></div>`;
        })
        .join('');
}

$('svc-filters')?.addEventListener('click', (event) => {
    const chip = event.target.closest('[data-svc-filter]');
    if (!chip) return;
    const n = Number(chip.dataset.svcFilter);
    svcFilter = svcFilter === n ? null : n;
    renderContainers();
});

/* The last host payload, kept so the app links can use the LAN address the
   server discovered. Null until the first status poll lands. */
let hostSnapshot = null;

async function refreshStatus() {
    let s;
    try {
        s = await api('/api/status');
    } catch {
        return;
    }
    if (reloadIfManagerRestarted(s.bootId)) return;

    const h = s.host ?? {};
    hostSnapshot = h;
    const ts = h.tailscale;
    $('ov-tailscale').textContent = ts
        ? [ts.name, ts.ip].filter(Boolean).join(' · ')
        : 'Not on a tailnet. With Tailscale installed and signed in on this machine, friends on your tailnet can join the server without port forwarding.';
    $('ov-tailscale').classList.toggle('muted', !ts);
    $('ov-hostname').textContent = h.hostname ?? '–';
    $('ov-platform').textContent = `${h.platform ?? '–'} (${h.arch ?? '?'})`;
    $('ov-cpus').textContent = h.cpus ? `${h.cpus} cores` : '–';
    $('ov-uptime').textContent = fmtUptime(h.uptime);
    // One minute, five, fifteen -- the three the kernel reports, in that order.
    $('ov-load').textContent = h.loadAverage?.length ? h.loadAverage.join('  ') : '–';

    // The LAN and Tailscale addresses the join addresses are built from.
    refreshAppLinks();

    renderMeter('ov-disk', h.disk, 'Disk usage');
    renderMeter('ov-mem', h.memory, 'Memory');
    renderMeter('ov-cpu', h.cpu && {
        percentUsed: h.cpu.percentUsed,
        detail: [h.cpu.cores && `${h.cpu.cores} cores`, h.cpu.model].filter(Boolean).join(' · '),
    }, 'Processor usage');
    renderContainers(h.containers);
}

// ------------------------------------------------------------------- apps ---

let appsState = null;

/*
 * Settings somebody has changed and not yet applied.
 *
 * loadApps runs after every job and every time the overlay closes, and it used
 * to write the saved settings back over every field each time. So: tick two
 * boxes, change a port, go to another page, come back -- and the form said
 * what was saved an hour ago,
 * and Apply would have sent that. Whatever was being edited was quietly gone.
 *
 * A form is dirty from its first input or change until it is applied, or until
 * Discard changes throws the edits away. While it is dirty its fields are left
 * alone; the badges, links and notices around it still update, because those
 * are about the app rather than about what is being typed.
 */
const dirtyForms = new Set();

/** The fields each form owns. Built on demand: MC_* are defined further down. */
const formFields = (name) =>
    ({
        minecraft: [...Object.values(MC_CHECKS), ...Object.values(MC_FIELDS)],
    })[name] ?? [];

const FORM_NAMES = ['minecraft'];

function setFormDirty(name, dirty) {
    if (dirty) dirtyForms.add(name);
    else dirtyForms.delete(name);
    // The way back out, shown only while there is something to go back from.
    const revert = $(`${name}-revert`);
    if (revert) revert.hidden = !dirty;
}
const isDirty = (name) => dirtyForms.has(name);

/** Which form a field belongs to, or null for one that is not a setting. */
function formOf(id) {
    if (!id) return null;
    return FORM_NAMES.find((name) => formFields(name).includes(id)) ?? null;
}

// One listener for every form: a field's own id says which form it is in.
for (const type of ['input', 'change']) {
    document.addEventListener(type, (event) => {
        const name = formOf(event.target?.id);
        if (name) setFormDirty(name, true);
    });
}

for (const name of FORM_NAMES) {
    $(`${name}-revert`)?.addEventListener('click', () => {
        setFormDirty(name, false);
        // Read back fresh rather than restored from a copy, so it is what the
        // server has now, not what it had when the editing started.
        loadApps().catch(() => {});
    });
}

async function loadApps() {
    const r = await api('/api/apps');
    appsState = r;
    const c = r.config;

    if (!isDirty('minecraft')) fillMinecraftSettings(c.minecraft ?? {});
    renderAppState('minecraft', r.apps.minecraft);

    // Everything above was drawn from the addresses known right now.
    appLinkInputs = appLinkSignature();

    const running = Boolean(r.apps.minecraft?.container?.running);
    setNavHealth('server', !c.minecraft?.enabled ? 'off' : running ? 'ok' : 'bad');
}

/** The apps the loops below are driven by: the one server. */
const APP_KEYS = ['minecraft'];

/**
 * This machine's address on Tailscale, or null when it is not on a tailnet.
 * The MagicDNS name when that is on, since it is the same for every device on
 * the tailnet and survives the 100.x address changing; the address otherwise.
 */
const tailscaleHost = () => hostSnapshot?.tailscale?.host ?? null;

/**
 * Which name the "on this network" link should use.
 *
 * The address in the address bar is right whenever it is already a local one,
 * and it is the better answer then: it is demonstrably reachable from wherever
 * this page is being read, whereas a discovered address is only inferred.
 *
 * It is wrong in one case, and it is a case that happens daily -- sitting at
 * home and opening the panel by its public name, which hairpin NAT allows and
 * habit encourages. The hostname is then the public name, and building a
 * "local" address out of it produced the public name labelled as if it were
 * the LAN, which is what this is fixing.
 */
function localHost() {
    const here = location.hostname;
    const lan = hostSnapshot?.lanAddress ?? null;

    // Already a real address on the network, and demonstrably reachable from
    // wherever this page is being read, so it beats anything inferred.
    if (here.endsWith('.local') || /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(here)) {
        return here;
    }

    // localhost is this *machine*, not this network. Echoing it back produced a
    // link labelled "on this network" that works only on the one computer the
    // panel happens to be open on -- paste it into a phone and nothing answers.
    // The discovered address is the one worth showing, so it wins here.
    if (here === 'localhost' || /^127\./.test(here) || /^\[?::1\]?$/.test(here)) {
        return lan ?? here;
    }

    // A public name: nothing about it is local, so only the discovered address
    // will do. Null when there is none, and then the row is left out rather
    // than guessed at.
    return lan;
}

/**
 * The message for an app that is switched on but has no container. Saying
 * "starting up" is right while it is still working and wrong once it has given
 * up, and a build that fails leaves exactly that second state behind, so the
 * outcome of the last attempt is what decides which one you get.
 */
function startFailure(state) {
    if (state.lastRun?.ok !== false) return null;
    const reason = (state.lastRun.error || '').trim();
    return `Could not start. ${reason ? `${reason} ` : ''}The full output is under All logs; switching it off and on again retries.`;
}

/**
 * The one word a status badge shows, and it comes from the container.
 *
 * Three states somebody can act on -- nothing there, there but stopped, up --
 * said in the panel's own words. Docker's own vocabulary leaks otherwise: a
 * container somebody switched off reports "exited", which is true, is not what
 * they did, and sits oddly next to a switch labelled off.
 */
function containerWord(container) {
    if (!container?.exists) return 'not installed';
    if (container.running) return 'running';
    if (container.status === 'restarting') return 'restarting';
    return 'stopped';
}

/**
 * What to say about an app that has no link to offer.
 *
 * Driven by the container and never by the saved `enabled` flag. That flag is
 * what separates stopped from uninstalled, so it stays true across a stop --
 * and reading it as "this is meant to be up" is how a service somebody had
 * switched off spent the whole time claiming to be starting up.
 */
function appStatusNote(state, { absent, stopped }) {
    const container = state.container ?? {};
    if (!container.exists) return { text: absent, bad: false };
    // A container that exists, is not running, and failed the last time it was
    // asked to. Not the same as one that was switched off.
    const failure = startFailure(state);
    if (failure) return { text: failure, bad: true };
    if (container.status === 'restarting') {
        return { text: 'Restarting. If it keeps doing this, All logs says why.', bad: true };
    }
    // Every caller shows a link instead of reaching this, but a helper whose
    // answer depends on that is one refactor away from saying "not running"
    // about something that is.
    if (container.running) return { text: 'Running.', bad: false };
    return { text: stopped, bad: false };
}

/*
 * The join addresses depend on two things that arrive on their own schedule:
 * the "on this network" address and the Tailscale one, both from the status
 * poll (hostSnapshot). refreshAppLinks redraws them when either changes.
 */
/** What the join addresses were last drawn from, so they are redrawn only on a change. */
let appLinkInputs = null;

const appLinkSignature = () =>
    JSON.stringify([
        hostSnapshot?.lanAddress ?? null,
        hostSnapshot?.tailscale?.host ?? null,
    ]);

/**
 * Redraws the join addresses -- and nothing else -- when the addresses they
 * are built from have changed since they were last drawn. Cheap enough to call
 * on every status poll: almost always the signature matches and it returns.
 */
function refreshAppLinks() {
    if (!appsState) return;
    const signature = appLinkSignature();
    if (signature === appLinkInputs) return;
    appLinkInputs = signature;
    renderMinecraftJoin();
}

function renderAppState(name, state) {
    const badge = $(`${name}-state`);
    const container = state.container ?? {};
    const running = container.running;
    badge.textContent = containerWord(container);
    badge.className = `tag ${!container.exists ? 'off' : running ? 'ok' : ''}`;

    const notice = $(`${name}-notice`);
    if (state.blockers?.length) {
        notice.hidden = false;
        notice.className = 'verdict bad';
        notice.textContent = state.blockers.join(' ');
    } else {
        notice.hidden = true;
    }

    if (name === 'minecraft') {
        const link = $('minecraft-link');
        link.hidden = false;
        if (running) {
            // The image's own health check is what knows when the world is
            // loaded. Until then a Java client gets "connection refused",
            // which reads as broken when it is only busy.
            const health = container.health;
            link.className = health === 'unhealthy' ? 'verdict bad' : health === 'starting' ? 'verdict' : 'verdict ok';
            link.textContent =
                health === 'starting'
                    ? 'Starting. The first time, it downloads the game and builds the world, which takes a few minutes. Players can join once this says ready.'
                    : health === 'unhealthy'
                      ? 'Running, but not answering players. The Log page shows what it last said.'
                      : 'Running and ready. Players can join with these addresses.';
        } else {
            const note = appStatusNote(state, {
                absent: 'Not installed yet. Installing downloads the server and leaves it switched off.',
                stopped: 'Not running. Its switch in the sidebar starts it.',
            });
            link.className = note.bad ? 'verdict bad' : 'verdict';
            link.textContent = note.text;
        }
        renderMinecraftJoin();

        $('minecraft-build').textContent = state.build?.builtAt
            ? `Image downloaded ${new Date(state.build.builtAt).toLocaleString()}.`
            : 'Not installed yet.';
    }
}

function collectAppConfig(name) {
    if (name === 'minecraft') return collectMinecraftSettings();
    return {};
}

for (const name of APP_KEYS) {
    // The switch is a power control: it takes effect on the spot. Everything
    // that needs an explicit Apply stays a checkbox.
    /*
     * Held from the click until the job the save started has finished, not
     * just until the PUT answers. The PUT only saves and queues the restart;
     * a second Apply pressed while that restart runs queued a second one
     * behind it, which is minutes of the same work twice.
     */
    $(`${name}-save`).addEventListener('click', async () => {
        const id = `${name}-save`;
        if (isHeld(id)) return;
        const err = $(`${name}-error`);
        err.hidden = true;
        holdControl(id);
        try {
            const r = await api(`/api/apps/${name}`, { method: 'PUT', body: { config: collectAppConfig(name) } });
            // Saved, so what is in the form is now what the server has, and
            // the next reload is free to write it back.
            setFormDirty(name, false);
            setTimeout(loadApps, 2000);
            if (r?.jobId) await waitForJob(r.jobId);
        } catch (e) {
            err.textContent = e.message;
            err.hidden = false;
            // The error line is on the Server page; the button may be on Settings.
            toast(e.message, 'bad');
        } finally {
            releaseControl(id);
        }
    });

    $(`${name}-update`).addEventListener('click', async () => {
        const id = `${name}-update`;
        if (isHeld(id)) return;
        const label = appsState?.apps?.[name]?.label ?? name;
        // Off for as long as the rebuild is queued or running, whatever a Check
        // pressed meanwhile says: the button is already doing what it offers.
        holdControl(id);
        /*
         * No confirmation here.
         *
         * An update is not destructive -- the data is in a volume, and a pull
         * that fails leaves the running container alone -- so a dialog in front
         * of it only asks the question the button already asked. It also came
         * after a Check, which is where the decision was actually made. The peek in the corner is the acknowledgement instead,
         * and the queue page is where it can be watched or cancelled.
         */
        let result = null;
        try {
            result = await queueAction({
                title: `Updating ${label}`,
                request: (headers) => api(`/api/apps/${name}/update`, { method: 'POST', headers }),
            });
        } finally {
            // Built, so the answer the check gave is spent: the button goes
            // back to needing a fresh one rather than staying lit over a commit
            // that is now the installed one. Anything else -- refused, failed,
            // cancelled -- leaves the update that was found still waiting, so
            // it comes back on.
            releaseControl(id, { enabled: !result?.ok });
        }
        if (result?.ok) {
            setAppStatus(name, 'current',
                'Updated to the newest image',
                'Check again whenever you want to know if it has moved on.');
            loadUpdateBanner();
        }
    });
}

/*
 * Check first, then update -- the same two steps as the panel's own.
 *
 * The Update button starts disabled and only opens once a check has found
 * something, so pressing it is always a decision about a known change rather
 * than a download on the off chance. The server is checked against the Docker
 * Hub tag it is made from.
 */
function setAppStatus(name, state, head, detail) {
    setUpdateStatus(state, head, detail, `${name}-check-status`);
}

/*
 * This leaves the button off while its own rebuild is queued or
 * running (isHeld): a Check pressed meanwhile still says what it found, and
 * lighting the button under a rebuild already in hand is how the same rebuild
 * got queued twice.
 */
function renderImageCheck(name, r) {
    const label = appsState?.apps?.[name]?.label ?? name;
    const update = $(`${name}-update`);
    const now = (r.versions ?? []).filter((v) => v.latest).map((v) => `${v.label} ${v.latest}`).join(' · ');

    if (r.neverBuilt) {
        setAppStatus(name, null, `${r.image} is ${now || r.shortSha}.`,
            `${label} is not installed yet, so there is nothing to compare it against. Installing it fetches this.`);
        update.disabled = true;
        return;
    }
    if (!r.updateAvailable) {
        setAppStatus(name, 'current', 'Up to date', `${now ? `${now} · ` : ''}${r.image}`);
        update.disabled = true;
        return;
    }

    const changed = (r.versions ?? []).filter((v) => v.running && v.latest && v.running !== v.latest);
    // Same version numbers, new image: the tag was rebuilt -- usually security
    // fixes to the operating system underneath, which never change the
    // headline version and are exactly the ones worth not sitting on.
    const what = changed.length
        ? changed.map((v) => `${v.label} ${v.running} → ${v.latest}`).join(' · ')
        : `${r.image} has been rebuilt upstream with the same version numbers, usually for security fixes underneath.`;
    const major = r.majorChanges?.length
        ? `\n${r.majorChanges.join(' and ')} would move to a new major version, so read the release notes first.`
        : '';
    setAppStatus(name, 'update', major ? 'Major update available' : 'Update available', what + major);
    update.disabled = isHeld(update.id);
}

/** When the server's image was last checked from this page, for the check on arrival. */
let imageCheckedAt = 0;

function checkMinecraftImage() {
    imageCheckedAt = Date.now();
    if (serviceState.minecraft?.installed !== false && !$('minecraft-check').disabled) $('minecraft-check').click();
}

for (const name of APP_KEYS) {
    $(`${name}-check`)?.addEventListener('click', async () => {
        const button = $(`${name}-check`);
        button.disabled = true;
        setAppStatus(name, 'checking', 'Checking…');
        try {
            const r = await api(`/api/apps/${name}/check`);
            renderImageCheck(name, r);
        } catch (e) {
            setAppStatus(name, 'error', 'Could not check', e.message);
        } finally {
            button.disabled = false;
            loadUpdateBanner();
        }
    });
}

// Restart, and whatever else gets one of these later. The same container
// actions as the sidebar switch, so they get the same queue.
for (const button of document.querySelectorAll('[data-app-action]')) {
    button.addEventListener('click', async () => {
        const [name, action] = button.dataset.appAction.split('/');
        const verb = ACTION_VERBS[action] ?? action;
        if (name === 'minecraft' && action === 'restart' && mcPlayers?.online?.length) {
            const n = mcPlayers.online.length;
            const sure = await askConfirm({
                title: 'Restart the Minecraft server?',
                body: `${n} player${n === 1 ? ' is' : 's are'} on now and will be disconnected. The world is saved first, and they can rejoin in a minute or two.`,
                confirmLabel: 'Restart',
            });
            if (!sure) return;
        }
        await queueAction({
            title: `${verb} ${appsState?.apps?.[name]?.label ?? name}`,
            request: (headers) => api(`/api/apps/${button.dataset.appAction}`, { method: 'POST', headers }),
        });
    });
}

// --------------------------------------------------------------- minecraft ---

/*
 * Settings go through Apply. Players do not: each
 * change to who can join is one small request answered on the spot, because
 * "let Sam in" is a thing done while Sam is standing there waiting.
 */

const MC_CHECKS = {
    pvp: 'mc-pvp',
    hardcore: 'mc-hardcore',
    forceGamemode: 'mc-force-gamemode',
    allowNether: 'mc-allow-nether',
    allowFlight: 'mc-allow-flight',
    commandBlocks: 'mc-command-blocks',
    onlineMode: 'mc-online-mode',
    consoles: 'mc-consoles',
    eula: 'mc-eula',
};
const MC_FIELDS = {
    gamemode: 'mc-gamemode',
    difficulty: 'mc-difficulty',
    maxPlayers: 'mc-max-players',
    motd: 'mc-motd',
    version: 'mc-version',
    memory: 'mc-memory',
    javaPort: 'mc-java-port',
    bedrockPort: 'mc-bedrock-port',
    viewDistance: 'mc-view-distance',
    simulationDistance: 'mc-sim-distance',
    spawnProtection: 'mc-spawn-protection',
    seed: 'mc-seed',
    levelType: 'mc-level-type',
};
const MC_NUMBERS = new Set(['maxPlayers', 'javaPort', 'bedrockPort', 'viewDistance', 'simulationDistance', 'spawnProtection']);

function fillMinecraftSettings(m) {
    for (const [key, id] of Object.entries(MC_CHECKS)) $(id).checked = Boolean(m[key]);
    // A field somebody is typing in is left alone, so a reload landing mid-edit
    // does not throw away what they were halfway through.
    for (const [key, id] of Object.entries(MC_FIELDS)) {
        if (document.activeElement !== $(id)) $(id).value = m[key] ?? '';
    }
}

function collectMinecraftSettings() {
    const out = { enabled: Boolean(appsState?.config?.minecraft?.enabled) };
    for (const [key, id] of Object.entries(MC_CHECKS)) out[key] = $(id).checked;
    for (const [key, id] of Object.entries(MC_FIELDS)) {
        const value = $(id).value.trim();
        out[key] = MC_NUMBERS.has(key) ? Number(value) : value;
    }
    if (!out.version) out.version = 'LATEST';
    return out;
}

// Ticking the licence is the one thing standing between an install and a
// server, so it saves itself rather than waiting for an Apply further down.
// While an apply is already running the button is held, and a click on it does
// nothing -- so that is said, rather than the tick looking saved when it is not.
$('mc-eula').addEventListener('change', () => {
    if (isHeld('minecraft-save')) {
        toast('Settings are still being applied. Press Apply settings once that has finished.', 'bad');
        return;
    }
    $('minecraft-save').click();
});

/** The addresses to type into each game, built from the address that works from here. */
function renderMinecraftJoin() {
    const cfg = appsState?.config?.minecraft;
    const installed = Boolean(appsState?.apps?.minecraft?.container?.exists);
    $('mc-join').hidden = !installed || !cfg;
    if (!cfg) return;

    const host = localHost() ?? 'this machine';
    // A port the game assumes is left off, because the box that asks for it
    // is then one fewer thing to get wrong.
    $('mc-join-java').textContent = Number(cfg.javaPort) === 25565 ? host : `${host}:${cfg.javaPort}`;
    $('mc-join-bedrock').textContent = `${host}   port ${cfg.bedrockPort}`;
    // Friends on your tailnet join with no port forwarding at all. Consoles
    // cannot run Tailscale, so for them this line is no use, and it says so.
    const ts = tailscaleHost();
    $('mc-join-ts').hidden = !ts;
    if (ts) {
        $('mc-join-ts-java').textContent = Number(cfg.javaPort) === 25565 ? ts : `${ts}:${cfg.javaPort}`;
        $('mc-join-ts-bedrock').textContent = `${ts}   port ${cfg.bedrockPort}`;
    }
    $('mc-fwd-java').textContent = cfg.javaPort;
    $('mc-fwd-bedrock').textContent = cfg.bedrockPort;
    $('mc-fwd-host').textContent = hostSnapshot?.lanAddress ?? 'this machine';
}

$('mc-public-ip').addEventListener('click', async () => {
    const button = $('mc-public-ip');
    const out = $('mc-public-ip-value');
    // A second click hides it again, for a screen someone else can see.
    if (!out.hidden) {
        out.hidden = true;
        out.textContent = '';
        button.textContent = 'Show my public address';
        return;
    }
    button.disabled = true;
    try {
        const { address } = await api('/api/apps/minecraft/public-address');
        const cfg = appsState?.config?.minecraft ?? {};
        out.hidden = false;
        out.textContent = address
            ? `Java ${Number(cfg.javaPort) === 25565 ? address : `${address}:${cfg.javaPort}`} · Bedrock ${address} port ${cfg.bedrockPort}`
            : 'Unknown';
        button.textContent = 'Hide my public address';
    } catch (e) {
        toast(e.message, 'bad');
    } finally {
        button.disabled = false;
    }
});

// --- players ---

let mcPlayers = null;
let mcPlayersBusy = false;

async function loadMinecraftPlayers() {
    if (mcPlayersBusy) return;
    mcPlayersBusy = true;
    try {
        mcPlayers = await api('/api/apps/minecraft/players');
        renderMinecraftPlayers();
        renderMinecraftJoin();
        loadMinecraftConsoles();
    } catch {
        /* the next poll tries again */
    } finally {
        mcPlayersBusy = false;
    }
}

const mcKey = (p) => (p.uuid ? p.uuid : String(p.name).toLowerCase());
const mcEdition = (p) => (p.platform === 'bedrock' ? 'Bedrock' : 'Java');

function mcButton(player, action, label, extra = '') {
    return `<button type="button" class="ghost mini ${extra}" data-mc-act="${action}" data-mc-name="${escapeHtml(player.name)}" data-mc-uuid="${escapeHtml(player.uuid ?? '')}" data-mc-platform="${player.platform === 'bedrock' ? 'bedrock' : 'java'}">${label}</button>`;
}

/* "5 min ago", "yesterday 10:41 PM", "Dec 25, 4:58 PM": when someone last tried. */
function mcWhen(iso) {
    const t = new Date(iso);
    if (Number.isNaN(t.getTime())) return '';
    const mins = Math.round((Date.now() - t) / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return `${mins} min ago`;
    const time = t.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    const day = new Date();
    day.setHours(0, 0, 0, 0);
    if (t >= day) return `today ${time}`;
    if (t >= day - 86_400_000) return `yesterday ${time}`;
    return `${t.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${time}`;
}

function mcRow(player, note, buttons) {
    return `<div class="media-row">
        <div class="mc-player"><strong>${escapeHtml(player.name)}</strong><span class="tag">${mcEdition(player)}</span>${
            note ? `<span class="muted">${escapeHtml(note)}</span>` : ''
        }</div>
        <div class="mc-actions">${buttons.join('')}</div>
    </div>`;
}

function renderMinecraftPlayers() {
    const p = mcPlayers;
    if (!p) return;

    const note = $('mc-players-note');
    const msg = !p.installed
        ? 'Minecraft is not installed yet.'
        : p.error
          ? p.error
          : !p.running
            ? 'The server is stopped. The list, operators and bans can still be changed here, and take effect when it starts.'
            : !p.ready
              ? 'The server is starting. Changes to the list work now; kicking waits until it is up.'
              : null;
    note.hidden = !msg;
    note.className = p.error ? 'verdict bad' : 'verdict';
    note.textContent = msg ?? '';

    const allowed = new Set(p.whitelist.map(mcKey));
    const opped = new Set(p.ops.map(mcKey));

    // --- online ---
    $('mc-online-count').textContent = p.running && p.ready ? `${p.online.length} of ${p.max ?? '?'}` : '–';
    $('mc-online').innerHTML = !p.running
        ? '<p class="muted">The server is not running.</p>'
        : !p.ready
          ? '<p class="muted">Starting up…</p>'
          : !p.online.length
            ? '<p class="muted">Nobody is playing right now.</p>'
            : p.online
                  .map((player) =>
                      mcRow(player, opped.has(mcKey(player)) ? 'operator' : '', [
                          // Shown with the list off too, so it can be filled from whoever is
                          // already playing before it is switched on.
                          !allowed.has(mcKey(player)) ? mcButton(player, 'allow', 'Add to allow list') : '',
                          opped.has(mcKey(player)) ? mcButton(player, 'deop', 'Remove operator') : mcButton(player, 'op', 'Make operator'),
                          mcButton(player, 'kick', 'Kick'),
                          mcButton(player, 'ban', 'Ban', 'danger'),
                      ]),
                  )
                  .join('');

    // --- tried to join ---
    const attempts = p.attempts ?? [];
    $('mc-attempts-count').textContent = String(attempts.length);
    $('mc-attempts').innerHTML = attempts.length
        ? attempts
              .map((a) =>
                  mcRow(a, `${mcWhen(a.last)}${a.tries > 1 ? ` · ${a.tries} tries` : ''} · from ${a.ip}`, [
                      mcButton(a, 'allow', 'Add to allow list'),
                      `<button type="button" class="ghost mini" data-mc-dismiss="${escapeHtml(a.name)}">Dismiss</button>`,
                  ]),
              )
              .join('')
        : '<p class="muted">Nobody has been turned away.</p>';

    // --- allow list ---
    const toggle = $('mc-wl-on');
    // Left alone while its own request is out: minecraftAct reloads this list
    // before it returns, and that redraw used to switch it back on mid-request.
    if (!isHeld('mc-wl-on')) toggle.checked = Boolean(p.whitelistOn);
    toggle.disabled = !p.installed || isHeld('mc-wl-on');
    $('mc-wl-hint').textContent = p.whitelistOn
        ? 'On: only the players below can join. Everyone else is turned away at the door.'
        : 'Off: anyone who knows the address can join. The list below is kept, and applies the moment this is turned on.';
    $('mc-wl-list').innerHTML = p.whitelist.length
        ? p.whitelist.map((player) => mcRow(player, '', [mcButton(player, 'disallow', 'Remove')])).join('')
        : '<p class="muted">Nobody on the list yet.</p>';

    $('mc-ops-list').innerHTML = p.ops.length
        ? p.ops.map((player) => mcRow(player, '', [mcButton(player, 'deop', 'Remove')])).join('')
        : '<p class="muted">No operators. Without one, nobody can use commands in the game, only on the Log page here.</p>';

    $('mc-bans-list').innerHTML =
        p.bans.length || p.ipBans.length
            ? [
                  ...p.bans.map((player) => mcRow(player, player.reason || '', [mcButton(player, 'pardon', 'Unban')])),
                  // Address bans are made in the game with /ban-ip. Shown so
                  // they are not invisible, lifted from the console.
                  ...p.ipBans.map(
                      (b) => `<div class="media-row"><div class="mc-player"><strong>${escapeHtml(b.ip)}</strong><span class="tag">address</span><span class="muted">${escapeHtml(b.reason || '')} · lift with pardon-ip on the Log page</span></div></div>`,
                  ),
              ].join('')
            : '<p class="muted">Nobody is banned.</p>';
}

async function minecraftAct(body, { quiet = false } = {}) {
    try {
        const r = await api('/api/apps/minecraft/players', { method: 'POST', body });
        if (!quiet) toast(r.message || 'Done.');
        return true;
    } catch (e) {
        toast(e.message, 'bad');
        return false;
    } finally {
        loadMinecraftPlayers();
    }
}

$('mc-wl-on').addEventListener('change', async () => {
    const box = $('mc-wl-on');
    const wanted = box.checked;
    holdControl('mc-wl-on');
    let ok = false;
    try {
        ok = await minecraftAct({ action: 'whitelist', enabled: wanted });
    } finally {
        if (!ok) box.checked = !wanted;
        releaseControl('mc-wl-on', { enabled: mcPlayers?.installed !== false });
    }
});

/** An Add button and the name box beside it, Enter included. */
function mcAddForm(inputId, platformId, buttonId, action, { reasonId = null, after = null } = {}) {
    const submit = async () => {
        const name = $(inputId).value.trim();
        if (!name) return toast('Type a name first.', 'bad');
        const body = { action, name, platform: $(platformId).value };
        if (reasonId) body.reason = $(reasonId).value.trim();
        if (after && !(await after(body))) return;
        $(buttonId).disabled = true;
        const ok = await minecraftAct(body);
        $(buttonId).disabled = false;
        if (ok) {
            $(inputId).value = '';
            if (reasonId) $(reasonId).value = '';
        }
    };
    $(buttonId).addEventListener('click', submit);
    for (const id of [inputId, reasonId].filter(Boolean)) {
        $(id).addEventListener('keydown', (event) => {
            if (event.key === 'Enter') {
                event.preventDefault();
                submit();
            }
        });
    }
}

mcAddForm('mc-wl-name', 'mc-wl-platform', 'mc-wl-add', 'allow');
mcAddForm('mc-ops-name', 'mc-ops-platform', 'mc-ops-add', 'op');
mcAddForm('mc-ban-name', 'mc-ban-platform', 'mc-ban-add', 'ban', { reasonId: 'mc-ban-reason' });

// Player buttons appear on both the Server and the Players pages.
document.addEventListener('click', async (event) => {
    const button = event.target.closest?.('[data-mc-act]');
    if (!button) return;
    const { mcAct: action, mcName: name, mcUuid: uuid, mcPlatform: platform } = button.dataset;

    if (action === 'ban') {
        const sure = await askConfirm({
            title: `Ban ${name}?`,
            body: 'They are put out of the game and cannot come back until they are unbanned, whether or not they are on the list.',
            confirmLabel: 'Ban',
            danger: true,
        });
        if (!sure) return;
    }
    button.disabled = true;
    await minecraftAct({ action, name, uuid: uuid || undefined, platform });
});

// Off the tried-to-join list until they try again.
document.addEventListener('click', async (event) => {
    const button = event.target.closest?.('[data-mc-dismiss]');
    if (!button) return;
    button.disabled = true;
    try {
        await api('/api/apps/minecraft/attempts/dismiss', { method: 'POST', body: { name: button.dataset.mcDismiss } });
    } catch (e) {
        toast(e.message, 'bad');
    } finally {
        loadMinecraftPlayers();
    }
});

// --- xbox, playstation, switch ---

/*
 * The bridge's progress, said as the next thing to do: sign it in, then tell
 * console players which gamertag to add. Everything here is read from the
 * server log by the panel, because that is the only place the bridge reports.
 */
async function loadMinecraftConsoles() {
    let c;
    try {
        c = await api('/api/apps/minecraft/consoles');
    } catch {
        $('mc-consoles-checked').textContent = 'Could not check just now.';
        return;
    }
    $('mc-consoles-checked').textContent = `Checked ${new Date().toLocaleTimeString()}`;
    // Failing to sign in stops the bridge until the server restarts, so these
    // states need a way forward as well as a way to look again.
    const retry = { 'sign-in': 'Get a new code', 'no-profile': 'Try again', age: 'Try again', error: 'Try again' }[c.state];
    $('mc-consoles-actions').hidden = c.state === 'off';
    $('mc-consoles-retry').hidden = !retry;
    $('mc-consoles-retry').textContent = retry ?? 'Try again';
    // Only once an account is known. Before that there is nothing to forget:
    // the next code can be used with whichever account they like.
    $('mc-consoles-reset').hidden = !c.gamertag;
    const tag = $('mc-consoles-tag');
    const body = $('mc-consoles-body');
    const words = {
        off: ['off', ''],
        stopped: ['waiting', ''],
        starting: ['starting', ''],
        'sign-in': ['needs sign-in', 'warn'],
        'no-profile': ['needs an Xbox profile', 'warn'],
        age: ['needs attention', 'warn'],
        error: ['not working', 'warn'],
        connecting: ['connecting', ''],
        ready: ['ready', 'ok'],
    };
    const [word, kind] = words[c.state] ?? [c.state, ''];
    tag.textContent = word;
    tag.className = `tag ${kind}`;

    // Rewritten only when something changed, so a half-read code does not
    // flicker away under somebody every few seconds.
    const signature = JSON.stringify(c);
    if (body.dataset.sig === signature) return;
    body.dataset.sig = signature;

    const joinSteps = (gamertag) => `
        <ol class="steps">
          <li>On the console, open Minecraft and go to <strong>Play → Friends</strong>.</li>
          <li>Choose <strong>Add Friend</strong> (or <em>Find Cross-Platform Friends</em>) and search for <code>${escapeHtml(gamertag)}</code>. Add it.</li>
          <li>Within a minute the server appears under <strong>Joinable Friends</strong>. Select it to play.</li>
        </ol>
        <p class="hint">
          The account accepts friend requests by itself. It forgets players who
          have not joined for 15 days, who just add it again. If
          <em>Only players on this list can join</em> is on, add each player's
          gamertag to the list too, as Bedrock. On PlayStation and Switch the
          player has to be signed in to their Microsoft account inside
          Minecraft, and the account must allow cross-network play.
        </p>`;

    if (c.state === 'off') {
        body.innerHTML = `<p class="muted">Off. Consoles have no Add Server button, so they cannot join yet. Turn on
            <strong>Let Xbox, PlayStation and Switch players join</strong> under Settings, and the server will join
            them through the Friends tab.</p>`;
    } else if (c.state === 'stopped') {
        body.innerHTML = '<p class="muted">On, and it starts with the server. Start Minecraft and this card shows what to do next.</p>';
    } else if (c.state === 'starting') {
        body.innerHTML = '<p class="muted">The server is starting. The console bridge signs in once the world has loaded, usually within a minute or two.</p>';
    } else if (c.state === 'sign-in') {
        const signIn = microsoftSignInUrl(c.url);
        const open = signIn
            ? `<a href="${escapeHtml(signIn)}" target="_blank" rel="noreferrer noopener">${escapeHtml(signIn)} ↗</a>`
            : `<code>${escapeHtml(c.url ?? '')}</code>`;
        body.innerHTML = `
          <p>Sign the server in to its own Microsoft account. Once is enough; it remembers it.
            A new account needs an Xbox profile first: sign in to
            <a href="https://www.xbox.com" target="_blank" rel="noreferrer noopener">xbox.com ↗</a> with it once and pick a gamertag.</p>
          ${signIn ? '' : `<p class="verdict bad">The address below came from the server's log and does not look like a Microsoft one, so it is not a link here.
            Microsoft's own page for these codes is <code>https://www.microsoft.com/link</code>. Do not sign in anywhere else.</p>`}
          <ol class="steps">
            <li>Open ${open} on any device.</li>
            <li>Enter the code <code class="mc-code">${escapeHtml(c.code)}</code></li>
            <li>Sign in with the <strong>spare</strong> account, using its password (not a passwordless sign-in).</li>
          </ol>
          <p class="hint">This card moves on by itself once it has worked. Codes expire after about fifteen minutes. Get a new code restarts the server, which takes about a minute.</p>`;
    } else if (c.state === 'no-profile') {
        body.innerHTML = `
          <p class="verdict bad">Microsoft accepted that sign-in, but the account has no Xbox profile yet, so it cannot host a game.</p>
          <ol class="steps">
            <li>Open <a href="https://www.xbox.com" target="_blank" rel="noreferrer noopener">xbox.com ↗</a>, sign in with the same account, and follow the prompts to pick a gamertag.</li>
            <li>Come back and press <strong>Try again</strong>. The server restarts, which takes about a minute.</li>
            <li>Enter the new code this card shows, and sign in again.</li>
          </ol>`;
    } else if (c.state === 'age') {
        body.innerHTML = `<p class="verdict bad">Microsoft wants that account's age confirmed before it can play online. Sign in to
            <a href="https://www.xbox.com" target="_blank" rel="noreferrer noopener">xbox.com ↗</a> with it, finish the age check, then press Try again.</p>`;
    } else if (c.state === 'error') {
        body.innerHTML = `<p class="verdict bad">The console bridge stopped with an error, so consoles cannot join right now. Java and Bedrock players are not affected. Try again restarts the server, and the Log page has the full story.</p>
            <p class="hint">${escapeHtml(c.error ?? '')}</p>`;
    } else {
        body.innerHTML = `
          <p>${c.state === 'ready' ? 'Ready.' : 'Signed in, and opening the session…'} The server's account is
            <code class="mc-code">${escapeHtml(c.gamertag)}</code>
            <span class="muted">(${fmtNum(c.friends)} of ${fmtNum(c.maxFriends)} friends)</span></p>
          ${joinSteps(c.gamertag)}`;
    }
}

/**
 * The sign-in address, but only if it really is Microsoft's.
 *
 * It is read out of the Minecraft server's log, and anything that can get a
 * line into that log -- a player's chat message, a plugin, a crafted name --
 * could otherwise put a link of its choosing on this card, next to the words
 * "sign in with the spare account". So it is a link only when it is https on
 * one of the hosts Microsoft signs people in from, subdomains included, and
 * shown as plain text with a warning when it is anything else. The pattern
 * that pulls it out of the log is anchored on the server as well; this is the
 * second lock, at the point where it becomes clickable.
 */
const MICROSOFT_HOSTS = ['microsoft.com', 'live.com', 'microsoftonline.com', 'xbox.com'];

function microsoftSignInUrl(raw) {
    let url;
    try {
        url = new URL(String(raw ?? '').trim());
    } catch {
        return null;
    }
    // No credentials and no odd port: https://microsoft.com@evil.example/ is a
    // link to evil.example, and none of Microsoft's pages need either.
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
    const host = url.hostname.toLowerCase();
    return MICROSOFT_HOSTS.some((d) => host === d || host.endsWith(`.${d}`)) ? url.href : null;
}

$('mc-consoles-reset').addEventListener('click', resetMinecraftConsoles);

$('mc-consoles-check').addEventListener('click', async () => {
    const button = $('mc-consoles-check');
    button.disabled = true;
    await loadMinecraftConsoles();
    button.disabled = false;
});

$('mc-consoles-retry').addEventListener('click', async () => {
    const online = mcPlayers?.online?.length ?? 0;
    if (online) {
        const sure = await askConfirm({
            title: 'Restart the server?',
            body: `${online === 1 ? '1 player is' : `${online} players are`} on the server and will be disconnected for about a minute.`,
            confirmLabel: 'Restart',
        });
        if (!sure) return;
    }
    const button = $('mc-consoles-retry');
    button.disabled = true;
    await queueAction({
        title: 'Restarting Minecraft to sign in again',
        request: (headers) => api('/api/apps/minecraft/restart', { method: 'POST', headers }),
    });
    button.disabled = false;
    loadMinecraftConsoles();
});

async function resetMinecraftConsoles() {
    const sure = await askConfirm({
        title: 'Use a different account?',
        body: 'The server forgets the account it signed in with, and its friend list. Console players will need to add the new account instead.\n\nThe server restarts to ask for the new sign-in, which disconnects everyone for about a minute.',
        confirmLabel: 'Sign out and restart',
    });
    if (!sure) return;
    try {
        const r = await api('/api/apps/minecraft/consoles/reset', { method: 'POST' });
        toast(r.restarting ? 'Signed out. Restarting to ask for a new account.' : 'Signed out. The next start asks for an account.');
    } catch (e) {
        toast(e.message, 'bad');
    }
    $('mc-consoles-body').dataset.sig = '';
    loadMinecraftConsoles();
}

// --- worlds ---

let mcWorlds = null;

async function loadMinecraftWorlds() {
    try {
        mcWorlds = await api('/api/apps/minecraft/worlds');
    } catch (e) {
        $('mc-worlds-list').innerHTML = `<p class="error">${escapeHtml(e.message)}</p>`;
        return;
    }
    const list = mcWorlds.worlds;
    const note = $('mc-worlds-note');
    const hasCurrent = list.some((w) => w.current);
    const msg = !mcWorlds.installed
        ? 'Minecraft is not installed yet, so there are no worlds to show.'
        : !hasCurrent
          ? `The server is set to "${mcWorlds.current}", which does not exist yet. It makes a new world with that name the next time it starts.`
          : null;
    note.hidden = !msg;
    note.textContent = msg ?? '';

    $('mc-worlds-list').innerHTML = list.length
        ? list
              .map((w) => {
                  const facts = [
                      w.version ? `Minecraft ${w.version}` : null,
                      humanBytes(w.bytes),
                      w.lastPlayed ? `last played ${new Date(w.lastPlayed).toLocaleDateString()}` : null,
                  ].filter(Boolean);
                  // The name inside the world is what people recognise, but the
                  // folder is what the panel and the server call it.
                  const title = w.levelName || w.name;
                  return `<div class="media-row">
                      <div class="mc-player">
                        <strong>${escapeHtml(title)}</strong>
                        ${w.current ? '<span class="tag ok">in use</span>' : ''}
                        ${w.newer ? '<span class="tag warn">newer than this server</span>' : ''}
                        <span class="muted">${title === w.name ? '' : `${escapeHtml(w.name)} · `}${escapeHtml(facts.join(' · '))}</span>
                      </div>
                      ${w.current ? '' : `<div class="mc-actions"><button type="button" class="ghost mini" data-mc-world="${escapeHtml(w.name)}">Switch to this world</button></div>`}
                  </div>`;
              })
              .join('')
        : '<p class="muted">No worlds yet. The server makes its first one when it first starts, or add your own below.</p>';
}


$('mc-worlds-list').addEventListener('click', async (event) => {
    const button = event.target.closest?.('[data-mc-world]');
    if (!button) return;
    const name = button.dataset.mcWorld;
    const world = mcWorlds?.worlds?.find((w) => w.name === name);
    const label = world?.levelName || name;

    if (mcWorlds?.running || world?.newer) {
        const online = mcPlayers?.online?.length ?? 0;
        const sure = await askConfirm({
            title: `Switch to ${label}?`,
            body: [
                mcWorlds?.running
                    ? online
                        ? `The server restarts, which disconnects ${online === 1 ? 'the 1 player' : `all ${online} players`} for about a minute.`
                        : 'The server restarts, which takes about a minute.'
                    : null,
                'The current world is saved and kept.',
                world?.newer
                    ? `\n${label} was made with a newer Minecraft than the world in use. If the server has not moved to that version, it will refuse to start until you switch back or set a newer version.`
                    : null,
            ].filter(Boolean).join(' '),
            confirmLabel: 'Switch',
        });
        if (!sure) return;
    }
    button.disabled = true;
    const result = await queueAction({
        title: `Switching Minecraft to ${label}`,
        request: (headers) => api('/api/apps/minecraft/worlds/switch', { method: 'POST', headers, body: { name } }),
    });
    if (!result.ok && result.error) toast(result.error, 'bad');
    button.disabled = false;
    loadMinecraftWorlds();
    loadApps();
});

const worldAddResult = (result) => {
    if (result.ok) toast('World added. Press Switch to this world when you want to play it.');
    else if (result.error) toast(result.error, 'bad');
    loadMinecraftWorlds();
};

/** XHR rather than fetch, because only XHR reports how far an upload has got. */
function sendWorldFile(file, headers) {
    return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', `/api/apps/minecraft/worlds/upload?filename=${encodeURIComponent(file.name)}`);
        xhr.setRequestHeader('Content-Type', 'application/octet-stream');
        for (const [key, value] of Object.entries(headers)) xhr.setRequestHeader(key, value);
        xhr.upload.addEventListener('progress', (event) => {
            if (!event.lengthComputable) return;
            const pct = Math.round((event.loaded / event.total) * 100);
            $('mc-world-pct').textContent = `${pct}%`;
            $('mc-world-bar').style.width = `${pct}%`;
        });
        xhr.addEventListener('load', () => {
            let data = {};
            try {
                data = JSON.parse(xhr.responseText);
            } catch {
                /* a proxy's error page, for one */
            }
            if (xhr.status === 401) showLogin();
            if (xhr.status >= 200 && xhr.status < 300) resolve(data);
            else if (xhr.status === 413) reject(new Error(data.error || 'That file is too big to send this way. Open the panel by its home address, or add it from this machine.'));
            else reject(new Error(data.error || `The upload failed (${xhr.status}).`));
        });
        xhr.addEventListener('error', () => reject(new Error('The upload was cut off. Check the connection and try again.')));
        xhr.send(file);
    });
}

$('mc-world-upload').addEventListener('click', async () => {
    const box = $('mc-world-file');
    const file = box.files?.[0];
    if (!file) return toast('Choose a file first.', 'bad');
    // Said now rather than after sending all of it.
    if (/\.(?:mcworld|mctemplate)$/i.test(file.name)) {
        return toast('That is a Bedrock world, and this server runs Java worlds. Convert it with Chunker first (chunker.app).', 'bad');
    }
    const button = $('mc-world-upload');
    button.disabled = true;
    $('mc-world-progress').hidden = false;
    $('mc-world-pct').textContent = '0%';
    $('mc-world-bar').style.width = '0%';
    const result = await queueAction({
        title: `Adding ${file.name}`,
        request: (headers) => sendWorldFile(file, headers),
    });
    $('mc-world-progress').hidden = true;
    button.disabled = false;
    if (result.ok) box.value = '';
    worldAddResult(result);
});

// --- folder picker for "Add from this machine" ---

const browse = { path: '', busy: false };

async function browseTo(path) {
    if (browse.busy) return;
    browse.busy = true;
    const list = $('browse-list');
    list.innerHTML = '<p class="muted">Loading…</p>';
    const q = path ? `?path=${encodeURIComponent(path)}` : '';
    const r = await api(`/api/apps/minecraft/browse${q}`).catch((err) => ({ ok: false, error: err.message }));
    browse.busy = false;
    const data = r.data ?? r;
    if (r.ok === false || !data.entries) {
        list.innerHTML = '';
        const p = document.createElement('p');
        p.className = 'muted';
        p.textContent = r.error ?? data.error ?? 'That folder could not be listed.';
        list.append(p);
        return;
    }
    browse.path = data.path;
    $('browse-path').textContent = data.path;
    $('browse-up').disabled = !data.parent;
    $('browse-up').onclick = () => data.parent && browseTo(data.parent);
    $('browse-choose').disabled = !data.isWorld;
    $('browse-choose').textContent = data.isWorld ? 'Choose this world' : 'Choose this folder';

    const places = $('browse-places');
    places.innerHTML = '';
    for (const place of data.places ?? []) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'browse-place';
        b.textContent = place.label;
        b.onclick = () => browseTo(place.path);
        places.append(b);
    }

    list.innerHTML = '';
    if (!data.entries.length) {
        list.innerHTML = '<p class="muted">Nothing in here: no folders, worlds or world archives.</p>';
    }
    for (const entry of data.entries) {
        const full = data.path === '/' ? `/${entry.name}` : `${data.path}/${entry.name}`;
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `browse-entry browse-${entry.kind}`;
        const icon = { world: '🌍', folder: '📁', archive: '📦' }[entry.kind];
        const name = document.createElement('span');
        name.textContent = entry.name;
        b.append(icon + ' ', name);
        if (entry.kind !== 'folder') {
            const tag = document.createElement('span');
            tag.className = 'browse-tag';
            tag.textContent = entry.kind === 'world' ? 'World' : 'Archive';
            b.append(tag);
        }
        b.onclick = () => (entry.kind === 'folder' ? browseTo(full) : pickBrowsed(full));
        list.append(b);
    }
}

function pickBrowsed(path) {
    $('mc-world-path').value = path;
    $('browse-dialog').close();
    $('mc-world-add').focus();
}

$('mc-world-browse').addEventListener('click', () => {
    $('browse-dialog').showModal();
    const typed = $('mc-world-path').value.trim();
    browseTo(typed.startsWith('/') ? typed : browse.path);
});
$('browse-choose').addEventListener('click', () => browse.path && pickBrowsed(browse.path));
$('browse-cancel').addEventListener('click', () => $('browse-dialog').close());
$('browse-close').addEventListener('click', () => $('browse-dialog').close());

$('mc-world-add').addEventListener('click', async () => {
    const box = $('mc-world-path');
    const path = box.value.trim();
    if (!path) return toast('Type the path first.', 'bad');
    const button = $('mc-world-add');
    button.disabled = true;
    const result = await queueAction({
        title: `Adding ${path.split('/').filter(Boolean).pop() ?? 'a world'}`,
        request: (headers) => api('/api/apps/minecraft/worlds/import', { method: 'POST', headers, body: { path } }),
    });
    button.disabled = false;
    if (result.ok) box.value = '';
    worldAddResult(result);
});

// --- log ---

let mcLogBusy = false;

async function loadMinecraftLog() {
    if (mcLogBusy) return;
    mcLogBusy = true;
    const view = $('mc-log');
    try {
        if (!appsState?.apps?.minecraft?.container?.exists) {
            view.textContent = 'Minecraft is not installed yet.';
            return;
        }
        const { text } = await api('/api/logs?container=minecraft&tail=800');
        // Kept at the bottom only if it already was, so scrolling back to read
        // something is not undone by the next refresh.
        const atBottom = view.scrollHeight - view.scrollTop - view.clientHeight < 40;
        // Paper colours its console, and the codes would show as junk.
        view.textContent =
            String(text ?? '')
                .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
                .split('\n')
                // The server logs two lines for every console connection, and
                // this page's own player list makes one every eight seconds.
                // Left in, they bury anything worth reading.
                .filter((line) => !/Thread RCON Client .* (?:started|shutting down)/.test(line))
                .join('\n') || 'Nothing logged yet.';
        if (atBottom) view.scrollTop = view.scrollHeight;
    } catch {
        /* the next poll tries again */
    } finally {
        mcLogBusy = false;
    }
}

async function sendMinecraftCommand(command) {
    const out = $('mc-command-out');
    try {
        const r = await api('/api/apps/minecraft/command', { method: 'POST', body: { command } });
        out.hidden = false;
        out.textContent = `> ${command}\n${r.output}`;
        return true;
    } catch (e) {
        toast(e.message, 'bad');
        return false;
    } finally {
        loadMinecraftLog();
    }
}

$('mc-command-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const box = $('mc-command');
    const command = box.value.trim();
    if (!command) return;
    if (await sendMinecraftCommand(command)) box.value = '';
});

for (const button of document.querySelectorAll('[data-mc-command]')) {
    button.addEventListener('click', () => sendMinecraftCommand(button.dataset.mcCommand));
}

/*
 * Kept fresh only while somebody is looking. The player list costs a console
 * command and the log a docker call, which is nothing once and wasteful every
 * few seconds from a tab sitting in the background.
 */
const pageOpen = (...names) => pollable() && names.some((n) => $(`tab-${n}`)?.classList.contains('active'));
setInterval(() => {
    if (pageOpen('server', 'players')) loadMinecraftPlayers();
}, 8000);
setInterval(() => {
    if (pageOpen('log')) loadMinecraftLog();
}, 3000);

// -------------------------------------------------------------- lifecycle ---

/**
 * Install, run, uninstall.
 *
 * The sidebar switch used to mean "exists or does not", so turning something
 * off threw away an hour of building. Now a service that has never been
 * installed offers a button that says so, and the switch only appears once
 * there is something to switch: from then on it starts and stops, and nothing
 * it does removes anything.
 *
 * Removing is its own tab, under Panel settings, and says what it will delete.
 */
let serviceState = {};

/* What "and its data" actually means, in plain words, for the confirmation
   dialog. */
const UNINSTALL_COPY = {
    minecraft: 'the world and everything built in it, and the allow list, operators and bans',
};
const uninstallCopy = (key) => UNINSTALL_COPY[key] ?? 'its data';

async function loadServices() {
    try {
        serviceState = (await api('/api/services')).services ?? {};
    } catch {
        return;
    }
    for (const [key, state] of Object.entries(serviceState)) {
        renderServiceRow(key, state);
        renderInstallGate(key, state);
    }
    renderUninstallCards();
}

/** The sidebar row: a button before it exists, a switch after. */
function renderServiceRow(key, state) {
    const input = navSwitch(key);
    if (!input) return;
    const label = input.closest('.switch');
    // On a phone the switch sits on the Server page (see placeNav), so its
    // sidebar row is found through the row's own dot rather than around it.
    const row = label?.closest('.nav-row') ?? document.querySelector(`.nav-dot[data-health="${state?.tab ?? key}"]`)?.closest('.nav-row');
    if (!row) return;

    let button = row.querySelector('[data-install]');
    if (!button) {
        button = document.createElement('button');
        button.className = 'nav-install';
        button.dataset.install = key;
        button.textContent = 'Install';
        row.appendChild(button);
    }

    const installed = Boolean(state?.installed);
    // Something with nothing to run would get the Install button like everything
    // else, and then no control at all -- rather than a toggle claiming to start
    // something that does not run.
    const runnable = state?.runnable !== false;

    button.hidden = installed;
    if (label) label.hidden = !installed || !runnable;

    // Set before any tab has been opened, so a service nobody has looked at
    // still shows the right colour.
    setNavHealth(state?.tab ?? key, !installed ? 'absent' : state.running ? 'ok' : 'bad');

    // A switch that is showing should say what is actually true, without
    // waiting for the next status poll to correct it.
    if (installed && runnable && input.dataset.busy !== '1') input.checked = Boolean(state.running);
}

/**
 * A service that is not installed has nothing to show, so it does not show it.
 *
 * The page underneath is real markup with empty numbers and dead switches, and
 * reading it as though it meant something is the obvious mistake. Blurred and
 * covered, it reads as what it is: a preview of what installing gets you.
 */
function renderInstallGate(key, state) {
    // Every page that belongs to the service says so with data-unit.
    for (const section of document.querySelectorAll(`.tab[data-unit="${key}"]`)) renderGateOn(section, key, state);
}

function renderGateOn(section, key, state) {
    const installed = Boolean(state?.installed);
    section.classList.toggle('not-installed', !installed);

    let gate = section.querySelector(':scope > .install-gate');
    if (installed) return gate?.remove();

    // Left alone while its install runs: the overlay in front of it has the
    // log, and rebuilding this would put a live Install button back underneath.
    if (pendingAction?.key === key && gate) return;

    if (!gate) {
        gate = document.createElement('div');
        gate.className = 'install-gate';
        section.appendChild(gate);
    }
    // Already built and still saying the same thing. The poll comes round every
    // ten seconds and there is nothing here that changes in between.
    if (gate.dataset.builtFor === key) return;
    gate.dataset.builtFor = key;

    const label = escapeHtml(state?.label ?? key);
    gate.innerHTML = `
      <div class="install-gate-card">
        <h3>${label} is not installed</h3>
        <p class="muted">${
            state?.runnable === false
                ? 'Installing sets it up. There is nothing to keep running afterwards, so it gets no switch. Everything behind this is what it will look like.'
                : 'Installing downloads its image and creates its container. It stays switched off afterwards -- the switch in the sidebar is what starts it. Everything behind this is what it will look like.'
        }</p>
        <button class="primary big" data-install="${escapeHtml(key)}">Install ${label}</button>
      </div>`;
}

/**
 * Rebuilt only when something actually changed. These cards carry a checkbox
 * somebody may have just ticked, and the services poll comes round every ten
 * seconds; rewriting the markup underneath them would untick it.
 */
let uninstallSignature = null;

function renderUninstallCards() {
    const signature = Object.entries(serviceState)
        .map(([key, state]) => `${key}:${state?.installed ? 1 : 0}`)
        .join(',');
    if (signature === uninstallSignature) return;
    uninstallSignature = signature;

    for (const card of document.querySelectorAll('.uninstall-card')) {
        const key = card.dataset.uninstall;
        const state = serviceState[key];
        const installed = Boolean(state?.installed);

        card.innerHTML = `
      <h3>Uninstall ${escapeHtml(state?.label ?? key)}</h3>
      <p class="muted">
        Removes the container, and by default its data.
        Everything else in the panel leaves all of that alone: stopping a service
        keeps it, and this is the only place that does not.
      </p>
      <div class="notice">
        <p><strong>What goes:</strong> ${escapeHtml(uninstallCopy(key))}.</p>
        <p class="muted">Installing it again afterwards starts from nothing.</p>
      </div>
      <label class="check">
        <input type="checkbox" data-keepdata="${escapeHtml(key)}"> Keep the data, remove only the container
      </label>
      <div class="row">
        <button class="ghost danger" data-douninstall="${escapeHtml(key)}" ${installed ? '' : 'disabled'}>
          ${installed ? 'Uninstall' : 'Not installed'}
        </button>
        <span class="muted">${installed ? '' : 'There is nothing here to remove.'}</span>
      </div>`;
    }
}

document.addEventListener('click', async (event) => {
    const key = event.target?.dataset?.install;
    if (!key) return;

    const label = serviceState[key]?.label ?? key;
    await runAction({
        key,
        title: `Installing ${label}`,
        note:
            serviceState[key]?.runnable === false
                ? 'Setting it up. Leave this open until it says it is done.'
                : 'The first install downloads the server image, which can take a while. It does not start the server -- that is the switch. Leave this open.',
        request: () => api(`/api/services/${key}/install`, { method: 'POST' }),
    });
});

document.addEventListener('click', async (event) => {
    const key = event.target?.dataset?.douninstall;
    if (!key) return;

    const state = serviceState[key];
    const keepData = document.querySelector(`[data-keepdata="${key}"]`)?.checked === true;
    const what = keepData ? 'its containers and images' : `its containers, images and ${uninstallCopy(key)}`;

    // Typed rather than clicked. This is the one action in the panel that
    // deletes something a person cannot get back.
    const sure = await askConfirm({
        title: `Uninstall ${state?.label ?? key}?`,
        body: `This removes ${what}.\n\nThis cannot be undone.`,
        confirmLabel: 'Uninstall',
        danger: true,
        requireText: key,
    });
    if (!sure) return toast('Nothing was removed.');

    await runAction({
        key,
        title: `Uninstalling ${state?.label ?? key}`,
        note: `Removing ${what}. Stopping partway through would leave half of it behind, so this runs to the end.`,
        // The note says it runs to the end, and the overlay used to offer
        // Cancel anyway -- which the server then refused, or worse, honoured
        // half way through deleting the volumes. No button, and the no-cancel
        // header so the queue page's own Cancel is off for it too.
        cancellable: false,
        request: () =>
            api(`/api/services/${key}/uninstall`, {
                method: 'POST',
                body: { confirm: key, keepData },
                headers: { 'X-QSH-No-Cancel': '1' },
            }),
    });
});

// ------------------------------------------------------------------- logs ---

// Log text size, kept per view. Each log is read for its own reasons -- one
// gets skimmed for a single line, another gets stared at -- so a size that
// suits one is rarely the size that suits the next.
const LOG_ZOOM_KEY = 'minecraft-panel-log-size';
const LOG_SIZE_MIN = 9;
const LOG_SIZE_MAX = 22;
const LOG_SIZE_DEFAULT = 11.5;
const LOG_SIZE_STEP = 1.5;

const logSizeKey = (view) => `${LOG_ZOOM_KEY}:${view}`;

function logSize(view) {
    const stored = Number(localStorage.getItem(logSizeKey(view)));
    return Number.isFinite(stored) && stored >= LOG_SIZE_MIN && stored <= LOG_SIZE_MAX ? stored : LOG_SIZE_DEFAULT;
}

/**
 * Sets the size on the view's own element, so the variable resolves for that
 * subtree only. The buttons that drive it disable at the ends of the range.
 */
function applyLogSize(view, size) {
    const clamped = Math.min(LOG_SIZE_MAX, Math.max(LOG_SIZE_MIN, size));
    const nodes = document.querySelectorAll(`[data-logview="${view}"]`);
    // One id, one view. Styling every match keeps this correct even if a view
    // id is ever reused, instead of silently resizing whichever came first.
    for (const node of nodes) node.style.setProperty('--log-size', `${clamped}px`);
    try {
        localStorage.setItem(logSizeKey(view), String(clamped));
    } catch {
        /* private browsing: the size just will not persist */
    }
    for (const button of document.querySelectorAll(`[data-zoom][data-zoom-view="${view}"]`)) {
        const step = Number(button.dataset.zoom);
        button.disabled = step < 0 ? clamped <= LOG_SIZE_MIN : clamped >= LOG_SIZE_MAX;
    }
    return clamped;
}

/** Re-applies a stored size to a view, for tiles that are created later. */
function restoreLogSize(view) {
    applyLogSize(view, logSize(view));
}

document.addEventListener('click', (event) => {
    const button = event.target.closest?.('[data-zoom][data-zoom-view]');
    if (!button) return;
    const view = button.dataset.zoomView;
    const node = document.querySelector(`[data-logview="${view}"]`);
    // Keep a view that is pinned to the bottom pinned after the text resizes.
    const atBottom = node ? node.scrollHeight - node.scrollTop - node.clientHeight < 4 : false;
    applyLogSize(view, logSize(view) + Number(button.dataset.zoom) * LOG_SIZE_STEP);
    if (node && atBottom) node.scrollTop = node.scrollHeight;
});

// Log tiles are built as containers appear and each restores its own text size
// then (see connectLogs), so there is nothing static to restore here.

// One tile per container, all fed by a single multiplexed EventSource. Per-tile
// streams would need one connection each, and browsers cap concurrent
// HTTP/1.1 connections per origin at about six -- which the status poll and the
// job console also need.
let logStream = null;
const logBuffers = new Map();
const LOG_TILE_LINES = 400;

function logTile(rawKey, label) {
    // The keys come from the server's container list; escaped once here for
    // the half-dozen attributes they go into.
    const key = escapeHtml(rawKey);
    return `<article class="log-tile" data-tile="${key}">
      <div class="log-tile-head">
        <span class="dot" data-tiledot="${key}"></span>
        <span class="name">${escapeHtml(label)}</span>
        <span class="count" data-tilecount="${key}">0</span>
        <span class="zoom" role="group" aria-label="Text size"><button type="button" class="zoom-btn" data-zoom="-1" data-zoom-view="tile:${key}" title="Smaller text">−</button><button type="button" class="zoom-btn" data-zoom="1" data-zoom-view="tile:${key}" title="Larger text">+</button></span>
        <button type="button" data-expand="${key}" title="Expand this one to full width">⤢</button>
        <button type="button" data-clear="${key}" title="Clear">✕</button>
      </div>
      <pre data-tilelog="${key}" data-logview="tile:${key}"></pre>
    </article>`;
}

function renderLogTile(key) {
    const pre = document.querySelector(`[data-tilelog="${key}"]`);
    if (!pre) return;
    const buf = logBuffers.get(key) ?? [];
    const filter = $('log-filter').value.trim().toLowerCase();
    const shown = filter ? buf.filter((l) => l.toLowerCase().includes(filter)) : buf;

    // While filtering, a container with no match is dropped rather than left as
    // an empty box: the point of a filter is to be shown only what matched.
    const tile = document.querySelector(`[data-tile="${key}"]`);
    if (tile) tile.hidden = Boolean(filter) && shown.length === 0;

    pre.textContent = shown.join('\n');
    const count = document.querySelector(`[data-tilecount="${key}"]`);
    if (count) count.textContent = filter ? `${shown.length}/${buf.length}` : String(buf.length);
    if ($('log-follow').checked) pre.scrollTop = pre.scrollHeight;
}

/** Keeps the toolbar honest about what the filter is hiding. */
function updateLogSummary() {
    const tiles = [...document.querySelectorAll('.log-tile')];
    if (!tiles.length) return;
    const visible = tiles.filter((t) => !t.hidden);
    const filter = $('log-filter').value.trim();
    const note = $('logs-note');

    if (!filter) {
        note.textContent = `${tiles.length} container${tiles.length === 1 ? '' : 's'} running`;
    } else if (visible.length) {
        note.textContent = `${visible.length} of ${tiles.length} container${tiles.length === 1 ? '' : 's'} match “${filter}”`;
    } else {
        note.textContent = `Nothing matches “${filter}”`;
    }

    let empty = document.getElementById('log-no-match');
    if (!visible.length && filter) {
        if (!empty) {
            empty = document.createElement('p');
            empty.id = 'log-no-match';
            empty.className = 'empty-tile';
            $('log-grid').appendChild(empty);
        }
        empty.textContent = `No lines in any container match “${filter}”.`;
        empty.hidden = false;
    } else if (empty) {
        empty.hidden = true;
    }
}

/**
 * Keeps a server stream connected.
 *
 * EventSource retries by itself only after some failures. A 502 while the
 * panel restarts after an Update, a session that expired, or a phone putting
 * the page to sleep each leave it closed or silently dead, and the page then
 * shows the last lines it got, forever, looking like nothing is happening.
 *
 * The server sends a ping every 20 seconds, so a stream with nothing for 50
 * is dead whatever its readyState says. A closed or dead one is opened again,
 * waiting a little longer each time it fails, and checked the moment the
 * page is looked at again.
 */
function guardStream(connect) {
    let stream = null;
    let lastSeen = 0;
    let delay = 2000;
    let retry = null;

    const signedIn = () => !$('app').classList.contains('hidden');
    const again = () => {
        clearTimeout(retry);
        retry = setTimeout(() => signedIn() && open(), delay);
        delay = Math.min(delay * 2, 30_000);
    };
    const open = () => {
        stream?.close();
        lastSeen = Date.now();
        stream = connect();
        const seen = () => {
            lastSeen = Date.now();
            delay = 2000;
        };
        stream.addEventListener('open', seen);
        stream.addEventListener('ping', seen);
        stream.addEventListener('error', () => stream.readyState === EventSource.CLOSED && again());
        return stream;
    };
    const check = () => {
        if (!stream || !signedIn() || document.hidden) return;
        if (stream.readyState === EventSource.CLOSED || Date.now() - lastSeen > 50_000) open();
    };
    setInterval(check, 15_000);
    document.addEventListener('visibilitychange', check);
    window.addEventListener('online', check);
    return { open, touch: () => (lastSeen = Date.now()) };
}

const logGuard = guardStream(() => openLogStream());
const jobGuard = guardStream(() => openJobStream());

function connectLogs() {
    logGuard.open();
}

function connectJobs() {
    jobGuard.open();
}

function openLogStream() {
    logStream?.close();
    logBuffers.clear();
    const grid = $('log-grid');
    grid.innerHTML = '<p class="empty-tile">Connecting…</p>';

    logStream = new EventSource('/api/logs/stream-all');
    // Lines count as signs of life as much as pings do.
    logStream.addEventListener('line', () => logGuard.touch());

    logStream.addEventListener('containers', (event) => {
        const { containers } = JSON.parse(event.data);
        const up = containers.filter((c) => c.running !== false).length;
        // A stopped container still has a log worth reading -- usually the one
        // that says why it stopped -- so it keeps its tile and the count says
        // how many of them are actually running.
        $('logs-note').textContent = containers.length
            ? `${containers.length} container${containers.length === 1 ? '' : 's'}, ${up} running`
            : '';
        // The tiles are about to be replaced, so anything lifted over them is
        // gone too; leaving the scrim would dim the page with nothing on top.
        closeLogOverlay();
        // The panel's own jobs first: installs, certificates, restarts. It is
        // the log somebody is looking for after something went wrong, and it
        // exists whether or not any container does.
        grid.innerHTML =
            logTile(JOB_LOG_KEY, 'Panel jobs') +
            (containers.length
                ? containers.map((c) => logTile(c.key, c.label)).join('')
                : '<p class="empty-tile">Nothing is installed yet, so there are no container logs. The panel\'s own log is above.</p>');
        logBuffers.set(JOB_LOG_KEY, [...jobLog]);
        renderLogTile(JOB_LOG_KEY);
        for (const c of containers) {
            logBuffers.set(c.key, []);
            // The tile was just recreated, so its stored size needs reapplying.
            restoreLogSize(`tile:${c.key}`);
            const dot = document.querySelector(`[data-tiledot="${c.key}"]`);
            if (dot) dot.className = `dot ${c.running === false ? 'off' : 'ok'}`;
        }
        updateLogSummary();
    });

    logStream.addEventListener('line', (event) => {
        const { key, line } = JSON.parse(event.data);
        const buf = logBuffers.get(key);
        if (!buf) return;
        buf.push(line);
        if (buf.length > LOG_TILE_LINES) buf.splice(0, buf.length - LOG_TILE_LINES);
        const wasHidden = document.querySelector(`[data-tile="${key}"]`)?.hidden;
        renderLogTile(key);
        // A newly arrived line can pull a hidden container back into the match.
        if (wasHidden !== document.querySelector(`[data-tile="${key}"]`)?.hidden) updateLogSummary();
    });

    logStream.addEventListener('error', () => {
        for (const dot of document.querySelectorAll('[data-tiledot]')) dot.className = 'dot bad';
    });
    return logStream;
}

/**
 * Lifts one log out of the grid and centres it over the rest.
 *
 * The tile is not moved in the DOM, only positioned over everything else, so it
 * keeps receiving the same stream it was already getting. Re-parenting it would
 * have meant rebuilding the element and losing whatever had scrolled past.
 */
let logOverlay = null;

function toggleLogOverlay(key) {
    const tile = document.querySelector(`[data-tile="${key}"]`);
    if (!tile) return;
    if (logOverlay === key) return closeLogOverlay();

    closeLogOverlay();
    tile.classList.add('expanded');
    logOverlay = key;

    const scrim = document.createElement('div');
    scrim.className = 'log-scrim';
    scrim.addEventListener('click', closeLogOverlay);
    document.body.appendChild(scrim);

    // A log pinned to the bottom should still be pinned after it changes size.
    const pre = tile.querySelector('pre');
    if (pre) pre.scrollTop = pre.scrollHeight;
}

function closeLogOverlay() {
    if (!logOverlay) return;
    document.querySelector(`[data-tile="${logOverlay}"]`)?.classList.remove('expanded');
    document.querySelector('.log-scrim')?.remove();
    logOverlay = null;
}

// Escape closes it, which is what every other overlay on the web does.
document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closeLogOverlay();
});

$('log-filter').addEventListener('input', () => {
    for (const key of logBuffers.keys()) renderLogTile(key);
    updateLogSummary();
});

$('log-grid').addEventListener('click', (event) => {
    const expand = event.target.dataset?.expand;
    const clear = event.target.dataset?.clear;
    if (expand) {
        toggleLogOverlay(expand);
    } else if (clear) {
        logBuffers.set(clear, []);
        renderLogTile(clear);
    }
});

// ---------------------------------------------------------------- console ---

let jobStream = null;

/**
 * What is waiting behind the job on screen. The console shows one job at a
 * time, so without this a queue of three looks like one.
 */
/*
 * How much work is outstanding, as a count on the Update Queue button.
 *
 * This used to raise a toast listing what was waiting, on every job event. The
 * queued event already says a job was accepted, so that was the same news
 * twice -- and a toast is gone a moment later, which is the wrong shape for a
 * number that stays true until the work is done.
 */
let queueBusy = false;
function renderQueue(pending) {
    setQueueBadge((pending ?? []).length + (queueBusy ? 1 : 0));
}

const refreshQueueSoon = debounce(async () => {
    try {
        const { job, busy } = await api('/api/jobs/current');
        // Taken from the server rather than kept only from start/end events,
        // so a missed `end` does not leave the badge counting a job for ever.
        queueBusy = Boolean(busy);
        renderQueue(job?.pending);
    } catch {
        /* the console is cosmetic */
    }
}, 250);

// ------------------------------------------------------- the update queue --

/*
 * Work that does not take the screen away.
 *
 * Updating and rebuilding used to open the blocking overlay, which refused a
 * second request outright -- so lining up "update the panel" and "update
 * the server" meant sitting through the first with nothing else usable. These
 * now go to the queue instead: the server runs them one at a time as it always
 * did, the panel stays usable, and the Update Queue page shows what is running
 * and what is behind it.
 */

/**
 * id -> the callers waiting on that job, each with its own settle and check.
 *
 * A set per id rather than one waiter: the server folds a second identical
 * request into the job that is already waiting last in line and hands back the
 * same id, and a map of one waiter per id let the second caller overwrite the
 * first, which then waited for ever.
 */
const queueEnds = new Map();
/*
 * Jobs that ended before anyone was waiting on them.
 *
 * A short job can finish -- and its `end` arrive on the stream -- before its
 * own HTTP response gets back to the caller that would have registered a
 * waiter. Without somewhere to put that ending, the caller waits for an event
 * that has already been and gone. Capped, because this is a safety net and not
 * a record of anything.
 */
const queueEnded = new Map();

/** Ids the stream has said started, for the peek; see queueAction. Capped. */
const startedJobs = new Set();

function settleQueueJob(job) {
    const waiters = queueEnds.get(job.id);
    if (waiters?.size) {
        for (const waiter of [...waiters]) waiter.settle(job);
        return;
    }
    queueEnded.set(job.id, job);
    if (queueEnded.size > 50) queueEnded.delete(queueEnded.keys().next().value);
}

/*
 * Asks again about every job somebody is waiting on, now rather than at the
 * next tick. Called when the job stream comes back after a drop: whatever ended
 * while it was away sent its `end` into nothing, and the snapshot a reconnect
 * brings only describes a job that is still running.
 */
function recheckJobWaiters({ except = new Set() } = {}) {
    for (const [id, waiters] of queueEnds) {
        if (except.has(id)) continue;
        for (const waiter of waiters) waiter.check();
    }
}

/**
 * Resolves with a job once it has finished, however that news arrives.
 *
 * The stream's `end` event is the fast way and nearly always the one that
 * lands. It is also delivered exactly once, so a connection that drops across
 * the moment a job ends -- a laptop lid, a phone locking, the panel restarting
 * -- used to leave the caller waiting for ever, with its button greyed out
 * until the page was reloaded. So it asks as well: every five seconds while it
 * waits, and straight away when the stream reconnects.
 *
 * A job nobody has any record of resolves as `unknown`, not as a success. Its
 * record lived in the panel's memory and the panel has lost it; the honest
 * answer is that it is over and nobody can say how it went.
 */
function waitForJob(id) {
    return new Promise((resolve) => {
        const early = queueEnded.get(id);
        if (early) {
            queueEnded.delete(id);
            resolve(early);
            return;
        }

        let timer = null;
        let asking = false;
        const waiters = queueEnds.get(id) ?? new Set();
        queueEnds.set(id, waiters);

        const waiter = {
            settle(job) {
                if (!waiters.has(waiter)) return;
                waiters.delete(waiter);
                if (!waiters.size) queueEnds.delete(id);
                clearInterval(timer);
                resolve(job);
            },
            async check() {
                if (asking || !waiters.has(waiter)) return;
                asking = true;
                try {
                    const job = await askJob(id);
                    if (FINAL_JOB_STATES.has(job.status)) waiter.settle(job);
                    else if (job.status === 'gone') waiter.settle({ id, status: 'unknown', error: LOST_JOB });
                } catch {
                    /* the panel is unreachable this instant; the next tick asks again */
                } finally {
                    asking = false;
                }
            },
        };
        waiters.add(waiter);
        timer = setInterval(() => waiter.check(), 5000);
    });
}

/**
 * Sends one piece of work to the queue and resolves once it has finished.
 *
 * Resolving with the finished job rather than on acceptance is what lets a
 * caller hold a button disabled until it is really done, and put it back on
 * failure. `noCancel` marks the few that must run to the end once started.
 */
async function queueAction({ title, request, onEnd, noCancel = false }) {
    const headers = { 'X-QSH-Queue': '1', 'X-QSH-Queue-Title': encodeURIComponent(title) };
    if (noCancel) headers['X-QSH-No-Cancel'] = '1';

    let response;
    try {
        response = await request(headers);
    } catch (e) {
        toast(`${title}: ${e.message}`, 'bad');
        return { ok: false, status: 'failed', error: e.message };
    }

    // Finished inside the request, with no job to watch. "Already on the newest
    // version" is a real answer, and treating it as a failure would be wrong.
    if (!response?.jobId) {
        toast(response?.message ?? `${title}: nothing to do.`);
        return { ok: true, status: 'succeeded' };
    }

    // With nothing ahead of it the job has usually started -- and its `start`
    // event been and gone -- before this response arrives, so "Queued" here
    // would sit over a job that is running for as long as it runs.
    showPeek({ id: response.jobId, name: title, state: startedJobs.has(response.jobId) ? 'Running' : 'Queued' });
    refreshQueueSoon();

    const job = await waitForJob(response.jobId);
    // Learnt by asking rather than from the stream, the peek and the badge
    // never heard either; this is the one place that knows to tell them.
    // Repeating it after an `end` that did arrive changes nothing.
    peekEnded(job);
    refreshQueueSoon();

    const result = { ...job, ok: job.status === 'succeeded' };
    Promise.resolve()
        .then(() => onEnd?.(result))
        .catch(() => {});
    return result;
}

// --- the peek: a glance at queued work, not a modal ---

let peekJobId = null;
let peekHideTimer = null;

function showPeek({ id, name, state }) {
    peekJobId = id;
    clearTimeout(peekHideTimer);
    $('queue-peek-title').textContent = name;
    $('queue-peek-state').textContent = state;
    $('queue-peek-log').textContent = '';
    $('queue-peek').hidden = false;
    // Toasts stack above the peek rather than under it: on a phone the two
    // share the bottom of the screen, and a toast was landing on the peek's
    // log, unreadable and in front of the thing it was about. The stylesheet
    // lifts .toast by this much.
    document.documentElement.style.setProperty('--peek-h', `${$('queue-peek').offsetHeight + 12}px`);
}

function peekLine(jobId, line) {
    if (!peekJobId || jobId !== peekJobId) return;
    const log = $('queue-peek-log');
    log.textContent += `${line}\n`;
    // Only the tail is worth keeping here; the whole log is on the queue page.
    const lines = log.textContent.split('\n');
    if (lines.length > 60) log.textContent = lines.slice(-60).join('\n');
    log.scrollTop = log.scrollHeight;
}

function peekEnded(job) {
    if (!peekJobId || job.id !== peekJobId) return;
    $('queue-peek-state').textContent =
        { succeeded: 'Done', cancelled: 'Cancelled', unknown: 'Lost track of it — check the result' }[job.status] ??
        `Failed: ${job.error ?? 'unknown'}`;
    // A failure is worth leaving on screen longer than a success.
    clearTimeout(peekHideTimer);
    peekHideTimer = setTimeout(hidePeek, job.status === 'succeeded' ? 4000 : 12000);
}

function hidePeek() {
    clearTimeout(peekHideTimer);
    peekJobId = null;
    $('queue-peek').hidden = true;
    document.documentElement.style.setProperty('--peek-h', '0px');
}

$('queue-peek').addEventListener('click', () => {
    hidePeek();
    selectTab('queue');
});

// --- the badge ---

function setQueueBadge(count) {
    const badge = $('queue-count');
    if (!badge) return;
    badge.textContent = String(count);
    badge.hidden = count <= 0;
}

// --- the page ---

let queueElapsedTimer = null;

const fmtClock = (ms) => {
    const secs = Math.max(0, Math.round(ms / 1000));
    const m = Math.floor(secs / 60);
    return m ? `${m}m ${String(secs % 60).padStart(2, '0')}s` : `${secs}s`;
};

function queueRow(job, { clickable = false } = {}) {
    const li = document.createElement('li');
    li.className = `queue-item${clickable ? ' is-clickable' : ''}`;

    const name = document.createElement('span');
    name.className = 'queue-name';
    name.textContent = job.name;
    li.append(name);

    if (job.status && job.status !== 'queued') {
        const status = document.createElement('span');
        status.className = `queue-status ${job.status}`;
        status.textContent = job.status;
        li.append(status);
    }

    const when = document.createElement('span');
    when.className = 'queue-when';
    const stamp = job.finishedAt ?? job.startedAt ?? job.queuedAt;
    when.textContent = stamp ? new Date(stamp).toLocaleTimeString() : '';
    li.append(when);

    if (clickable && job.lines?.length) {
        li.addEventListener('click', () => {
            const open = li.querySelector('.queue-item-log');
            if (open) return open.remove();
            const log = document.createElement('pre');
            log.className = 'logview queue-item-log';
            log.textContent = job.lines.join('\n');
            li.append(log);
        });
    }
    return li;
}

function renderQueuePage(view) {
    const current = view.current;
    $('queue-current').hidden = !current;
    $('queue-current-empty').hidden = Boolean(current);

    if (current) {
        $('queue-current-name').textContent = current.name;
        $('queue-current-log').textContent = (current.lines ?? []).join('\n');
        $('queue-current-log').scrollTop = $('queue-current-log').scrollHeight;
        const cancel = $('queue-current-cancel');
        // The few that cannot be stopped say so rather than offering a button
        // that answers no.
        cancel.disabled = Boolean(current.noCancel);
        cancel.title = current.noCancel
            ? 'This one cannot be stopped partway: it would leave half of it behind.'
            : '';
        cancel.dataset.jobId = current.id;
    }

    const pending = view.pending ?? [];
    $('queue-pending-empty').hidden = pending.length > 0;
    const pendingList = $('queue-pending');
    pendingList.innerHTML = '';
    for (const job of pending) pendingList.append(queueRow(job));

    const history = view.history ?? [];
    $('queue-history-empty').hidden = history.length > 0;
    const historyList = $('queue-history');
    historyList.innerHTML = '';
    for (const job of history) historyList.append(queueRow(job, { clickable: true }));

    setQueueBadge(pending.length + (current ? 1 : 0));
    tickQueueElapsed(current);
}

function tickQueueElapsed(current) {
    clearInterval(queueElapsedTimer);
    if (!current?.startedAt) return;
    const started = new Date(current.startedAt).getTime();
    const paint = () => {
        $('queue-current-elapsed').textContent = fmtClock(Date.now() - started);
    };
    paint();
    queueElapsedTimer = setInterval(paint, 1000);
}

async function loadQueue() {
    try {
        renderQueuePage(await api('/api/jobs/queue'));
    } catch {
        /* the page is a view of something the server owns; a failed read is
           not worth an error on screen */
    }
}

/** Re-read, but only when somebody is looking at it. */
const refreshQueueIfOpen = debounce(() => {
    if ($('tab-queue')?.classList.contains('active')) loadQueue();
}, 200);

/*
 * The running job's log, line by line, while the page is open.
 *
 * Appended rather than re-fetched: the lines arrive on the stream anyway, and
 * asking the server again for a log that just grew by one line is a round trip
 * to learn what was already in hand.
 */
function appendQueuePageLine(jobId, line) {
    const pane = $('queue-current-log');
    if (!pane || $('queue-current').hidden) return;
    if ($('queue-current-cancel').dataset.jobId !== jobId) return;
    const atBottom = pane.scrollHeight - pane.scrollTop - pane.clientHeight < 40;
    pane.textContent += `${line}\n`;
    // Only follow along if they had not scrolled up to read something.
    if (atBottom) pane.scrollTop = pane.scrollHeight;
}

$('queue-current-cancel').addEventListener('click', async () => {
    const id = $('queue-current-cancel').dataset.jobId;
    if (!id) return;
    try {
        const r = await api(`/api/jobs/${id}/cancel`, { method: 'POST' });
        if (r?.reason) toast(r.reason, 'bad');
    } catch (e) {
        toast(e.message, 'bad');
    }
    loadQueue();
});

/**
 * Everything the panel's own jobs have printed this session.
 *
 * Kept whether or not the logs tab is open, because the interesting moment for
 * a job log is usually after it has finished: something did not work and the
 * question is what it said. This is the panel's own log, sitting beside the
 * containers' logs, which is where somebody looks for it.
 */
const JOB_LOG_KEY = 'panel-jobs';
const jobLog = [];

function pushJobLine(line) {
    jobLog.push(line);
    if (jobLog.length > LOG_TILE_LINES) jobLog.splice(0, jobLog.length - LOG_TILE_LINES);

    const buf = logBuffers.get(JOB_LOG_KEY);
    if (!buf) return;
    buf.push(line);
    if (buf.length > LOG_TILE_LINES) buf.splice(0, buf.length - LOG_TILE_LINES);
    renderLogTile(JOB_LOG_KEY);
}

/**
 * A job that this page is not already watching -- because it was started before
 * the page loaded, or queued behind the one that just finished.
 *
 * Refreshing the browser during a half-hour rebuild used to lose it entirely:
 * the job carried on in the manager, the page came back with no overlay and an
 * Update button that looked ready, and pressing it queued a second rebuild
 * behind the first. The work is on the server and always was; only the window
 * onto it was tied to the page.
 */
function adoptRunningJob(job, note) {
    // Watching something of our own that has not finished. That one wins.
    if (pendingAction && !pendingAction.finished) return;
    // Closed by hand once already. The job stream re-sends its snapshot every
    // time it reconnects, and a dropped connection is not a reason to put an
    // overlay back over somebody who has read it and moved on.
    if (dismissedJobs.has(job.id)) return;
    if (pendingAction) closeAction();

    const action = openAction({ key: null, title: job.name, note });
    // Elapsed from when the job really started, not from when this page noticed.
    const began = Date.parse(job.startedAt ?? '');
    if (!Number.isNaN(began)) action.startedAt = began;

    // Replaying what it has printed also puts the progress bar where it belongs.
    for (const line of job.lines ?? []) actionAppend(line);
    adoptActionJob(job.id);
    tickElapsed();
}

function openJobStream() {
    jobStream?.close();
    jobStream = new EventSource('/api/jobs/stream');
    /*
     * Connected, or connected again. Anything that ended while the stream was
     * away has had its one `end` event already, into nothing, so everybody
     * waiting on a job asks about it now rather than at their next tick -- the
     * overlay's watchdog included. On the first connection there is nothing
     * waiting and this does nothing.
     */
    jobStream.addEventListener('open', () => {
        recheckJobWaiters();
        if (pendingAction?.jobId && !pendingAction.finished) checkActionJob();
    });
    // A job already running when this page loaded: what it has printed so far
    // goes into the panel's log, so opening All logs shows it rather than
    // starting from the next line.
    jobStream.addEventListener('snapshot', (event) => {
        const job = JSON.parse(event.data);
        // The server's picture of what is still to do. A job somebody is
        // waiting on that is in neither half of it has ended, so it is asked
        // about -- which settles it with its real outcome, or as unknown.
        const live = new Set([...(job.status === 'running' ? [job.id] : []), ...(job.pending ?? []).map((p) => p.id)]);
        recheckJobWaiters({ except: live });
        if (job.status !== 'running') return;
        queueBusy = true;
        for (const line of job.lines ?? []) pushJobLine(line);
        renderQueue(job.pending);
        // Queued work was never the overlay's to adopt: it is watched on its
        // own page, which the badge points at.
        if (job.queued) {
            refreshQueueIfOpen();
            return;
        }
        adoptRunningJob(
            job,
            'This was already running when the page loaded. It runs in the manager, not in the browser, so refreshing or closing the tab never interrupted it.',
        );
    });
    jobStream.addEventListener('start', (event) => {
        const job = JSON.parse(event.data);
        startedJobs.add(job.id);
        if (startedJobs.size > 50) startedJobs.delete(startedJobs.values().next().value);
        queueBusy = true;
        renderQueue(job.pending);
        pushJobLine(`\n> ${job.name}`);

        // Queued work belongs to the peek and the queue page, never the overlay.
        if (job.queued) {
            showPeek({ id: job.id, name: job.name, state: 'Running' });
            refreshQueueIfOpen();
            return;
        }

        // The overlay is open on a job that has finished, and another was
        // waiting behind it. Follow that one rather than leaving it to run with
        // nothing on screen -- which is the same hole a refresh used to open.
        if (pendingAction?.finished) {
            return adoptRunningJob({ ...job, lines: [], startedAt: null }, 'This was queued behind the one that just finished.');
        }
        // Nothing pops up any more, so a job with no log of its own on screen
        // says once that it has started.
        if (!pendingAction) toast(`${job.name}…`);
    });
    // Something was accepted but has not started. Saying so is the difference
    // between a queue and a click that appeared to do nothing.
    jobStream.addEventListener('queued', (event) => {
        const job = JSON.parse(event.data);
        refreshQueueIfOpen();
        if (job.queued) {
            // Its own page says where it is in the line; a toast behind the
            // peek would be the same thing said twice.
            if (job.id === peekJobId) {
                $('queue-peek-state').textContent = job.running ? `Waiting for ${job.running}` : 'Queued';
            }
            return;
        }
        if (job.ahead === 0 && !job.running) return;
        const waiting = `Waiting for ${job.running ?? 'the job running now'} to finish first.`;
        // If this is the overlay's own job, it belongs in its log rather than
        // in a toast behind it. It has no id yet, so it goes in the same place
        // as any other line that arrived early.
        if (pendingAction) actionLine(job.id, waiting);
        else toast(`${job.name}: queued behind ${job.running ?? 'the job running now'}`);
        refreshQueueSoon();
    });
    jobStream.addEventListener('line', (event) => {
        const { line, jobId } = JSON.parse(event.data);
        pushJobLine(line);
        peekLine(jobId, line);
        appendQueuePageLine(jobId, line);
        // The overlay shows the action it started, the peek and the queue page
        // the queued one. Everything is in All logs either way.
        actionLine(jobId, line);
    });
    jobStream.addEventListener('end', (event) => {
        const job = JSON.parse(event.data);
        queueBusy = false;
        renderQueue(job.pending);
        refreshQueueIfOpen();

        // Anyone holding a button until this finished hears about it first --
        // before the early returns below, which are about the overlay.
        settleQueueJob(job);
        if (job.queued) {
            peekEnded(job);
            loadServices().catch(() => {});
            refreshStatus();
            loadApps();
            return;
        }

        const wasOurs = pendingAction?.jobId === job.id;
        actionJobEnded(job);
        // Whether a service exists changes when a job finishes, and nothing
        // else tells the page that. Without this the Install overlay sat there
        // for up to ten seconds after the log had already said Done.
        loadServices().catch(() => {});

        // The overlay has already said how it went, in front of everything.
        if (wasOurs) {
            refreshStatus();
            return;
        }

        toast(
            { succeeded: `${job.name}: done`, cancelled: `${job.name}: cancelled` }[job.status] ?? `${job.name}: failed`,
            { succeeded: 'good', cancelled: '' }[job.status] ?? 'bad',
        );
        refreshStatus();
        loadApps();
    });
    return jobStream;
}

// -------------------------------------------------------- admin password ---

/**
 * Setting a password is the one change that replaces the container serving this
 * page, so it cannot report success the way everything else does: the answer
 * arrives as the panel coming back with a sign-in screen.
 */
function renderPasswordCard(isSet) {
    $('password-state').textContent = isSet
        ? 'A password is required to open this panel. Change it below, or remove it if you first bind the panel back to this machine only.'
        : 'No password is set, and this panel listens on your whole network. Anyone who can reach the port has full control of Docker, which is root on this machine. Set one now.';
    $('password-current-row').hidden = !isSet;
    $('password-clear').hidden = !isSet;
    $('password-save').textContent = isSet ? 'Change it' : 'Set a password';
}

/**
 * Waits for the panel to go away and come back, then reloads. The restart is
 * done by a detached container a second or two after the request returns, so
 * "still answering" does not yet mean "finished".
 */
async function waitForPanelRestart(note) {
    const deadline = Date.now() + 120_000;
    let wentDown = false;
    kResult('password-result', note, false);

    while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 1500));
        try {
            const res = await fetch('/healthz', { cache: 'no-store' });
            if (res.ok && wentDown) return location.reload();
        } catch {
            wentDown = true;
        }
    }
    kResult('password-result', 'The panel has not come back. Check `docker logs minecraft-panel-manager`.', true);
}

$('password-save').addEventListener('click', async () => {
    const password = $('password-new').value;
    const repeat = $('password-repeat').value;

    if (password.length < 8) return toast('Use at least 8 characters.', 'bad');
    if (password !== repeat) return toast('The two passwords are not the same.', 'bad');

    $('password-save').disabled = true;
    try {
        await api('/api/auth/password', {
            method: 'POST',
            body: { password, current: $('password-current').value },
        });
        $('password-new').value = '';
        $('password-repeat').value = '';
        $('password-current').value = '';
        await waitForPanelRestart('Password saved. The panel is restarting, and will ask you to sign in.');
    } catch (e) {
        toast(e.message, 'bad');
    } finally {
        // Only reached with the page still here: a restart that worked has
        // reloaded it. One that never came back says so in the result line,
        // and the button has to be usable again for whatever comes next --
        // it used to stay greyed out until a reload.
        $('password-save').disabled = false;
    }
});

$('panel-port-save').addEventListener('click', async () => {
    const raw = $('panel-port').value.trim();
    const port = Number(raw);
    // Said before the question rather than after it: a confirmation dialog
    // offering to move the panel to port 0, or to where it already is, is a
    // question with no good answer.
    if (!raw) return toast('Type the port to move the panel to first.', 'bad');
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        return toast('A port is a whole number from 1 to 65535.', 'bad');
    }
    if (panelPort && port === panelPort) return toast(`The panel is already on port ${port}.`);
    const move = await askConfirm({
        title: `Move this panel to port ${port}?`,
        body: 'It restarts, and this page will follow it to the new address. Anything you have bookmarked stops working.',
        confirmLabel: 'Move it',
    });
    if (!move) return;

    $('panel-port-save').disabled = true;
    try {
        const r = await api('/api/panel/port', { method: 'POST', body: { port } });
        if (r.unchanged) return toast('It is already on that port.');
        // The address this page is on is about to stop answering, so it waits
        // for the new one rather than for this one to come back.
        kResult('panel-port-result', `Moving to port ${port}. This page will go there once it answers.`, false);
        const target = `${location.protocol}//${location.hostname}:${port}${location.pathname}`;
        const deadline = Date.now() + 120_000;
        while (Date.now() < deadline) {
            await new Promise((res) => setTimeout(res, 2000));
            try {
                await fetch(`${location.protocol}//${location.hostname}:${port}/healthz`, { mode: 'no-cors', cache: 'no-store' });
                return location.assign(target);
            } catch {
                /* not up yet */
            }
        }
        kResult('panel-port-result', `It has not answered on ${port} yet. Try ${target} directly.`, true);
    } catch (e) {
        toast(e.message, 'bad');
    } finally {
        $('panel-port-save').disabled = false;
    }
});

$('password-clear').addEventListener('click', async () => {
    const clear = await askConfirm({
        title: 'Remove the password?',
        body: 'Anyone who can reach this port will then have full control of your services and of Docker. Only sensible while the panel is on 127.0.0.1.',
        confirmLabel: 'Remove it',
        danger: true,
    });
    if (!clear) {
        return;
    }
    $('password-clear').disabled = true;
    try {
        await api('/api/auth/password', { method: 'POST', body: { clear: true, current: $('password-current').value } });
        await waitForPanelRestart('Password removed. The panel is restarting.');
    } catch (e) {
        toast(e.message, 'bad');
    } finally {
        // As for password-save: only reached if the page did not reload.
        $('password-clear').disabled = false;
    }
});

// -------------------------------------------------------- global settings ---

/**
 * Both actions here replace or delete the container serving this page, so
 * neither reports back the way every other job does. The panel does not get to
 * see the end of its own update: the request returns as soon as a detached
 * container has picked the work up, and the result is read out of a status file
 * once the panel is running again.
 */
/** The port the panel says it is on, from /api/system. Null until it has said. */
let panelPort = null;

async function loadGlobal() {
    const r = await api('/api/system');
    $('global-panel-version').textContent = r.panelVersion || '–';
    $('global-stack-dir').textContent = r.stackDir || '–';

    // The port box started empty and stayed that way, so "Move the panel"
    // pressed as found asked to move it to port 0. It starts on the port the
    // panel is actually on now -- unless somebody is typing a new one in.
    panelPort = Number(r.panelPort) || null;
    if (panelPort && document.activeElement !== $('panel-port')) $('panel-port').value = panelPort;
    $('panel-port-state').textContent = panelPort
        ? `This panel is on port ${panelPort}${r.panelBind ? `, listening on ${r.panelBind}` : ''}.`
        : 'The panel could not say which port it is on.';

    const last = r.lastUpdate;
    if (!last) return;
    kResult(
        'global-update-result',
        last.ok
            ? `${last.kind === 'install' ? 'Installed' : 'Updated'} from ${last.repo}@${last.ref} at ${new Date(last.at).toLocaleString()}.`
            : `Last update failed: ${last.error || 'no reason recorded'}`,
        !last.ok,
    );
}

/**
 * The result of the update check, as a state rather than a sentence.
 *
 * All four answers used to be the same muted grey line, so "there is a new
 * version waiting" looked exactly like "nothing to report" and got skimmed
 * past. The state drives the colour and the glow; see .status-line in the
 * stylesheet.
 *
 * Built out of nodes and textContent rather than a template string: `head` and
 * `detail` carry a commit subject straight from GitHub, and that is somebody
 * else's text going into our page.
 */
function setUpdateStatus(state, head, detail, id = 'global-check-status') {
    const el = $(id);
    if (!el) return;
    el.className = state ? `status-line is-${state}` : 'status-line';
    el.replaceChildren();

    const dot = document.createElement('span');
    dot.className = 'status-dot';

    const body = document.createElement('span');
    body.className = 'status-body';

    const h = document.createElement('span');
    h.className = 'status-head';
    h.textContent = head;
    body.append(h);

    if (detail) {
        const d = document.createElement('span');
        d.className = 'status-detail';
        d.textContent = detail;
        body.append(d);
    }
    el.append(dot, body);
}

$('global-check-btn').addEventListener('click', async () => {
    const button = $('global-check-btn');
    const repo = $('global-repo').value.trim();
    const ref = $('global-ref').value.trim();
    button.disabled = true;
    setUpdateStatus('checking', 'Checking…');
    try {
        const q = new URLSearchParams({ repo, ref });
        const r = await api(`/api/system/panel-latest?${q}`);
        const when = r.latest.date ? new Date(r.latest.date).toLocaleString() : 'unknown date';
        if (r.upToDate === true) {
            setUpdateStatus('current', 'Up to date', `${ref} · ${r.latest.shortSha} · ${when}`);
        } else if (r.upToDate === false) {
            const n = r.compare?.behind;
            const ahead = n ? ` · ${n} commit${n === 1 ? '' : 's'} ahead of yours` : '';
            // The headline is the same three words every time, so it is
            // recognisable at a glance; the sha and subject go underneath.
            setUpdateStatus('update', 'Update available',
                r.unfinished || `${r.latest.shortSha}${ahead}\n${r.latest.message}`);
        } else {
            // No recorded sha, which is every install that has not used this
            // button yet. Saying "up to date" here would be a guess.
            setUpdateStatus(null, `${ref} is at ${r.latest.shortSha} (${when}).`,
                'This install has no recorded commit, so there is nothing to compare it against yet.');
        }
    } catch (e) {
        setUpdateStatus('error', 'Could not check', e.message);
    } finally {
        button.disabled = false;
        loadUpdateBanner();
    }
});

$('global-update-btn').addEventListener('click', async () => {
    const button = $('global-update-btn');
    const repo = $('global-repo').value.trim();
    const ref = $('global-ref').value.trim();
    const update = await askConfirm({
        title: `Update the panel from ${repo}@${ref}?`,
        body: 'It will go offline for a minute or two while it rebuilds. Your services keep running.',
        confirmLabel: 'Update',
    });
    if (!update) return;

    button.disabled = true;
    // The last run's start time, read before this one begins: the screen
    // waits for a different one rather than comparing this device's clock
    // with the server's, which a wrong clock on either side defeated.
    const before = await api('/api/system/panel-update/status').catch(() => ({}));
    try {
        await api('/api/system/panel-update', { method: 'POST', body: { repo, ref } });
    } catch (e) {
        kResult('global-update-result', e.message, true);
        button.disabled = false;
        return;
    }

    button.disabled = false;
    openUpdateScreen({ prior: before.at ?? '' });
});

/*
 * The update screen, as Quick Start Home's: the whole window, a bar with its
 * percentage, the four steps and the updater's own output, live.
 *
 * The updater cannot report through the job queue -- it replaces the panel
 * that would be serving the events -- so it writes its steps to one file and
 * everything it prints to another, and this polls both. The panel going away
 * near the end is the update working, not a fault: once it answers again, the
 * page reloads onto the new version.
 */
const UPDATE_STEPS = ['Downloading', 'Replacing files', 'Rebuilding', 'Restarting'];
const updating = { on: false, prior: null, opened: 0, from: 0, lines: [], partial: false, wasDown: false, timer: null };
const UPDATE_IDLE_S = 90; // nothing begun after this long: it is not coming
const UPDATE_LONGEST_S = 20 * 60; // far longer than an update takes

function updateStepIndex(step = '') {
    if (/^Downloading/.test(step)) return 0;
    if (/^Replacing|^Dropping/.test(step)) return 1;
    if (/^Rebuilding/.test(step)) return 2;
    if (/^Restarting/.test(step)) return 3;
    return -1;
}

/**
 * prior: the start time of the run before the one just asked for ('' for
 * none), so its leftovers are not taken for this one; null when the page
 * opened on an update already under way. since: when that one began (unix
 * seconds), so "taking too long" counts from then rather than from the reload.
 */
function openUpdateScreen({ prior = null, since = null } = {}) {
    if (updating.on) return;
    const now = Date.now() / 1000;
    Object.assign(updating, { on: true, prior, opened: since && since < now ? since : now, from: 0, lines: [], partial: false, wasDown: false });
    $('us-title').textContent = 'Updating Minecraft Panel';
    $('us-sub').textContent = 'Please wait. The panel restarts by itself at the end. The Minecraft server keeps running.';
    $('us-actions').hidden = true;
    $('update-screen').hidden = false;
    drawUpdate({ steps: [] });
    pollUpdate();
}

function updatePercent(p) {
    if (p.result === 'ok') return updating.wasDown ? 100 : 96;
    const at = updateStepIndex(p.steps[p.steps.length - 1]);
    if (at < 0) return 2;
    if (at === 0) return 8;
    if (at === 1) return 22;
    if (at === 3) return 94;
    // Rebuilding is most of the wait: creep on with each build step done.
    const done = updating.lines.filter((l) => /^#\d+ DONE/.test(l)).length;
    return Math.round(30 + 60 * (1 - Math.exp(-done / 14)));
}

function drawUpdate(p) {
    const at = updateStepIndex(p.steps[p.steps.length - 1]);
    const list = $('us-steps');
    list.replaceChildren(
        ...UPDATE_STEPS.map((label, i) => {
            const li = document.createElement('li');
            li.textContent = label;
            if (p.result === 'fail' && i === Math.max(at, 0)) li.className = 'failed';
            else if (i < at || p.result === 'ok') li.className = 'done';
            else if (i === at) li.className = 'now';
            return li;
        }),
    );
    const pct = updatePercent(p);
    $('us-fill').style.width = `${pct}%`;
    $('us-pct').textContent = `${pct}%`;
    const box = $('us-log');
    const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
    box.textContent = updating.lines.slice(-400).join('\n');
    if (atBottom) box.scrollTop = box.scrollHeight;
}

async function pollUpdate() {
    clearTimeout(updating.timer);
    if (!updating.on) return;
    let p;
    try {
        p = await api('/api/system/panel-update/status');
        // An older panel has no log to give; the steps still drive the screen.
        const log = await api(`/api/system/panel-update/log?from=${updating.from}`).catch(() => ({ text: '', next: updating.from }));
        if (log.next < updating.from) Object.assign(updating, { lines: [], partial: false });
        if (log.text) {
            const parts = log.text.split('\n');
            if (updating.lines.length && updating.partial) parts[0] = updating.lines.pop() + parts[0];
            updating.partial = !log.text.endsWith('\n');
            updating.lines.push(...parts.filter((l, i) => l || i < parts.length - 1));
        }
        updating.from = log.next;
    } catch {
        // The panel is being replaced by the new version.
        updating.wasDown = true;
        if (updateStuck()) return;
        $('us-sub').textContent = 'Restarting on the new version…';
        updating.timer = setTimeout(pollUpdate, 1500);
        return;
    }
    // For a moment after Update is clicked the files can still be the last
    // run's: until the start time changes, they are not this update's yet.
    if (updating.prior !== null && (p.at ?? '') === updating.prior) {
        p = { steps: [] };
        Object.assign(updating, { lines: [], partial: false, from: 0 });
    }
    drawUpdate(p);

    if (p.result === 'fail') {
        $('us-title').textContent = 'The update did not finish';
        $('us-sub').textContent = p.error || 'Something went wrong. The old version is still running.';
        $('us-actions').hidden = false;
        return;
    }
    if (p.result === 'ok' && updating.wasDown) {
        $('us-title').textContent = 'Updated';
        $('us-sub').textContent = 'Loading the new version…';
        setTimeout(() => location.reload(), 1200);
        return;
    }
    if (updateStuck(p)) return;
    if (p.result === 'ok') $('us-sub').textContent = 'Restarting on the new version…';
    updating.timer = setTimeout(pollUpdate, 1000);
}

/** An update that never began, or is taking far too long: Close leaves the screen. */
function updateStuck(p = null) {
    const now = Date.now() / 1000;
    const idle = p && !p.steps.length && now - updating.opened > UPDATE_IDLE_S;
    const long = now - updating.opened > UPDATE_LONGEST_S;
    if (!idle && !long) return false;
    $('us-title').textContent = idle ? 'The update did not start' : 'The update is taking too long';
    $('us-sub').textContent = idle
        ? 'Nothing has changed. Try Update again.'
        : 'It may still finish by itself. Its full log is conf/last-update.log in the install folder.';
    $('us-actions').hidden = false;
    return true;
}

$('us-close').addEventListener('click', () => {
    clearTimeout(updating.timer);
    updating.on = false;
    $('update-screen').hidden = true;
});

/** Opened on an update already under way, after a reload or from another tab. */
async function resumeUpdateScreen() {
    try {
        const p = await api('/api/system/panel-update/status');
        const age = Date.now() / 1000 - Date.parse(p.at || '') / 1000;
        if (p.running && age < UPDATE_LONGEST_S) openUpdateScreen({ since: Date.parse(p.at) / 1000 });
    } catch {
        /* nothing to resume */
    }
}

// Nothing else in the panel is guarded like this, because nothing else deletes
// every service, all of their data and the panel itself in one go.
const TEARDOWN_PHRASE = 'DELETE EVERYTHING';

$('global-teardown-confirm').addEventListener('input', (event) => {
    $('global-teardown-btn').disabled = event.target.value.trim() !== TEARDOWN_PHRASE;
});

$('global-teardown-btn').addEventListener('click', async () => {
    const teardown = await askConfirm({
        title: 'Remove every service, all its data and this panel?',
        body: 'This cannot be undone. Docker itself stays installed.',
        confirmLabel: 'Remove everything',
        danger: true,
    });
    if (!teardown) return;

    $('global-teardown-btn').disabled = true;
    const job = await runAction({
        key: null,
        title: 'Removing everything',
        note:
            'Every container, image, volume and file this stack created, including this panel. ' +
            'It cannot be cancelled: half a teardown leaves a stack with nothing left to finish taking it apart.',
        cancellable: false,
        terminal: true,
        request: () => api('/api/system/teardown', { method: 'POST', body: { confirm: TEARDOWN_PHRASE } }),
    });
    // Only reached when it never started -- the phrase was wrong, or docker
    // refused to launch the container that does the removing.
    if (!job?.ok) $('global-teardown-btn').disabled = false;
});

// --------------------------------------------------------- update banner ---

/*
 * Later is remembered per version, so a newer one brings the banner back. One
 * entry per service, so this cannot grow. It lives in this browser because it is
 * one person's "not now": everybody else should still be told.
 */
const DISMISSED_KEY = 'qsh-updates-later';
let dismissedUpdates = {};
try {
    dismissedUpdates = JSON.parse(localStorage.getItem(DISMISSED_KEY)) ?? {};
} catch {
    /* Private window or blocked storage: Later then lasts until the page reloads. */
}

function dismissUpdate(item) {
    dismissedUpdates[item.key] = item.id;
    try {
        localStorage.setItem(DISMISSED_KEY, JSON.stringify(dismissedUpdates));
    } catch {
        /* As above. */
    }
}

/*
 * Runs the check on arrival because the Update buttons on those pages only open
 * after one, and this is what shows the full detail, major version warning included.
 */
function openUpdate(item) {
    selectTab(item.tab);
    document.querySelector(`[data-subtab="${item.subtab}"]`)?.click();
    if (item.key === 'panel') {
        $('global-repo').value = item.repo;
        $('global-ref').value = item.ref;
        $('global-check-btn').click();
    } else {
        $(`${item.key}-check`)?.click();
    }
}

function updateBannerRow(item) {
    const row = document.createElement('div');
    row.className = `update-banner-row${item.major ? ' is-major' : ''}`;

    const dot = document.createElement('span');
    dot.className = 'status-dot';

    // textContent, because the detail carries a commit subject from GitHub.
    const body = document.createElement('div');
    body.className = 'update-banner-body';
    const head = document.createElement('strong');
    head.textContent = item.head;
    const detail = document.createElement('span');
    detail.className = 'update-banner-detail';
    detail.textContent = item.detail;
    body.append(head, detail);

    const see = document.createElement('button');
    see.type = 'button';
    see.className = 'primary';
    see.textContent = 'See update';
    see.addEventListener('click', () => openUpdate(item));

    const later = document.createElement('button');
    later.type = 'button';
    later.className = 'ghost';
    later.textContent = 'Later';
    later.addEventListener('click', () => {
        dismissUpdate(item);
        row.remove();
        $('update-banner').hidden = !$('update-banner').childElementCount;
    });

    const actions = document.createElement('div');
    actions.className = 'update-banner-actions';
    actions.append(see, later);

    row.append(dot, body, actions);
    return row;
}

async function loadUpdateBanner() {
    let items;
    try {
        ({ items } = await api('/api/system/updates'));
    } catch {
        return;
    }
    const banner = $('update-banner');
    banner.replaceChildren(...items.filter((i) => dismissedUpdates[i.key] !== i.id).map(updateBannerRow));
    banner.hidden = !banner.childElementCount;
}

// The scan is hourly and lives on the server, so this only reads its answer.
setInterval(() => {
    if (!document.hidden && !$('app').classList.contains('hidden')) loadUpdateBanner();
}, 60_000);

// ------------------------------------------------------------------- boot ---

// Which services exist at all, which decides whether each row shows a button or
// a switch. Refreshed alongside the status poll so an install or an uninstall
// finishing is reflected without a reload.
// Ten seconds, not thirty: this is now the only thing that writes the switches,
// so how stale it is, is how stale they are.
// Paused while the tab is hidden or signed out, like the status poll; see
// pollable().
setInterval(() => pollable() && loadServices().catch(() => {}), 10_000);

api('/api/session')
    .then((s) => {
        if (s.panelVersion) $('version-badge').textContent = `v${s.panelVersion}`;
        renderPasswordCard(Boolean(s.required));
        // No password set is not a supported state here -- the installer always
        // sets one, and the panel listens on the whole network -- so the badge
        // in the sidebar is a warning rather than a note.
        $('logout').hidden = !s.required;
        $('auth-note').hidden = Boolean(s.required);
        if (s.passwordUnusable) {
            // No password will be accepted, so say that rather than let someone
            // retype a correct one until they give up.
            const note = $('login-error');
            note.hidden = false;
            note.textContent =
                'The stored password cannot be read, so none will be accepted. It was truncated by an old bug in how the hash was saved. Clear ADMIN_PASSWORD_HASH in the .env file in your install directory, recreate the panel container, and set a new password from Panel settings.';
        }
        if (s.authenticated) {
            // showApp starts the polls, the services one included.
            showApp();
            loadUpdateBanner();
        } else showLogin();
    })
    .catch(() => showLogin());

/*
 * Registers the no-cache service worker, which exists only so the panel can be
 * installed to a home screen. Failure is ignored on purpose: this is not served
 * over https on a LAN address, and browsers refuse to register a worker on an
 * insecure origin. That refusal is expected and must not surface as an error --
 * the panel works identically without it, and iOS installs from the manifest
 * and the apple-touch-icon regardless.
 */
if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
        navigator.serviceWorker.register('/sw.js').catch(() => {});
    });
}

// ----------------------------------------------------------------- backups --

/**
 * The Backups page: one drive, the server's worlds and the panel's settings as
 * nightly dated copies -- plus the Restore tab.
 *
 * Destinations are chosen from a discovered list rather than typed, because a
 * mistyped path here does not fail: Docker creates a bind mount source that is
 * missing, so the copy would run onto the internal disk and report success.
 */
let backupDrives = [];
let backupConfig = null;
let snapState = null;

/** Every drive picker on the page: Back up now's, the nightly one and Restore's. */
function renderBackupDrives() {
    const c = backupConfig ?? {};
    // A picker keeps what is picked in it now; the first time, the saved drive.
    const want = (id, saved) => $(id).dataset.filled ? $(id).value : saved;
    fillDriveSelect('backup-manual-dest', want('backup-manual-dest', c.manualDestination || c.destination));
    fillDriveSelect('backup-destination', want('backup-destination', c.destination));
    fillDriveSelect('restore-from', want('restore-from', c.destination || c.manualDestination));
}

function fillDriveSelect(id, selected) {
    const sel = $(id);
    if (!sel) return;
    sel.dataset.filled = '1';
    if (!backupDrives.length) {
        sel.innerHTML = '<option value="">No drives found</option>';
    } else {
        const gb = (n) => `${(n / 1e9).toFixed(0)} GB`;
        sel.innerHTML =
            '<option value="">Choose a drive…</option>' +
            backupDrives
                .map(
                    (d) =>
                        `<option value="${escapeHtml(d.path)}"${d.path === selected ? ' selected' : ''}>` +
                        `${escapeHtml(d.path)} — ${gb(d.free)} free of ${gb(d.total)}</option>`,
                )
                .join('');
    }
    // A destination saved earlier for a drive that is not plugged in now would
    // otherwise silently become "Choose a drive", and saving would clear it.
    if (selected && !backupDrives.some((d) => d.path === selected)) {
        sel.insertAdjacentHTML(
            'beforeend',
            `<option value="${escapeHtml(selected)}" selected>${escapeHtml(selected)} — not plugged in</option>`,
        );
    }
}

/** "3 hours ago", or the date once it is far enough back for that to read better. */
function whenAgo(iso) {
    const t = new Date(iso);
    const mins = Math.round((Date.now() - t) / 60_000);
    if (mins < 1) return 'just now';
    if (mins < 60) return `${mins} min ago`;
    if (mins < 24 * 60) return `${Math.round(mins / 60)} h ago`;
    return t.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

/** A link to a run's whole log, which lives in the install's logs/backups folder. */
const logLink = (name) =>
    name ? ` · <a href="/api/snapshots/logs/${encodeURIComponent(name)}" target="_blank" rel="noopener">View log</a>` : '';

function snapLastLine(s) {
    if (!s.present) return '<span class="muted">Not installed</span>';
    if (snapState?.config?.keep === 0) return '<div class="muted">Not backed up: no dated copies are kept (keep the last 0).</div>';
    const last = s.last;
    if (!last) return '<div class="muted">Not backed up yet</div>';
    if (last.ok === false) return `<div class="bad-text"><strong>✗ Failed</strong> ${escapeHtml(whenAgo(last.at))}: ${escapeHtml(last.result ?? '')}${logLink(last.log)}</div>`;
    const size = last.bytes ? ` · ${humanBytes(last.bytes)}` : '';
    return `<div class="ok-text"><strong>✓ Backed up</strong> ${escapeHtml(whenAgo(last.at))}${size}${logLink(last.log)}</div>`;
}

function renderSnapshots() {
    const box = $('snap-services');
    if (!snapState || !box) return;
    const c = snapState.config;
    if (!isHeld('snap-enabled')) $('snap-enabled').checked = Boolean(c.enabled);
    if (document.activeElement !== $('snap-keep')) $('snap-keep').value = c.keep ?? 3;
    const checked = (s) => s.included;
    const row = (s) => `
        <div class="snap-row${s.present ? '' : ' absent'}">
          <label class="check">
            <input type="checkbox" id="snap-svc-${s.key}"${checked(s) ? ' checked' : ''}${s.present ? '' : ' disabled'}>
            <strong>${escapeHtml(s.label)}</strong>
          </label>
          <p class="hint">${escapeHtml(s.what)}</p>
          <div class="snap-status">${snapLastLine(s)}</div>
          <button type="button" class="ghost mini" data-snap-run="${s.key}"${s.present && c.keep !== 0 ? '' : ' disabled'}>Back up now</button>
        </div>`;
    box.innerHTML = snapState.services.map(row).join('');
    // Every run's whole log, in a folder of its own on this machine.
    const logs = $('snap-logs');
    if (logs) {
        const recent = (snapState.logs ?? []).slice(0, 5);
        logs.innerHTML =
            `Each backup and restore keeps its full log in <code>${escapeHtml(snapState.logFolder ?? 'logs/backups')}</code>.` +
            (recent.length
                ? `<ul>${recent.map((n) => `<li><a href="/api/snapshots/logs/${encodeURIComponent(n)}" target="_blank" rel="noopener">${escapeHtml(n.replace(/\.log$/, ''))}</a></li>`).join('')}</ul>`
                : '');
    }
    const next = $('snap-next');
    if (!snapState.nextRunAt) {
        next.textContent = c.enabled ? 'Pick a drive above, and the nightly copies start.' : 'Off.';
    } else {
        const at = new Date(snapState.nextRunAt);
        next.textContent = `Next copy: ${at.toLocaleString([], { weekday: 'long', hour: 'numeric', minute: '2-digit' })} (${c.timezone}).`;
    }
}

async function loadBackup() {
    let r;
    let snaps;
    try {
        [r, snaps] = await Promise.all([api('/api/backup'), api('/api/snapshots')]);
    } catch {
        return;
    }
    backupConfig = r.config ?? {};
    backupDrives = r.drives ?? [];
    snapState = snaps;
    // Redrawn every time: a drive may have been plugged in.
    renderBackupDrives();
    renderSnapshots();
}

for (const button of document.querySelectorAll('.backup-rescan')) {
    button.addEventListener('click', async () => {
        button.disabled = true;
        try {
            await loadBackup();
            toast(backupDrives.length ? `Found ${backupDrives.length} drive(s).` : 'No drives found.');
        } finally {
            button.disabled = false;
        }
    });
}

const showErr = (id, message) => {
    $(id).hidden = !message;
    $(id).textContent = message ?? '';
};

// --- every night at 3 AM: the drive and the switch, each saved as it changes ---

$('backup-destination').addEventListener('change', async () => {
    showErr('backup-nightly-error', null);
    const destination = $('backup-destination').value;
    try {
        if (!destination && $('snap-enabled').checked) throw new Error('Switch the nightly backup off first, or pick another drive.');
        await api('/api/backup', { method: 'PUT', body: { destination } });
        if (destination) toast('Nightly backups go to this drive now.');
        await loadBackup();
    } catch (e) {
        showErr('backup-nightly-error', e.message);
        $('backup-destination').value = backupConfig?.destination ?? '';
    }
});

$('snap-enabled').addEventListener('change', async () => {
    showErr('backup-nightly-error', null);
    const box = $('snap-enabled');
    const enabled = box.checked;
    holdControl('snap-enabled');
    try {
        if (enabled) {
            const destination = $('backup-destination').value;
            if (!destination) throw new Error('Pick the drive to back up to first.');
            await api('/api/backup', { method: 'PUT', body: { destination } });
        }
        await api('/api/snapshots', { method: 'PUT', body: { enabled } });
        toast(enabled ? 'Nightly backups on, at 3 AM.' : 'Nightly backups off.');
    } catch (e) {
        box.checked = !enabled;
        showErr('backup-nightly-error', e.message);
    } finally {
        releaseControl('snap-enabled');
        loadBackup().catch(() => {});
    }
});

// --- back up now: its drive is remembered, and used by each Back up now below ---

$('backup-manual-dest').addEventListener('change', () => {
    showErr('backup-manual-error', null);
    if ($('backup-manual-dest').value) {
        api('/api/backup', { method: 'PUT', body: { manualDestination: $('backup-manual-dest').value } }).catch((e) => showErr('backup-manual-error', e.message));
    }
});

// --- what is backed up, and how many copies are kept ---

$('snap-services').addEventListener('change', async (event) => {
    const box = event.target.closest('input[id^="snap-svc-"]');
    if (!box) return;
    showErr('backup-error', null);
    const key = box.id.replace('snap-svc-', '');
    try {
        await api('/api/snapshots', { method: 'PUT', body: { services: { [key]: box.checked } } });
    } catch (e) {
        box.checked = !box.checked;
        showErr('backup-error', e.message);
    }
    loadBackup().catch(() => {});
});

/**
 * The copies that keeping only `keep` would remove, read from the drive, as
 * lines for the confirm: which app, how many, how big. Null when none would go.
 */
async function copiesBeyond(keep, where) {
    const r = await api(`/api/snapshots/copies?drive=${encodeURIComponent(where)}`);
    if (r.error) throw new Error(`Could not read ${where} to see which copies would be removed: ${r.error}`);
    const lines = [];
    let count = 0;
    let bytes = 0;
    for (const s of snapState?.services ?? []) {
        const list = r.copies?.[s.key] ?? [];
        // Each kind is kept apart, as the drive keeps them: nightly, by hand,
        // and saved before a restore (see keepGroup in lib/snapshots.js).
        const group = (k) => (k === 'before-restore' ? 'before-restore' : k === 'nightly' ? 'nightly' : 'manual');
        const going = ['nightly', 'manual', 'before-restore'].flatMap((g) => list.filter((c) => group(c.kind) === g).slice(keep));
        if (!going.length) continue;
        const size = going.reduce((n, c) => n + (c.bytes || 0), 0);
        count += going.length;
        bytes += size;
        lines.push(`${s.label}: ${going.length} cop${going.length === 1 ? 'y' : 'ies'} (${humanBytes(size)})`);
    }
    return count ? { lines, count, bytes } : null;
}

$('snap-keep').addEventListener('change', async () => {
    // One change at a time: reading the drives takes a few seconds, and a
    // second click meanwhile would ask, and save, over the first.
    if (isHeld('snap-keep')) return;
    holdControl('snap-keep');
    try {
        await changeKeep();
    } finally {
        releaseControl('snap-keep');
    }
});

async function changeKeep() {
    showErr('backup-error', null);
    const keep = Number($('snap-keep').value);
    const was = snapState?.config?.keep ?? 3;
    if (!Number.isInteger(keep) || keep < 1 || keep > 30) {
        showErr('backup-error', 'Keep between 1 and 30 copies of each.');
        $('snap-keep').value = was;
        return;
    }
    if (keep === was) return;
    // Fewer than before: say what that removes, from each drive backed up to
    // (each backup trims its own drive to this number), and ask.
    let removing = null;
    const drivesUsed = [...new Set([backupConfig?.destination, backupConfig?.manualDestination].filter(Boolean))];
    if (keep < was && drivesUsed.length) {
        const found = [];
        for (const where of drivesUsed) {
            try {
                const r = await copiesBeyond(keep, where);
                if (r) found.push({ where, ...r });
            } catch (e) {
                // A drive that is not plugged in loses nothing now; its next
                // backup trims it, so it is named rather than counted.
                found.push({ where, unread: e.message });
            }
        }
        const listed = found.filter((f) => !f.unread);
        if (listed.length) {
            const count = listed.reduce((n, f) => n + f.count, 0);
            const bytes = listed.reduce((n, f) => n + f.bytes, 0);
            removing = { count, destinations: listed.map((f) => f.where) };
            const unread = found.filter((f) => f.unread).map((f) => `${f.where} could not be read now; its older copies go at its next backup.`);
            const ok = await askConfirm({
                title: `Remove ${count} backup cop${count === 1 ? 'y' : 'ies'} (${humanBytes(bytes)})?`,
                body:
                    `Keeping the last ${keep} removes the older ones from the Minecraft Panel backups folder:\n\n` +
                    listed.map((f) => `${f.where}\n${f.lines.join('\n')}`).join('\n\n') +
                    `${unread.length ? `\n\n${unread.join('\n')}` : ''}\n\n` +
                    'They cannot be restored from afterwards. Nothing else on the drive is touched.',
                confirmLabel: 'Remove them',
                danger: true,
            });
            if (!ok) {
                $('snap-keep').value = was;
                return;
            }
        }
    }
    try {
        await api('/api/snapshots', { method: 'PUT', body: { keep } });
        toast(`Keeping the last ${keep} cop${keep === 1 ? 'y' : 'ies'} of each.`);
        await loadBackup();
        if (removing) {
            const job = await runAction({
                key: 'snapshots-remove',
                title: 'Removing older backup copies',
                note: 'Deleting the copies listed from the drive.',
                request: () => api('/api/snapshots/remove-extra', { method: 'POST', body: { destinations: removing.destinations } }),
            });
            if (job) loadBackup().catch(() => {});
        }
    } catch (e) {
        showErr('backup-error', e.message);
        $('snap-keep').value = was;
    }
}

/** Backs up one thing, or every one that is ticked when `service` is null. */
async function runSnapshots(service) {
    showErr('backup-manual-error', null);
    const destination = $('backup-manual-dest').value;
    if (!destination) {
        showErr('backup-manual-error', 'Pick the drive to back up to first.');
        $('backup-manual-dest').scrollIntoView({ block: 'center', behavior: 'smooth' });
        return;
    }
    const label = service ? snapState?.services.find((s) => s.key === service)?.label : null;
    const pending = runAction({
        key: 'snapshots',
        title: label ? `Backing up ${label}` : 'Backing up',
        note: `Copying to ${destination}. This runs in the manager, so closing this page does not stop it.`,
        request: () => api('/api/snapshots/run', { method: 'POST', body: { destination, ...(service ? { service } : {}) } }),
    });
    if (pendingAction) {
        // One "> " line per thing copied.
        const keepsNone = snapState?.config?.keep === 0;
        const chosen = keepsNone
            ? []
            : (snapState?.services ?? []).filter((s) => s.present && (service ? s.key === service : s.included));
        pendingAction.snapTotal = chosen.length || 1;
        pendingAction.snapIndex = -1;
    }
    const job = await pending;
    if (job) loadBackup().catch(() => {});
}

$('snap-run-all').addEventListener('click', () => runSnapshots(null));
$('snap-services').addEventListener('click', (event) => {
    const button = event.target.closest('[data-snap-run]');
    if (button) runSnapshots(button.dataset.snapRun);
});

// --------------------------------------------------------------- restore --

const COPY_KIND = { nightly: 'Nightly', manual: 'Backed up by hand', 'before-restore': 'Saved before a restore' };

const RESTORE_WARNINGS = {
    minecraft: 'The Minecraft server stops, and everyone playing is disconnected. The worlds go back to how they were then.',
    panel:
        'The panel restarts. Every setting and password it keeps goes back to how it was then, including the password you sign in to this panel with. ' +
        'The server keeps running; a changed setting takes effect the next time it is updated or restarted.',
};

let restoreLook = 0;
async function loadRestore() {
    const look = ++restoreLook;
    const box = $('restore-list');
    const err = $('restore-error');
    err.hidden = true;
    box.innerHTML = '<p class="muted">Reading the drive…</p>';
    if (!snapState) await loadBackup();
    let r;
    const from = $('restore-from').value;
    try {
        r = from ? await api(`/api/snapshots/copies?drive=${encodeURIComponent(from)}`) : { copies: {}, error: 'Pick the drive the backups are on.' };
    } catch (e) {
        r = { copies: {}, error: e.message };
    }
    // A newer look (another drive picked meanwhile) draws instead.
    if (look !== restoreLook) return;
    if (r.error) {
        err.hidden = false;
        err.textContent = r.error;
    }
    const services = snapState?.services ?? [];
    box.innerHTML = services
        .map((s) => {
            const copies = r.copies?.[s.key] ?? [];
            const rows = copies.length
                ? copies
                      .map(
                          (c) => `
                <li class="restore-copy">
                  <span class="restore-when">${escapeHtml(new Date(c.createdAt).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }))}</span>
                  <span class="muted">${escapeHtml(COPY_KIND[c.kind] ?? c.kind)} · ${humanBytes(c.bytes)}</span>
                  <button type="button" class="ghost mini" data-restore="${escapeHtml(c.id)}" data-restore-when="${escapeHtml(c.createdAt)}">Restore</button>
                </li>`,
                      )
                      .join('')
                : '<li class="muted">No copies on the drive yet.</li>';
            const options =
                `<label class="check"><input type="checkbox" id="restore-nosave-${s.key}"> Don't save it as it is now first (only if it is too broken to be copied)</label>`;
            return `
            <article class="card">
              <h3>${escapeHtml(s.label)}</h3>
              <ul class="restore-copies">${rows}</ul>
              ${copies.length ? `<div class="restore-options">${options}</div>` : ''}
            </article>`;
        })
        .join('');
}

$('restore-refresh').addEventListener('click', () => loadRestore());
$('restore-from').addEventListener('change', () => loadRestore());
$('backups-restore-tab').addEventListener('click', () => loadRestore());

$('restore-list').addEventListener('click', async (event) => {
    const button = event.target.closest('[data-restore]');
    if (!button) return;
    const id = button.dataset.restore;
    const key = id.split('/')[0];
    const s = snapState?.services.find((x) => x.key === key);
    const when = new Date(button.dataset.restoreWhen).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    const saveFirst = !$(`restore-nosave-${key}`)?.checked;
    const ok = await askConfirm({
        title: `Restore ${s?.label ?? key} to ${when}?`,
        body:
            `${RESTORE_WARNINGS[key] ?? ''}\n\n` +
            (saveFirst
                ? 'It is saved as it is now first, so you can undo this from the same list.'
                : 'It will NOT be saved first, so this cannot be undone.'),
        confirmLabel: 'Restore',
        danger: true,
    });
    if (!ok) return;
    const job = await runAction({
        key: 'restore',
        title: `Restoring ${s?.label ?? key}`,
        note: 'This runs in the manager, so closing this page does not stop it. It cannot be cancelled once started: stopped half way, it would be left part restored.',
        cancellable: false,
        request: () => api('/api/snapshots/restore', { method: 'POST', body: { id, saveFirst, destination: $('restore-from').value } }),
    });
    if (job) {
        loadBackup().catch(() => {});
        loadRestore().catch(() => {});
    }
});

// "Max" beside the distance boxes: the highest a server accepts.
document.addEventListener('click', (event) => {
    const button = event.target.closest?.('[data-max-for]');
    if (!button) return;
    event.preventDefault();
    const box = $(button.dataset.maxFor);
    box.value = box.max;
    box.dispatchEvent(new Event('input', { bubbles: true }));
    box.dispatchEvent(new Event('change', { bubbles: true }));
});

// --- own address (Cloudflare DNS) ---

var mcDomain = null; // var: the Server page can ask for it before this line has run
var mcDomainChanging = false;

const ago = (iso) => {
    if (!iso) return 'never';
    const m = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
    return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`;
};

async function loadMinecraftDomain() {
    try {
        mcDomain = await api('/api/domain');
    } catch {
        return;
    }
    renderMinecraftDomain();
}

function renderMinecraftDomain() {
    const d = mcDomain;
    if (!d) return;
    const cfg = appsState?.config?.minecraft ?? {};
    const named = d.connected && d.hostname && !mcDomainChanging;
    $('mc-domain-tag').textContent = named ? 'on' : d.connected ? 'connected' : 'off';
    $('mc-domain-setup').hidden = d.connected;
    $('mc-domain-pick').hidden = !d.connected || named;
    $('mc-domain-live').hidden = !named;
    $('mc-domain-actions').hidden = !d.connected;
    $('mc-domain-check').hidden = !named;
    $('mc-domain-change').hidden = !named;
    $('mc-domain-problem').hidden = !d.problem;
    $('mc-domain-problem').textContent = d.problem ?? '';

    if (d.connected) {
        const zone = $('mc-domain-zone');
        const current = zone.value || d.zoneId;
        zone.innerHTML = d.zones.map((z) => `<option value="${escapeHtml(z.id)}">${escapeHtml(z.name)}</option>`).join('');
        if (current && d.zones.some((z) => z.id === current)) zone.value = current;
    }
    if (named) {
        const jp = Number(cfg.javaPort ?? 25565);
        $('mc-domain-java').textContent = jp === 25565 ? d.hostname : `${d.hostname}:${jp}`;
        $('mc-domain-bedrock').textContent = `${d.hostname}  port ${cfg.bedrockPort ?? 19132}`;
        $('mc-domain-detail').textContent = `Points at ${d.ip ?? '?'}. Checked ${ago(d.checkedAt)}, every 5 minutes.`;
    }
}

async function mcDomainDo(buttonId, path, body, done) {
    const button = $(buttonId);
    button.disabled = true;
    try {
        mcDomain = await api(path, { method: 'POST', body: body ?? {} });
        if (done) toast(done);
        return true;
    } catch (e) {
        toast(e.message, 'bad');
        return false;
    } finally {
        button.disabled = false;
        renderMinecraftDomain();
    }
}

$('mc-domain-connect').addEventListener('click', async () => {
    const token = $('mc-domain-token').value.trim();
    if (!token) return toast('Paste the token first.', 'bad');
    if (await mcDomainDo('mc-domain-connect', '/api/domain/connect', { token }, 'Connected to Cloudflare.')) {
        $('mc-domain-token').value = '';
    }
});
$('mc-domain-save').addEventListener('click', async () => {
    const body = { zoneId: $('mc-domain-zone').value, subdomain: $('mc-domain-sub').value };
    mcDomainChanging = false;
    if (!(await mcDomainDo('mc-domain-save', '/api/domain/name', body, 'The name points here now.')) && mcDomain?.hostname) {
        mcDomainChanging = true;
        renderMinecraftDomain();
    }
});
$('mc-domain-check').addEventListener('click', () => mcDomainDo('mc-domain-check', '/api/domain/check', {}, 'Checked.'));
$('mc-domain-change').addEventListener('click', () => {
    mcDomainChanging = true;
    if (mcDomain?.hostname) $('mc-domain-sub').value = mcDomain.hostname.split('.')[0];
    renderMinecraftDomain();
});
$('mc-domain-disconnect').addEventListener('click', async () => {
    const sure = await askConfirm({
        title: 'Disconnect Cloudflare?',
        body: mcDomain?.hostname
            ? `This deletes the ${mcDomain.hostname} record the panel made in Cloudflare, and forgets the token. Friends using that name can no longer join with it. Nothing else in Cloudflare is touched.`
            : 'The panel forgets the token. Nothing in Cloudflare is touched.',
        confirmLabel: 'Disconnect',
        danger: true,
    });
    if (!sure) return;
    mcDomainChanging = false;
    mcDomainDo('mc-domain-disconnect', '/api/domain/disconnect', {}, 'Disconnected.');
});
