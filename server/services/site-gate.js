// The site gate: a site that said stop is not asked again until the time it named, whoever would send. Memory only.

import { emitChange, runWithRequest } from '../db/changes.js';
import { forEachOpenLibrary } from '../db/database.js';
import { readTextCapped } from '../lib/net-guard.js';

// a refusal that names no time
const UNTIMED_WAIT_MS = 60_000;
// no site is believed past this: a mistaken or hostile Retry-After never closes one for good
const LONGEST_WAIT_MS = 7 * 24 * 60 * 60 * 1000;
// the closings one account's requests may hold on a leg; past it the one ending soonest gives way, so a flood costs only its sender
const ACCOUNT_CLOSINGS_MAX = 50;
const BODY_HEAD_BYTES = 4096;
// a site's Retry-After is a number or a date or two; what a page reports is read no further than this
const RETRY_AFTER_CHARS = 256;
const REFUSAL_BODY_MAX_BYTES = 64 * 1024;
const HOST_RE = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(:\d{1,5})?$/;

// the server's own leg, every account's (a proxied request leaves from the one address): host -> { host, until, reason, since, by }
const _server = new Map();
// each account's direct leg (its pages' own requests): handle -> host -> { host, until, reason, since, by }
const _direct = new Map();

/** A host as the gate keys it (lowercase, its port kept, a root dot dropped), or null when it is no host name. */
export function gateHost(value) {
    const host = String(value ?? '').trim().toLowerCase().replace(/\.(?=:\d+$|$)/, '');
    return HOST_RE.test(host) ? host : null;
}

// ========================================
// THE SITES
// ========================================

// the sites this app asks, by provider id: the hosts that are each one's API
const SITES = {
    chub: ['api.chub.ai', 'gateway.chub.ai'],
    janitorai: ['janitorai.com'],
    jannyai: ['jannyai.com', 'search.jannyai.com'],
    chartavern: ['character-tavern.com'],
    pygmalion: ['server.pygmalion.chat'],
    wyvern: ['api.wyvern.chat'],
    datacat: ['datacat.run'],
    botbooru: ['botbooru.com'],
};
const _siteOfHost = new Map(Object.entries(SITES).flatMap(([id, hosts]) => hosts.map(host => [host, id])));

/** The site a host belongs to, by provider id; null for a host no site lists. */
function siteOf(host) {
    return _siteOfHost.get(host) ?? null;
}

// Retry-After is seconds or an HTTP date; a header sent twice arrives joined by commas, and the longest wait is the one kept
function waitOf(retryAfter, now) {
    const text = String(retryAfter ?? '').slice(0, RETRY_AFTER_CHARS).trim();
    const pieces = text.split(',').map(p => p.trim()).filter(Boolean);
    if (!pieces.length) return null;
    const seconds = (p) => /^\d+(\.\d+)?$/.test(p);
    if (pieces.every(seconds)) return Math.max(...pieces.map(Number)) * 1000;
    // one date, in whatever form the clock reads it
    const at = Date.parse(text);
    if (Number.isFinite(at)) return at - now;
    // sent twice: a date's own comma follows its day name, so a piece that is only a name joins the one after it
    const parts = [];
    for (const p of pieces) {
        if (parts.length && /^[A-Za-z]+$/.test(parts[parts.length - 1])) parts[parts.length - 1] += `, ${p}`;
        else parts.push(p);
    }
    // a date names a month: a bare number the clock would still take for one is no date here
    const waits = parts.map(p => (seconds(p) ? Number(p) * 1000 : /[A-Za-z]/.test(p) ? Date.parse(p) - now : NaN));
    return waits.every(Number.isFinite) ? Math.max(...waits) : null;
}

// Cloudflare's 1015 answers JSON to a JSON request, its seconds in retry_after
function bodyWaitOf(body) {
    const head = Buffer.isBuffer(body) ? body.subarray(0, BODY_HEAD_BYTES).toString('utf8') : String(body ?? '').slice(0, BODY_HEAD_BYTES);
    const seconds = head.match(/"retry_after"\s*:\s*(\d+)/);
    return seconds ? Number(seconds[1]) * 1000 : null;
}

/**
 * What an answer says of its site's patience: a 429 is a refusal, timed by its Retry-After, else its body, else a wait of ours.
 * @param {{ status: number, retryAfter?: string|null, body?: Buffer|string|null }} answer
 * @returns {{ until: number, reason: string, timed: boolean }|null} null for an answer that refuses nothing; timed: the site named the time
 */
export function readRefusal({ status, retryAfter = null, body = null }, now = Date.now()) {
    if (status !== 429) return null;
    const told = waitOf(retryAfter, now) ?? bodyWaitOf(body);
    const wait = Math.min(Math.max(told ?? UNTIMED_WAIT_MS, 1000), LONGEST_WAIT_MS);
    return { until: now + wait, reason: told === null ? 'rate limited, no time given' : 'rate limited', timed: told !== null };
}

function liveAt(leg, host, now) {
    const at = leg?.get(host);
    if (at && at.until <= now) { leg.delete(host); return null; }
    return at || null;
}

// one account's closings on a leg stay under their cap: the lapsed go first, then the ones ending soonest, never the one just made
function keepUnderCap(leg, by, now, made) {
    const mine = [...leg.values()].filter(c => c.by === by);
    for (const c of mine) if (c.until <= now) leg.delete(c.host);
    const live = mine.filter(c => c.until > now).sort((a, b) => a.until - b.until);
    const gone = live.filter(c => c.host !== made).slice(0, Math.max(0, live.length - ACCOUNT_CLOSINGS_MAX)).map(c => c.host);
    for (const host of gone) leg.delete(host);
    return gone;
}

// the closing a refusal leaves beside the one held: old news (its request left first) or one that names no time lengthens, never shortens
function closingAfter(had, refusal, { host, by, now, stale = false }) {
    // a fresh refusal that changes no time still marks when the site last said no, which is what ends a reader's try
    if (had && (stale || !refusal.timed) && had.until >= refusal.until) return stale ? had : { ...had, since: now };
    return { host, until: refusal.until, reason: refusal.reason, since: stale ? had.since : now, by };
}

// under no tab's name: another account's tab is never handed the asking tab's id as the record's origin
const tellEveryone = (host) => runWithRequest({ clientId: null }, () => forEachOpenLibrary((db) => emitChange(db, { entity: 'site', op: 'updated', ids: [host] })));

/** The closing that stops the server's own request to host; null while it is open. */
export function serverClosing(host, now = Date.now()) {
    return liveAt(_server, host, now);
}

/**
 * The server's own request to host was refused: closed for every account, every open library told.
 * @param {number} sentAt when that request left; an answer to one sent before a closing began can lengthen it, never shorten it
 * @param {string} by the account whose request it was
 */
export function closeServerLeg(host, refusal, sentAt, by, now = Date.now()) {
    const had = liveAt(_server, host, now);
    const closing = closingAfter(had, refusal, { host, by, now, stale: !!had && sentAt < had.since });
    _server.set(host, closing);
    for (const gone of keepUnderCap(_server, by, now, host)) tellEveryone(gone);
    if (closing !== had) tellEveryone(host);
    return closing;
}

/** The server's own request to host, sent at sentAt, was answered: open again, unless the closing began after it left. */
export function reopenServerLeg(host, sentAt) {
    const had = liveAt(_server, host, Date.now());
    if (!had || sentAt < had.since) return false;
    _server.delete(host);
    tellEveryone(host);
    return true;
}

/** Every closing this account meets: the server's, and its own direct ones; a host closed on both legs is listed twice. */
function siteStates(handle, now = Date.now()) {
    const out = [];
    for (const [leg, name] of [[_server, 'server'], [_direct.get(handle), 'direct']]) {
        for (const host of [...(leg?.keys() || [])]) {
            const at = liveAt(leg, host, now);
            if (at) out.push({ host, leg: name, until: at.until, reason: at.reason, since: at.since });
        }
    }
    return out.sort((a, b) => a.host.localeCompare(b.host) || a.leg.localeCompare(b.leg));
}

/** The closed answer given in a site's place, as { headers, body }: the time left in Retry-After, its end in X-CL-Site-Closed, its host in X-CL-Site-Host. */
export const closedAnswer = (closing, now = Date.now()) => ({
    headers: { 'Retry-After': String(Math.max(1, Math.ceil((closing.until - now) / 1000))), 'X-CL-Site-Closed': String(closing.until), 'X-CL-Site-Host': closing.host },
    body: { error: `${closing.host} asked for no more requests until ${new Date(closing.until).toISOString()}`, site: closing.host, closedUntil: closing.until, reason: closing.reason },
});

/** The closed answer the server gives in a site's place: a 429. */
export function answerClosed(res, closing, now = Date.now()) {
    const { headers, body } = closedAnswer(closing, now);
    res.status(429).set(headers).json(body);
}

// ========================================
// THE SERVER'S DOOR
// ========================================

// the reader's ask to try: for a few seconds that account's requests go out though their site is closed
const TRY_WINDOW_MS = 10_000;
// handle -> when its reader last asked to try
const _tryFrom = new Map();
// a closing this account is trying past: one that stood before it asked; a refusal met since, in the same instant even, stands
const tryingPast = (by, closing, now) => closing.since < (_tryFrom.get(by) ?? -Infinity) && now - _tryFrom.get(by) < TRY_WINDOW_MS;

/**
 * Whether a request this server is about to send to host may leave: not while the site stands closed, unless it is a try.
 * @param {string} host as gateHost gives it
 * @param {{ by?: string|null, evenIfClosed?: boolean }} [who] the asking account's handle (for its try); evenIfClosed is a try the request itself carries
 * @returns {{ go: true, tried: boolean }|{ go: false, closing: object }} tried: it goes out past a closing
 */
export function serverMayAsk(host, { by = null, evenIfClosed = false } = {}) {
    const now = Date.now();
    const closing = liveAt(_server, host, now);
    if (!closing) return { go: true, tried: false };
    if (evenIfClosed || tryingPast(by, closing, now)) return { go: true, tried: true };
    return { go: false, closing };
}

/**
 * What the site answered a request this server sent it: a 429 closes it for every account; a good answer to a try opens it.
 * @param {{ status: number, retryAfter?: string|null, body?: string|null }} answer
 * @param {{ sentAt: number, by?: string|null, tried?: boolean }} sent
 */
export function serverAnswered(host, answer, { sentAt, by = null, tried = false }) {
    const refusal = readRefusal(answer);
    if (refusal) closeServerLeg(host, refusal, sentAt, by);
    else if (tried) reopenServerLeg(host, sentAt);
}

/**
 * The door for a request this server sends a listed site: a closed site is answered for, and a refusal closes it.
 * @param {URL|string} url
 * @param {object} [init] fetch init
 * @param {{ req?: object, send?: (url: URL|string, init: object) => Promise<Response> }} [who] the request being served (its account, for its try), and the fetch to send with
 * @returns {Promise<Response>} the site's answer, or a 429 in its place (X-CL-Site-Closed)
 */
export async function askSite(url, init = {}, { req = null, send = fetch } = {}) {
    const host = gateHost(new URL(String(url)).host);
    if (!host || !siteOf(host)) return send(url, init);
    const by = req?.userHandle ?? null;
    const may = serverMayAsk(host, { by });
    if (!may.go) {
        const { headers, body } = closedAnswer(may.closing);
        return new Response(JSON.stringify(body), { status: 429, headers: { 'Content-Type': 'application/json', ...headers } });
    }
    const sentAt = Date.now();
    const response = await send(url, init);
    // a refusal's body may name the wait; one too long to be that is not read
    const body = response.status === 429 ? await readTextCapped(response.clone(), REFUSAL_BODY_MAX_BYTES).catch(() => null) : null;
    serverAnswered(host, { status: response.status, retryAfter: response.headers.get('retry-after'), body }, { sentAt, by, tried: may.tried });
    return response;
}

export function registerSiteGateRoutes(router) {
    router.get('/sites', (req, res) => {
        // listed: each site's API hosts, which is how a page reads the site of a host that stopped a request
        res.json({ now: Date.now(), sites: siteStates(req.userHandle), listed: Object.entries(SITES).map(([site, hosts]) => ({ site, hosts })) });
    });

    // the reader asked to try: this account's requests go out past the closings that stand now, for a few seconds
    router.post('/sites/try', (req, res) => {
        _tryFrom.set(req.userHandle, Date.now());
        res.json({ ok: true, forMs: TRY_WINDOW_MS });
    });

    // a page's own request was refused: the answer as the page read it, judged here by the one reader
    router.post('/sites/refused', (req, res) => {
        const host = gateHost(req.body?.host);
        if (!host) return res.status(400).json({ error: 'host must be a host name, with its port when it has one' });
        const now = Date.now();
        const refusal = readRefusal({
            status: Number(req.body?.status),
            retryAfter: typeof req.body?.retryAfter === 'string' ? req.body.retryAfter : null,
            body: typeof req.body?.body === 'string' ? req.body.body : null,
        }, now);
        if (!refusal) return res.status(400).json({ error: 'that answer refuses nothing: a refusal is a 429' });
        const leg = _direct.get(req.userHandle) || _direct.set(req.userHandle, new Map()).get(req.userHandle);
        const had = liveAt(leg, host, now);
        // a page's refusals cannot be put in order (its clock is its own), so one only ever lengthens the closing held
        const closing = closingAfter(had, refusal, { host, by: req.userHandle, now, stale: !!had });
        leg.set(host, closing);
        for (const gone of keepUnderCap(leg, req.userHandle, now, host)) emitChange(req.db, { entity: 'site', op: 'updated', ids: [gone] });
        if (closing !== had) emitChange(req.db, { entity: 'site', op: 'updated', ids: [host] });
        res.json({ ok: true, site: siteStates(req.userHandle, now).find(s => s.host === host && s.leg === 'direct') || null });
    });

    // a page's own request was answered again
    router.post('/sites/answered', (req, res) => {
        const host = gateHost(req.body?.host);
        if (!host) return res.status(400).json({ error: 'host must be a host name, with its port when it has one' });
        const reopened = !!_direct.get(req.userHandle)?.delete(host);
        if (reopened) emitChange(req.db, { entity: 'site', op: 'updated', ids: [host] });
        res.json({ ok: true, reopened });
    });
}
