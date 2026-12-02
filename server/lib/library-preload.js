// A library's file read into the operating system's file cache and kept there, so a search reads memory; opted into per library
import fs from 'node:fs';
import os from 'node:os';
import { config } from '../config.js';
import { onLibraryOpen, onLibraryClose, forEachOpenLibrary } from '../db/database.js';
import { emitChange, runWithRequest } from '../db/changes.js';
import { readDocument, writeDocument } from '../db/documents-store.js';
import { settingValue } from '../db/settings-store.js';
import { nextTurn, scheduleLibraryJob } from './steps.js';

// the first page the reader asks for gets the disk to itself
export const PRELOAD_WAIT_MS = 8000;
// past this share of free memory the read would push out what the machine is using
export const PRELOAD_MEMORY_SHARE = 0.25;
const CHUNK = 4 << 20;

// a check reads this many pages at random places in the file, and reads the file again once this many came off the disk
export const PROBE_PAGES = 40;
export const PROBE_MISSES = 4;
const PAGE = 4096;
// a cached page reads in microseconds, a hard drive's in several milliseconds
export const PROBE_MISS_MS = 2;
export const KEEP_WARM_MINUTES = 10;
const KEEP_WARM_MAX_MINUTES = 1440;
const KEEP_WARM_TICK_MS = 60_000;
// the timer's checks rest once the library has had no input for this long; 0 never rests
export const KEEP_WARM_IDLE_HOURS = 24;
const KEEP_WARM_MAX_IDLE_HOURS = 8760;
// the reader's first input after this long without one checks, once the last check is as old
export const ACTIVITY_CHECK_MS = 60_000;
// with the startup load off, a check this many minutes after the library opens looks for a slow disk, each once
export const WATCH_AT_MINUTES = Object.freeze([1, 10, 30]);
export const MEMORY_HINT_KEY = 'library-memory-hint';

const tooLarge = (size, free) => size > free * PRELOAD_MEMORY_SHARE;
// the server's own switch comes first: off, no account's setting reads, keeps or looks at anything
const preloadOn = (db) => config.libraryMemory !== false && settingValue(db, 'preloadLibrary', false) === true;
const keepWarmOn = (db) => preloadOn(db) && settingValue(db, 'keepLibraryWarm', false) === true;
const hintDeclined = (db) => !!readDocument(db, MEMORY_HINT_KEY)?.declinedAt;

// one descriptor per open library, closed only once SQLite has closed: closing any other descriptor on the file drops SQLite's POSIX locks
const _fds = new WeakMap();
// when a watch found the library read off a slow disk, in this process
const _hintAt = new WeakMap();

function fdOf(db) {
    if (!db.open) return null;
    let fd = _fds.get(db);
    if (fd === undefined) _fds.set(db, fd = fs.openSync(db.name, 'r'));
    return fd;
}

onLibraryClose((db) => {
    const fd = _fds.get(db);
    if (fd === undefined) return;
    _fds.delete(db);
    try { fs.closeSync(fd); } catch { /* already gone */ }
});

const readAt = (fd, buf, position) => new Promise((resolve, reject) => {
    fs.read(fd, buf, 0, buf.length, position, (err, bytesRead) => (err ? reject(err) : resolve(bytesRead)));
});

// every tab re-reads: the hint is no tab's own
function announce(db) {
    if (db.open) runWithRequest({ clientId: null }, () => emitChange(db, { entity: 'maintenance', op: 'updated', ids: [] }));
}

/**
 * Read a library's file through once, unless the setting is off or the file is past the share of free memory.
 * @param {object} [opts] { free: free memory in bytes, defaults to the machine's }
 * @returns {Promise<{ status: 'read'|'off'|'too-large'|'closed', bytes: number, size: number, ms: number }>}
 */
export async function preloadLibrary(db, { free = os.freemem() } = {}) {
    const t0 = performance.now();
    const answer = (status, bytes = 0, size = 0) => ({ status, bytes, size, ms: Math.round(performance.now() - t0) });
    if (!db.open) return answer('closed');
    if (!preloadOn(db)) return answer('off');
    const size = fs.statSync(db.name).size;
    if (tooLarge(size, free)) return answer('too-large', 0, size);
    const fd = fdOf(db);
    const buf = Buffer.allocUnsafe(CHUNK);
    let bytes = 0;
    // a library closed mid-read stops at the next chunk; its descriptor closed under a read in flight is that stop, not a failure
    while (db.open) {
        let bytesRead;
        try { bytesRead = await readAt(fd, buf, bytes); } catch (e) { if (!db.open) break; throw e; }
        if (!bytesRead) break;
        bytes += bytesRead;
    }
    return answer(db.open ? 'read' : 'closed', bytes, size);
}

function keepWarmIdleMs(db) {
    const n = Math.round(Number(settingValue(db, 'keepLibraryWarmIdleHours', KEEP_WARM_IDLE_HOURS)));
    return (Number.isFinite(n) ? Math.min(KEEP_WARM_MAX_IDLE_HOURS, Math.max(0, n)) : KEEP_WARM_IDLE_HOURS) * 3_600_000;
}

function keepWarmMinutes(db) {
    const n = Math.round(Number(settingValue(db, 'keepLibraryWarmMinutes', KEEP_WARM_MINUTES)));
    return Number.isFinite(n) ? Math.min(KEEP_WARM_MAX_MINUTES, Math.max(1, n)) : KEEP_WARM_MINUTES;
}

/**
 * Read pages at random places in the library's file and count the ones that came off the disk, stopping at PROBE_MISSES.
 * @param {object} [opts] { slowMs: a read this slow is a miss }
 * @returns {{ sampled: number, misses: number }}
 */
export function probeLibraryCache(db, { slowMs = PROBE_MISS_MS } = {}) {
    const fd = fdOf(db);
    if (fd === null) return { sampled: 0, misses: 0 };
    const buf = Buffer.allocUnsafe(PAGE);
    const pages = Math.max(1, Math.floor(fs.fstatSync(fd).size / PAGE));
    let sampled = 0, misses = 0;
    // synchronous, so the time is the read alone and never a wait behind other work on the main thread
    while (sampled < PROBE_PAGES && misses < PROBE_MISSES) {
        const t = performance.now();
        fs.readSync(fd, buf, 0, PAGE, Math.floor(Math.random() * pages) * PAGE);
        if (performance.now() - t >= slowMs) misses++;
        sampled++;
    }
    return { sampled, misses };
}

/**
 * Check the library is still in the file cache, reading it again when not; off unless preloadLibrary and keepLibraryWarm are on.
 * @param {object} [opts] { free: free memory in bytes, slowMs: a read this slow is a miss }
 * @returns {Promise<{ status: 'cached'|'read'|'off'|'too-large'|'closed', sampled: number, misses: number, bytes: number, ms: number }>}
 */
export async function keepLibraryWarm(db, { free = os.freemem(), slowMs } = {}) {
    const answer = (status) => ({ status, sampled: 0, misses: 0, bytes: 0, ms: 0 });
    if (!db.open) return answer('closed');
    if (!keepWarmOn(db)) return answer('off');
    if (tooLarge(fs.statSync(db.name).size, free)) return answer('too-large');
    const probe = probeLibraryCache(db, { slowMs });
    if (probe.misses < PROBE_MISSES) return { ...answer('cached'), ...probe };
    const read = await preloadLibrary(db, { free });
    return { status: read.status, ...probe, bytes: read.bytes, ms: read.ms };
}

/**
 * With the startup load off, look for the library read off a slow disk; never reads it in. Answers whether it found that.
 * @param {object} [opts] { free: free memory in bytes, slowMs: a read this slow is a miss }
 */
export function watchLibraryDisk(db, { free = os.freemem(), slowMs } = {}) {
    if (!db.open || config.libraryMemory === false || preloadOn(db) || _hintAt.has(db) || hintDeclined(db)) return false;
    if (tooLarge(fs.statSync(db.name).size, free)) return false;
    if (probeLibraryCache(db, { slowMs }).misses < PROBE_MISSES) return false;
    _hintAt.set(db, Date.now());
    announce(db);
    return true;
}

/** The bell's hint, while a watch's slow-disk finding stands, the startup load is off and the hint not declined; else null. */
export function memoryHint(db) {
    const at = _hintAt.get(db);
    if (!at || !db.open || config.libraryMemory === false || preloadOn(db) || hintDeclined(db)) return null;
    return { at };
}

/** No Thanks on the hint: recorded in the library, so no tab or later start offers it again. */
export function declineMemoryHint(db) {
    writeDocument(db, MEMORY_HINT_KEY, { declinedAt: Date.now() });
    announce(db);
}

const MB = (n) => `${Math.round(n / 1e6)} MB`;

let _onActivity = null;

/** The reader's input reached this library: a check after a minute without input, serving process only; answers whether one was asked. */
export function noteLibraryActivity(db) {
    return _onActivity ? _onActivity(db) : false;
}

/**
 * Preload every library open now and opened later, then keep it warm or watch its disk; started where the server listens.
 * @param {object} [opts] { log, wait, tickMs, slowMs, now: a clock that never runs back, in ms }
 * @returns {() => void} stops the ticker and the activity checks
 */
export function startLibraryPreload({ log = console.log, wait = PRELOAD_WAIT_MS, tickMs = KEEP_WARM_TICK_MS, slowMs, now = () => performance.now() } = {}) {
    if (config.libraryMemory === false) return () => {};
    const libraries = new WeakMap();
    let stopped = false;
    // one library's page reads at a time with a turn between: every account's library comes due in the same tick
    let line = Promise.resolve();
    const inLine = (work) => {
        const turn = line.then(nextTurn).then(() => (stopped ? null : work()));
        line = turn.catch(() => { /* its caller holds the failure; the line goes on */ });
        return turn;
    };

    const preload = (db, handle) => {
        const s = { handle, openedAt: now(), checkedAt: now(), inputAt: -Infinity, reading: false, watched: 0 };
        libraries.set(db, s);
        scheduleLibraryJob(db, 'preload', async () => {
            s.reading = true;
            try {
                const r = await preloadLibrary(db);
                if (r.status === 'read') log(`[preload] ${handle}: ${MB(r.bytes)} read into the file cache in ${(r.ms / 1000).toFixed(1)} s`);
                else if (r.status === 'too-large') log(`[preload] ${handle}: skipped, ${MB(r.size)} is past a quarter of the free memory`);
            } catch (e) { console.error(`[preload] ${handle}: the read failed:`, e.message); }
            finally { s.reading = false; s.checkedAt = now(); }
        }, { wait });
    };

    const due = (db, s, ms) => !s.reading && now() - s.checkedAt >= ms && keepWarmOn(db);
    const check = (db, s) => {
        s.checkedAt = now();
        scheduleLibraryJob(db, 'keep-warm', async () => {
            if (s.reading) return;
            s.reading = true;
            try {
                const r = await inLine(() => keepLibraryWarm(db, { slowMs }));
                if (r?.status === 'read') log(`[preload] ${s.handle}: the file had left the cache, ${MB(r.bytes)} read again in ${(r.ms / 1000).toFixed(1)} s`);
            } catch (e) { console.error(`[preload] ${s.handle}: the cache check failed:`, e.message); }
            // the next check counts from when this one was asked for, so Check every N is N
            finally { s.reading = false; }
        }, { wait });
    };
    // no input since the library opened counts from its opening
    const resting = (db, s) => { const idle = keepWarmIdleMs(db); return idle > 0 && now() - Math.max(s.inputAt, s.openedAt) >= idle; };
    const watchDue = (s) => s.watched < WATCH_AT_MINUTES.length && !s.reading && now() - s.openedAt >= WATCH_AT_MINUTES[s.watched] * 60_000;
    const watch = (db, s) => {
        s.watched++;
        inLine(() => {
            if (watchLibraryDisk(db, { slowMs })) log(`[preload] ${s.handle}: read off a slow disk, the notifications offer loading it into memory`);
        }).catch((e) => console.error(`[preload] ${s.handle}: the look failed:`, e.message));
    };

    forEachOpenLibrary(preload);
    const offOpen = onLibraryOpen(preload);
    const timer = setInterval(() => forEachOpenLibrary((db) => {
        const s = libraries.get(db);
        if (!s) return;
        try {
            // half a tick early, so a tick a hair short of the minute still lands on it
            if (due(db, s, keepWarmMinutes(db) * 60_000 - tickMs / 2)) { if (!resting(db, s)) check(db, s); }
            else if (watchDue(s)) watch(db, s);
        } catch (e) { console.error(`[preload] ${s.handle}: the cache check failed:`, e.message); }
    }), tickMs);
    timer.unref?.();
    const onActivity = (db) => {
        const s = libraries.get(db);
        if (!s) return false;
        const back = now() - s.inputAt >= ACTIVITY_CHECK_MS;
        s.inputAt = now();
        if (!back || !due(db, s, ACTIVITY_CHECK_MS)) return false;
        check(db, s);
        return true;
    };
    _onActivity = onActivity;
    return () => {
        stopped = true;
        offOpen();
        clearInterval(timer);
        if (_onActivity === onActivity) _onActivity = null;
    };
}
