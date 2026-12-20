// The janitorai page, driven: in-page fetch, session cookie, composer, and the generateAlpha capture; no route or recovery policy here
import { randomUUID } from 'node:crypto';
import { CDP_NAV_TIMEOUT, PAGE_TEXT_CAPPED } from '../lib/cdp.js';
import { PARSE_MAX_BYTES } from '../lib/net-guard.js';
import { serverMayAsk, closedAnswer, serverAnswered } from './site-gate.js';

// one second per try, generous: the composer is disabled while janitorai generates, and a follow-up turn can land mid-answer
const COMPOSER_WAIT_TRIES = 120;
export const JANITORAI_ORIGIN = 'https://janitorai.com';
const JANITORAI_HOST = new URL(JANITORAI_ORIGIN).host;
export const JANITORAI_UUID_RE = /^[a-f0-9-]{36}$/i;
// what a run says when its first read is refused: nothing on the account was touched yet
export const JANITORAI_ASKS_FEWER = 'JanitorAI is asking for fewer requests right now, so nothing was changed. Try again later.';

/** Build an in-page fetch against janitorai, as an expression string for Runtime.evaluate. */
export function janitoraiCall(method, path, body, token) {
    const headers = { Accept: 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body) headers['Content-Type'] = 'application/json';
    const init = {
        method,
        credentials: 'include',
        headers,
        ...(body ? { body: JSON.stringify(body) } : {}),
    };
    return `(async () => {
        const r = await fetch(${JSON.stringify(path)}, ${JSON.stringify(init)});
        const t = await ${PAGE_TEXT_CAPPED}(r, ${PARSE_MAX_BYTES});
        const retryAfter = r.headers.get('retry-after');
        if (t === null) return { status: r.status, data: null, text: 'the answer passed ${PARSE_MAX_BYTES} bytes', retryAfter };
        let d = null; try { d = JSON.parse(t); } catch { /* not JSON: the text rides instead */ }
        return { status: r.status, data: d, text: d ? null : t.slice(0, 400), retryAfter };
    })()`;
}

/**
 * The page's calls to janitorai's API; a call the closed site would get is answered as the site's own 429 would.
 * @param {{ by?: string }|null} who the asking account, for its try
 * @returns {(method: string, path: string, body: object|null, token: string, how?: { undo?: boolean }) => Promise<{ status: number, data: any, text: string|null }>} undo: a call that puts the account back, sent though the site is closed
 */
export function janitoraiAsker(page, who) {
    const by = who?.by ?? null;
    return async (method, path, body, token, { undo = false } = {}) => {
        // a call that puts the account back is sent whatever the site said: an account left changed is the worse outcome
        const may = serverMayAsk(JANITORAI_HOST, { by, evenIfClosed: undo });
        if (!may.go) return { status: 429, data: closedAnswer(may.closing).body, text: null };
        const sentAt = Date.now();
        const out = await page.evaluate(janitoraiCall(method, path, body, token));
        const refusal = out?.status === 429 ? (out.text ?? JSON.stringify(out.data)) : null;
        // a call that puts the account back never opens the site by going through: only a reader's try does
        serverAnswered(JANITORAI_HOST, { status: out?.status, retryAfter: out?.retryAfter ?? null, body: refusal }, { sentAt, by, tried: may.tried && !undo });
        return out;
    };
}

// ---- the site's queue ("You're in line"): a page of its own that reloads itself every 20 seconds until the visitor is let in ----

// how long a job waits in the site's line before it gives up; the client's own wait for the job is this much longer
export const JANITORAI_QUEUE_HOLD_MS = 30 * 60 * 1000;
const QUEUE_LOOK_MS = 5000;
// a look can land on the page's own reload; this many in a row is a dead page
const QUEUE_LOOK_MISSES = 12;

// the queue page by its title or description (the older one by its title), and the wait it prints
const QUEUE_LOOK = `(() => {
    const title = document.title || '';
    const about = document.querySelector('meta[name="description"]')?.content || '';
    const queued = (/please wait/i.test(title) && /janitor/i.test(title)) || /managing traffic/i.test(about) || /waiting room/i.test(title);
    if (!queued) return { queued: false, minutes: null };
    const said = /estimated wait:\\s*(\\d+)\\s*minute/i.exec(document.body?.innerText || '');
    return { queued: true, minutes: said ? Number(said[1]) : null };
})()`;

/**
 * Stay on the page while the site keeps visitors in its queue; the page's own reloads keep the place in line.
 * @param {{ onWait?: (wait: {minutes: number|null, since: number}|null) => void, stop?: () => boolean }} [how] onWait: told at each look, null once through; stop: the caller left
 * @returns {Promise<number>} how long it held, in ms (0 when there was no queue)
 */
export async function waitOutJanitoraiQueue(page, { onWait = null, stop = null } = {}) {
    const since = Date.now();
    let held = false;
    let misses = 0;
    for (;;) {
        let look = null, read = false;
        try { look = await page.evaluate(QUEUE_LOOK); read = true; misses = 0; }
        catch (e) { if (++misses > QUEUE_LOOK_MISSES) throw e; }
        // only a page that says it is the queue holds the job: any other answer, an empty one too, lets it run
        if (read && !look?.queued) {
            if (held) onWait?.(null);
            return held ? Date.now() - since : 0;
        }
        if (read) {
            held = true;
            onWait?.({ minutes: look.minutes ?? null, since });
        }
        if (stop?.()) throw Object.assign(new Error('The request left while JanitorAI held visitors in its queue'), { abandoned: true });
        if (Date.now() - since > JANITORAI_QUEUE_HOLD_MS) {
            onWait?.(null);
            throw new Error(`JanitorAI kept visitors in its queue for ${Math.round(JANITORAI_QUEUE_HOLD_MS / 60000)} minutes, so this was not run. Try again later.`);
        }
        await new Promise(r => setTimeout(r, QUEUE_LOOK_MS));
    }
}

// supabase names the session sb-<first label of its auth host>-auth-token, so a move of the auth host renames it
export const JANITORAI_COOKIE = 'sb-mcmzxtzommpnxkynddbo-auth-token';
const JANITORAI_COOKIE_LEGACY = 'sb-auth-auth-token';
// the code verifiers on the same stem end in -code-verifier, so the anchored end keeps them out
const SESSION_COOKIE_RE = /^(sb-[a-z0-9][a-z0-9-]*-auth-token)(?:\.\d+)?$/;
// supabase splits a session past ~4KB into .0, .1 ... and drops the unsuffixed name; whether it splits depends on the JWT
const JANITORAI_COOKIE_CHUNK_LIMIT = 3180;
// a session under a name this server never wrote is the site's own, so it is the name written from then on
let siteCookieName = '';

/** A supabase session cookie of any name, whole or one chunk; never the PKCE verifiers that share the prefix. */
export function isJanitoraiSessionCookie(name) {
    return SESSION_COOKIE_RE.test(name);
}

/** The name a session is written under: the site's own once a read has seen it, else the known one. */
export function janitoraiCookieName() {
    return siteCookieName || JANITORAI_COOKIE;
}

/** Join one name's session cookie back together, chunked or not. '' when absent. */
function readCookieNamed(cookies, base) {
    const whole = cookies.find(c => c.name === base)?.value;
    if (whole) return whole;
    const chunks = cookies
        .map(c => ({ n: Number(new RegExp(`^${base}\\.(\\d+)$`).exec(c.name)?.[1]), value: c.value }))
        .filter(c => Number.isInteger(c.n))
        .sort((a, b) => a.n - b.n);
    // a gap means a chunk expired; a partial join decodes to garbage, so the session reads as absent
    if (!chunks.length || chunks.some((c, i) => c.n !== i)) return '';
    return chunks.map(c => c.value).join('');
}

function decodeSession(raw) {
    try {
        const dec = decodeURIComponent(raw);
        return JSON.parse(dec.startsWith('base64-') ? Buffer.from(dec.slice(7), 'base64').toString('utf8') : dec);
    } catch {
        return null;
    }
}

/** The session in janitorai's supabase cookie: tokens and user id, '' each when absent; a name we never wrote counts only holding a session. */
export function readJanitoraiToken(cookies) {
    const ours = [...new Set([janitoraiCookieName(), JANITORAI_COOKIE, JANITORAI_COOKIE_LEGACY])];
    const theirs = [...new Set(cookies.map(c => SESSION_COOKIE_RE.exec(c.name)?.[1]).filter(b => b && !ours.includes(b)))].sort();
    let unreadable = '';
    for (const base of [...theirs, ...ours]) {
        const raw = readCookieNamed(cookies, base);
        if (!raw) continue;
        const session = decodeSession(raw);
        if (session?.access_token) {
            if (theirs.includes(base)) siteCookieName = base;
            return { token: session.access_token, cookie: raw, refreshToken: session.refresh_token || '', userId: session.user?.id || '', name: base };
        }
        if (!unreadable && ours.includes(base)) unreadable = raw;
    }
    return { token: '', cookie: unreadable, refreshToken: '', userId: '' };
}

/**
 * Why a sign-in left no session: the page's words, an unpassed human check, a left login page (a storage change), else the page.
 * @param {{ path?: string, title?: string, message?: string, turnstile?: 'passed'|'pending'|'none' }|null} state the page after the submit
 * @param {string[]} newCookies the cookie names the sign-in added (names only, never values)
 */
export function janitoraiNoSessionReason(state, newCookies = []) {
    if (state?.message) return `Login did not produce a session. JanitorAI said: "${state.message}".`;
    // the form holds its submit until Cloudflare's widget hands it a token, so an empty one means the sign-in never went out
    if (state?.turnstile === 'pending' && (!state.path || /^\/login\b/.test(state.path))) {
        return 'Cloudflare\'s "Verify you are human" check on the JanitorAI sign-in form did not pass, so the sign-in was never sent. Paste a session token below instead (on a phone, the usual way in). Elsewhere it is most often a VPN or proxy: switch it off and sign in again.';
    }
    if (state?.path && !/^\/login\b/.test(state.path)) {
        const added = newCookies.length ? ` Cookies it added: ${newCookies.slice(0, 8).join(', ')}.` : '';
        return `The sign-in seems to have gone through (JanitorAI left the login page for "${state.title || state.path}"), but no session cookie was found: JanitorAI may have changed how it stores the session.${added} Please report this, and paste a session token below meanwhile.`;
    }
    return `Login did not produce a session.${state?.title ? ` The page was "${state.title}".` : ''}`;
}

/** A janitorai access token's claims (sub, exp, email ...), or null. */
export function janitoraiClaims(token) {
    try { return JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8')); } catch { return null; }
}

/**
 * Whether the browser's session needs writing before a chat opens: none, one without a user, or another account's.
 * @param {{ token: string, userId: string }} browser readJanitoraiToken's answer for the browser's cookies
 */
export function janitoraiSessionNeedsPush(browser, clientToken) {
    const want = clientToken || browser.token;
    if (!want) return false;
    if (!browser.token || !browser.userId) return true;
    return janitoraiClaims(want)?.sub !== janitoraiClaims(browser.token)?.sub;
}

/**
 * Put the session into the hosted browser: the chat page renders no composer for a signed-out browser.
 */
export async function injectJanitoraiSession(page, accessToken, refreshToken) {
    if (!accessToken) return false;
    const claims = janitoraiClaims(accessToken) || {};
    const expiresAt = claims.exp || Math.floor(Date.now() / 1000) + 3600;

    const session = {
        access_token: accessToken,
        token_type: 'bearer',
        expires_in: Math.max(60, expiresAt - Math.floor(Date.now() / 1000)),
        expires_at: expiresAt,
        refresh_token: refreshToken || '',
        // the user supabase writes beside the tokens, off the token's own claims: the chat page reads signed-in from it
        user: {
            id: claims.sub || '', aud: claims.aud || 'authenticated', role: claims.role || 'authenticated',
            email: claims.email || '', phone: claims.phone || '', app_metadata: claims.app_metadata || {},
            user_metadata: claims.user_metadata || {}, is_anonymous: !!claims.is_anonymous,
        },
    };
    const value = 'base64-' + Buffer.from(JSON.stringify(session), 'utf8').toString('base64');

    // supabase's own shape: one cookie when it fits, else numbered chunks; an oversized cookie is dropped (reads signed out)
    const name = janitoraiCookieName();
    const parts = [];
    if (value.length <= JANITORAI_COOKIE_CHUNK_LIMIT) {
        parts.push([name, value]);
    } else {
        for (let i = 0, n = 0; i < value.length; i += JANITORAI_COOKIE_CHUNK_LIMIT, n++) {
            parts.push([`${name}.${n}`, value.slice(i, i + JANITORAI_COOKIE_CHUNK_LIMIT)]);
        }
    }

    try {
        // Stale cookies from the other shape or another name would otherwise win the read and pin a dead session.
        let held = [];
        try { held = (await page.cookies([JANITORAI_ORIGIN])).map(c => c.name).filter(isJanitoraiSessionCookie); } catch { /* the known names are still cleared */ }
        const known = [JANITORAI_COOKIE, JANITORAI_COOKIE_LEGACY, name].flatMap(base => [base, ...Array.from({ length: 8 }, (_, i) => `${base}.${i}`)]);
        for (const stale of new Set([...held, ...known])) {
            try { await page.send('Network.deleteCookies', { name: stale, domain: 'janitorai.com', path: '/' }); } catch { /* a dead page fails the setCookie below */ }
        }
        for (const [name, chunk] of parts) {
            await page.send('Network.setCookie', {
                name,
                value: chunk,
                domain: 'janitorai.com',
                path: '/',
                secure: false,
                httpOnly: false,
                sameSite: 'Lax',
                expires: expiresAt,
            });
        }
        return true;
    } catch {
        return false;
    }
}

/**
 * Swap the names janitorai baked in back to {{user}} (our sentinel persona) and {{char}}; names under 3 chars would match everywhere.
 */
export function restoreJanitoraiMacros(text, { userSentinel, detail }) {
    let out = String(text || '');
    const swap = (needle, macro) => {
        const n = String(needle || '').trim();
        if (n.length < 3) return;
        out = out.split(n).join(macro);
    };
    swap(userSentinel, '{{user}}');
    // chat_name is the in-chat display name, name is the full listing title; both appear.
    swap(detail?.chat_name, '{{char}}');
    if (detail?.name !== detail?.chat_name) swap(detail?.name, '{{char}}');
    return out;
}

/** Hex token of `bytes` bytes, for values that only have to be unique and opaque. */
export function randomHex(bytes) {
    let out = '';
    while (out.length < bytes * 2) out += randomUUID().replace(/-/g, '');
    return out.slice(0, bytes * 2);
}

/**
 * Put back a profile name a run seeded with its sentinel; answers the reader's warning when it could not, else ''.
 * @param {{name: string, profile: string}} profileRestore - the PATCH body that undoes the seed
 */
export async function undoProfileSeed(ask, profileRestore, token, sentinel, step) {
    const undone = await ask('PATCH', '/hampter/profiles/mine', profileRestore, token, { undo: true }).catch(() => null);
    step(`profile restore HTTP ${undone?.status ?? 'failed'}`);
    if (undone && undone.status < 400) return '';
    console.warn(`[provider-services] COULD NOT RESTORE the profile name (HTTP ${undone?.status ?? 'failed'}); the account is left named with the run's sentinel`);
    return `Your JanitorAI profile name could not be put back, so it may still read ${sentinel}. Clear it in your profile on janitorai.com.`;
}

/**
 * Delete what a run made on the account, in order; answers the reader's warning naming what stayed, else ''.
 * @param {Array<[string, string]>} made - [noun, path] pairs, eg. ['chat', '/hampter/chats/{id}']
 */
export async function removeRunLeftovers(ask, made, token, step) {
    const stayed = [];
    for (const [noun, path] of made) {
        const r = await ask('DELETE', path, null, token, { undo: true }).catch(() => null);
        step(`delete ${noun} HTTP ${r?.status ?? 'failed'}`);
        // already gone is removed
        if (!r || (r.status >= 400 && r.status !== 404)) stayed.push(noun);
    }
    if (!stayed.length) return '';
    const list = stayed.length === 1 ? stayed[0] : `${stayed.slice(0, -1).join(', ')} and ${stayed.at(-1)}`;
    return `The temporary ${list} made on your JanitorAI account could not be removed. Delete ${stayed.length === 1 ? 'it' : 'them'} on janitorai.com.`;
}

/** A restore that failed rides back to the reader: on the result, or on the error the run ends with (its message too, unless cancelled). */
export function carryRestoreWarnings(warnings, result, failure) {
    if (!warnings.length) return;
    const warning = warnings.join(' ');
    if (result) result.restoreWarning = warning;
    else if (failure) {
        // held apart too: a cancel's answer goes to a caller that hung up, which reads it off the run's last state
        failure.restoreWarning = warning;
        if (!failure.cancelled) failure.message = `${failure.message} ${warning}`;
    }
}

// Detected per response, never assumed: patching a name this deployment doesnt use would leave
// the selection pointing at the preset we then delete.
const SELECTED_PRESET_KEYS = ['selected_proxy_config_id', 'selected_proxy_id'];

function resolveSelectedPresetKey(data) {
    for (const scope of [data?.settings, data?.legacy_config, data]) {
        if (!scope || typeof scope !== 'object') continue;
        for (const key of SELECTED_PRESET_KEYS) {
            if (key in scope) return { key, value: scope[key] ?? null };
        }
    }
    return { key: null, value: null };
}

// An empty legacy_config is truthy, so a first-truthy pick hides the scope that really holds it.
export function resolveSettingsSource(data) {
    for (const scope of [data?.settings, data?.legacy_config, data]) {
        if (!scope || typeof scope !== 'object') continue;
        const value = scope.api || scope.source;
        if (value) return String(value);
    }
    return '';
}

/** The generation block, walked like the source above rather than off a first-truthy scope. */
function resolveGenerationSettings(data) {
    for (const scope of [data?.settings, data?.legacy_config, data]) {
        if (!scope || typeof scope !== 'object') continue;
        const gen = scope.generation_settings;
        if (gen && typeof gen === 'object') return gen;
    }
    return null;
}

/**
 * The shape only our own switch writes (proxy source, unbounded context): a run that died mid-switch left it.
 */
function looksLikeLeftoverSwitch(data) {
    return resolveSettingsSource(data) === 'proxy' && resolveGenerationSettings(data)?.context_length === 0;
}

/**
 * Why janitorai wont let this account send a message, or '': proxy with nothing selected disables the composer.
 */
export function unusableSourceReason(data) {
    if (resolveSettingsSource(data) !== 'proxy') return '';
    if (resolveSelectedPresetKey(data).value) return '';
    return looksLikeLeftoverSwitch(data)
        ? 'This JanitorAI account is set to a proxy that is no longer selected, which is what an interrupted definition extraction leaves behind, so janitorai will not let a chat send. Open your API settings on janitorai.com, pick the JanitorAI model, then try again.'
        : 'This JanitorAI account is set to use a proxy but has none selected, so janitorai will not let a chat send. Open your API settings on janitorai.com, pick the JanitorAI model (or select your proxy), then try again.';
}

/** Flatten an unexpected janitorai answer body into one short line for the error toast. */
function promptErrorSnippet(body) {
    // no tag reaches past the next "<" and an unclosed block runs to the end, so a body of unclosed tags is read once
    const flat = String(body || '').replace(/<(style|script)\b[^<>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, ' ').replace(/<[^<>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    return flat ? flat.slice(0, 200) : 'the response was empty';
}

/** ": <what janitorai said>" for a refused call (4xx or 5xx), else '': a good answer's body can hold the character. */
export function janitoraiSaid(out) {
    if (!(out?.status >= 400)) return '';
    const said = out.text || (out.data != null ? JSON.stringify(out.data) : '');
    return said.trim() ? `: ${promptErrorSnippet(said)}` : '';
}

/**
 * Type text into the chat composer and send it; the capture and the recovery share it so they cant drift.
 * @param {Function} step - progress logger from the caller
 */
export async function sendChatMessage(page, text, step) {
    // several textareas exist (notes, drawers), so the composer is found by placeholder, then the Send control's scope, never by order
    const findComposer = `
        (() => {
            const shown = (el) => !!el && el.getClientRects().length > 0 && !el.disabled && !el.readOnly;
            const buttons = [...document.querySelectorAll('button')].filter(b => !b.disabled);
            // janitorai puts the label in the text, not the aria-label.
            const named = (b) => ((b.getAttribute('aria-label') || '') + ' ' + (b.textContent || '')).trim();
            const send = buttons.find(b => /^send$/i.test(named(b)))
                || buttons.reverse().find(b => /send/i.test(named(b)));
            const scope = send && (send.closest('form') || send.parentElement?.parentElement);
            // The placeholder identifies the composer; document order does not, since
            // other visible textareas exist and their order isnt stable.
            const areas = [...document.querySelectorAll('textarea')].filter(shown);
            const ta = areas.find(t => /enter to send|type a message/i.test(t.placeholder || ''))
                || (scope ? [...scope.querySelectorAll('textarea')].find(shown) : null)
                || areas[0] || null;
            return { ta, send };
        })()`;

    // a cold page outlasts any fixed sleep; the long wait covers the turn after a cut, while janitorai is still generating
    let hasComposer = false;
    for (let i = 0; i < COMPOSER_WAIT_TRIES && !hasComposer; i++) {
        await new Promise(r => setTimeout(r, 1000));
        hasComposer = await page.evaluate(`(() => !!${findComposer}.ta)()`).catch(() => false);
    }
    step(`composer ${hasComposer ? 'ready' : 'MISSING'}`);
    if (!hasComposer) {
        // Which page we ended on, and what message boxes it offered.
        const shape = await page.evaluate(`
            (() => JSON.stringify({
                url: location.pathname,
                title: document.title.slice(0, 40),
                textareas: [...document.querySelectorAll('textarea')].map(t => ({
                    ph: (t.placeholder || '').slice(0, 20),
                    shown: t.getClientRects().length > 0,
                    disabled: t.disabled, ro: t.readOnly,
                })),
            }))()`).catch(() => 'unreadable');
        throw new Error(`The chat page never rendered a message box (${shape}).`);
    }

    // in "press button to send" mode Enter only inserts a linebreak, so click Send and keep Enter as the fallback
    const fill = await page.evaluate(`
        (() => {
            const found = ${findComposer};
            const ta = found.ta;
            if (!ta) return { ok: false, why: 'no composer' };
            // Tagged so later checks read THIS box, not whichever textarea comes first.
            ta.setAttribute('data-cl-composer', '1');
            const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
            setter.call(ta, ${JSON.stringify(text)});
            ta.dispatchEvent(new Event('input', { bubbles: true }));
            ta.focus();
            const btn = found.send;
            if (btn) btn.click();
            return {
                ok: true, clicked: !!btn,
                placeholder: (ta.placeholder || '').slice(0, 24),
                label: btn ? (btn.getAttribute('aria-label') || btn.textContent || '').trim().slice(0, 24) : '',
            };
        })()`);
    step(`fill ok=${!!fill?.ok} composer="${fill?.placeholder ?? ''}" `
        + `clicked=${fill?.clicked ? fill.label || 'unlabelled' : 'no button'}`);
    if (!fill?.ok) throw new Error(`Could not send the chat message (${fill?.why || 'unknown'})`);

    // The box clears on send, so text still sitting there means it didnt go out.
    const composerEmpty = async () => {
        for (let i = 0; i < 3; i++) {
            await new Promise(r => setTimeout(r, 700));
            const still = await page.evaluate(
                '(() => { const t = document.querySelector("textarea[data-cl-composer]"); return !t || !t.value.trim(); })()'
            ).catch(() => false);
            if (still) return true;
        }
        return false;
    };

    let cleared = await composerEmpty();
    step(`after click composerEmpty=${cleared}`);
    if (!cleared) {
        step('falling back to a real Enter keypress');
        for (const type of ['keyDown', 'keyUp']) {
            await page.send('Input.dispatchKeyEvent', {
                type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13,
                nativeVirtualKeyCode: 13, ...(type === 'keyDown' ? { text: '\r' } : {}),
            }).catch(() => { /* the composer check below says whether it went */ });
        }
        cleared = await composerEmpty();
        step(`after Enter composerEmpty=${cleared}`);
        if (!cleared) {
            // Otherwise a swallowed send looks exactly like a model that never answered.
            const shape = await page.evaluate(`
                (() => {
                    const ta = document.querySelector('textarea[data-cl-composer]');
                    const form = ta && (ta.closest('form') || ta.parentElement?.parentElement) || document.body;
                    return JSON.stringify({
                        textareas: [...document.querySelectorAll('textarea')].map(t => ({
                            ph: (t.placeholder || '').slice(0, 20),
                            shown: t.getClientRects().length > 0,
                            chosen: t.hasAttribute('data-cl-composer'),
                            value: (t.value || '').slice(0, 12),
                            disabled: t.disabled, ro: t.readOnly,
                        })),
                        clicked: ${fill.clicked ? 'true' : 'false'},
                        buttons: [...form.querySelectorAll('button')].slice(0, 8).map(b => ({
                            label: (b.getAttribute('aria-label') || b.textContent || '').trim().slice(0, 24),
                            disabled: b.disabled, svg: !!b.querySelector('svg'),
                        })),
                    });
                })()`).catch(() => 'unreadable');
            throw new Error(`The chat message would not send (${shape}).`);
        }
    }
}

// the generateAlpha reply comes over HTTP SSE or a websocket; the capture and the recovery both parse it
export function isAlphaDoneFrame(payload) {
    try { return JSON.parse(payload)?.type === 'done'; } catch { return false; }
}

// Two live transports: SSE `data:` lines, or ws frames wrapping the same JSON as a STRING in .data.
export function parseGenerateAlpha(stream) {
    let out = '';
    for (const line of String(stream || '').split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const sse = /^data:\s*(.+)$/.exec(trimmed);
        let payload = sse ? sse[1] : null;
        if (payload === '[DONE]') continue;
        if (!payload) {
            try {
                const env = JSON.parse(trimmed);
                if (env?.type !== 'chunk' || typeof env.data !== 'string') continue;
                payload = env.data;
            } catch { continue; /* keep-alive or partial line */ }
        }
        try { out += JSON.parse(payload)?.choices?.[0]?.delta?.content || ''; } catch { /* partial line */ }
    }
    return out;
}

/**
 * The generateAlpha capture; every account mutation is undone in the finally. The persona is a random sentinel that round-trips to {{user}}.
 */
export async function extractHiddenDefinition(page, ask, token, detail) {
    // Rare and user-driven, so it narrates itself. Shapes only, never the token or the definition.
    const started = Date.now();
    const step = (msg) => console.log(`[provider-services] extract +${((Date.now() - started) / 1000).toFixed(1)}s ${msg}`);
    step(`begin character=${detail?.id || 'unknown'} token=${token ? 'yes' : 'no'}`);

    const snapshot = await ask('GET', '/hampter/api-settings', null, token);
    step(`settings HTTP ${snapshot.status} materialized=${snapshot.data?.materialized ?? 'absent'} `
        + `source=${resolveSettingsSource(snapshot.data) || 'none'} `
        + `scopes=${JSON.stringify({ settings: snapshot.data?.settings === null ? null : Object.keys(snapshot.data?.settings || {}).length, legacy: Object.keys(snapshot.data?.legacy_config || {}).length, presets: (snapshot.data?.proxy_configs || []).length })}`);
    if (snapshot.status === 429) throw new Error(JANITORAI_ASKS_FEWER);
    // walked, not the first truthy scope: an empty legacy_config is truthy and hid the real settings
    const prevGeneration = resolveGenerationSettings(snapshot.data);
    // Never hand a leftover switch back to the account as though the reader had chosen it.
    const leftover = looksLikeLeftoverSwitch(snapshot.data);
    if (leftover) step('snapshot is a leftover switch (proxy + context_length 0); restoring to janitor instead of replaying it');
    const prevSource = leftover ? 'janitor' : (resolveSettingsSource(snapshot.data) || 'janitor');
    const selected = resolveSelectedPresetKey(snapshot.data);
    // The set falls back to the canonical key, so restore must clear that one or our selection
    // outlives the preset we delete.
    const presetKey = selected.key || SELECTED_PRESET_KEYS[0];

    // never override a context length we cant put back, unless the account was never configured (materialized:false)
    const neverConfigured = snapshot.data?.materialized === false;
    const restoreGeneration = leftover
        ? { ...(prevGeneration || {}), context_length: 4096 }
        : (typeof prevGeneration?.context_length === 'number'
            ? prevGeneration
            : (neverConfigured ? { ...(prevGeneration || {}), context_length: 4096 } : null));
    if (!restoreGeneration) {
        step('abort: no readable context_length and the account is not flagged never-configured');
        throw new Error('Could not read your JanitorAI generation settings, so nothing was changed. Open your API settings on janitorai.com in any browser signed in to this account, save them once, then try again.');
    }
    step(`plan neverConfigured=${neverConfigured} prevSource=${prevSource} presetKey=${presetKey} `
        + `restoreCtx=${restoreGeneration.context_length}`);

    // No fixed affix, so a persona left behind by a failed run reads as noise rather than a marker.
    const userSentinel = randomHex(12).toUpperCase();
    let proxyId = null;
    let personaId = null;
    let chatId = null;
    let profileRestore = null;
    let result = null;
    let failure = null;
    try {
        // a fresh account's first chat raises a profile modal that eats the message; seeding the name (a sentinel) stops it
        const profile = await ask('GET', '/hampter/profiles/mine', null, token);
        const priorName = typeof profile.data?.name === 'string' ? profile.data.name : '';
        const priorAppearance = typeof profile.data?.profile === 'string' ? profile.data.profile : '';
        step(`profile HTTP ${profile.status} defaultPersona=${priorName ? 'set' : 'EMPTY'}`);
        if (profile.status < 400 && !priorName.trim()) {
            const set = await ask('PATCH', '/hampter/profiles/mine', {
                name: userSentinel, profile: priorAppearance || '',
            }, token);
            step(`profile seed HTTP ${set.status}`);
            if (set.status < 400) profileRestore = { name: priorName, profile: priorAppearance };
        }
        const persona = await ask('POST', '/hampter/personas', {
            appearance: '', avatar: '', groupId: null, name: userSentinel, pronouns: null,
        }, token);
        personaId = persona.data?.id || null;
        step(`persona HTTP ${persona.status} id=${personaId || 'none'}`);

        // Ephemeral range: nothing listens there by convention, so this cant reach a local
        // model server the user is running on a well-known port.
        const deadPort = 49152 + Math.floor(Math.random() * 16384);
        const created = await ask('POST', '/hampter/api-settings/proxy-configs', {
            // Rejected server-side once used, so it cannot be a constant.
            client_id: randomUUID(),
            name: randomHex(8),
            model: 'gpt-4-turbo',
            api_url: `http://127.0.0.1:${deadPort}/v1/chat/completions`,
            // Only has to be non-blank; the request is never meant to arrive anywhere.
            api_key: `sk-${randomHex(20)}`,
            prompt_id: null,
        }, token);
        const cfgs = created.data?.proxy_configs || [];
        proxyId = cfgs.length ? cfgs[cfgs.length - 1].id : null;
        step(`preset HTTP ${created.status} id=${proxyId || 'none'} port=${deadPort}`);
        if (!proxyId) throw new Error(`JanitorAI rejected the temporary preset (HTTP ${created.status})${janitoraiSaid(created)}`);

        const switched = await ask('PATCH', '/hampter/api-settings', {
            source: 'proxy',
            [presetKey]: proxyId,
            // A bounded context makes the server rewrite the prompt, losing the section
            // boundaries the definition is read from.
            generation_settings: { context_length: 0 },
        }, token);
        if (switched.status >= 400) {
            throw new Error(`JanitorAI refused the temporary settings change (HTTP ${switched.status})${janitoraiSaid(switched)}`);
        }
        // only the proxy source assembles the prompt in-browser; an ignored switch would read like a rate limit 45s later
        const confirm = await ask('GET', '/hampter/api-settings', null, token);
        const appliedSource = resolveSettingsSource(confirm.data);
        step(`switch PATCH ${switched.status} -> readback source=${appliedSource || 'none'} `
            + `materialized=${confirm.data?.materialized ?? 'absent'}`);
        if (appliedSource !== 'proxy') {
            // Carry the shape it reported: without it this is indistinguishable from a switch
            // that worked but hid the value somewhere this walk does not look.
            const shape = JSON.stringify({
                source: appliedSource || null,
                materialized: confirm.data?.materialized ?? null,
                settings: confirm.data?.settings === null ? null : Object.keys(confirm.data?.settings || {}),
                legacy: Object.keys(confirm.data?.legacy_config || {}),
                presets: (confirm.data?.proxy_configs || []).length,
            });
            throw new Error(`JanitorAI did not switch to the temporary preset, so the definition cannot be read (HTTP ${switched.status}, it reported ${shape}). Open your API settings on janitorai.com once, then try again.`);
        }

        const chat = await ask('POST', '/hampter/chats',
            personaId ? { character_id: detail.id, persona_id: personaId } : { character_id: detail.id }, token);
        chatId = chat.data?.id;
        step(`chat HTTP ${chat.status} id=${chatId || 'none'}`);
        if (!chatId) throw new Error(`Could not open a chat with that character (HTTP ${chat.status})${janitoraiSaid(chat)}`);

        const capture = page.captureResponse(/generateAlpha/, { timeout: 45000, frameDone: isAlphaDoneFrame });
        try {
            await page.goto(`${JANITORAI_ORIGIN}/chats/${chatId}`, { timeout: CDP_NAV_TIMEOUT });
            // a CDP target is a background tab, and a throttled renderer can sit on the request this send triggers
            await page.send('Page.bringToFront').catch(() => { /* a background tab is slower, not broken */ });

            await sendChatMessage(page, 'hi', step);

            const body = (await capture.wait())?.text || null;
            step(`generateAlpha ${body ? `captured ${String(body).length} bytes` : 'NOT SEEN (45s)'}`);
            if (!body) throw new Error('JanitorAI never assembled the prompt. It may be rate limiting; try again shortly.');

            // system = the definition, assistant = the first message (a withheld definition withholds first_message from the API too)
            let system = '';
            let firstMessage = '';
            try {
                const msgs = JSON.parse(body).messages || [];
                system = msgs.find(m => m.role === 'system')?.content || '';
                firstMessage = msgs.find(m => m.role === 'assistant')?.content || '';
            } catch {
                // proxy mode alone hands the prompt back, so a creator who forbids it closed the only way in
                if (/proxies are forbidden/i.test(body)) {
                    throw new Error('The creator has turned off proxy access for this character, so its definition cannot be recovered.');
                }
                // Anything else: keep what janitorai said, or an opaque parse error reads like a CL bug.
                throw new Error(`JanitorAI did not return a prompt for this character: ${promptErrorSnippet(body)}`);
            }
            if (!system) throw new Error('Captured prompt carried no system message.');
            // held, not just returned: the outer finally stamps a restore failure onto it for the reader
            result = {
                detail,
                definition: restoreJanitoraiMacros(system, { userSentinel, detail }),
                firstMessage: firstMessage ? restoreJanitoraiMacros(firstMessage, { userSentinel, detail }) : '',
                extracted: true,
            };
            return result;
        } finally {
            capture.cancel();
        }
    } catch (e) {
        failure = e;
        throw e;
    } finally {
        // chat before its persona; the preset's DELETE must carry no Content-Type, and a bodiless janitoraiCall sends none
        const made = [];
        if (chatId) made.push(['chat', `/hampter/chats/${chatId}`]);
        if (personaId) made.push([`persona named ${userSentinel}`, `/hampter/personas/${personaId}`]);
        if (proxyId) made.push(['API preset', `/hampter/api-settings/proxy-configs/${proxyId}`]);
        const leftover = await removeRunLeftovers(ask, made, token, step);
        const restored = await ask('PATCH', '/hampter/api-settings', {
            source: prevSource,
            // null means nothing selected, the right value for an account that had no selection before ours
            [presetKey]: selected.value,
            // Replayed wholesale; rebuilding it would swap tuning values we dont model for defaults.
            generation_settings: restoreGeneration,
        }, token, { undo: true }).catch(() => null);
        // a silent restore failure leaves the account on our proxy, so its said out loud and carried to the reader
        step(`restore source=${prevSource} ctx=${restoreGeneration.context_length} HTTP ${restored?.status ?? 'failed'}`);
        const warnings = [];
        if (!restored || restored.status >= 400) {
            warnings.push('Your JanitorAI model settings could not be put back, so the account may still be pointed at a temporary proxy. Open your API settings on janitorai.com and pick your model again.');
            console.warn(`[provider-services] extract COULD NOT RESTORE api-settings (HTTP ${restored?.status ?? 'failed'}); the account is left on source=proxy`);
        }

        // Leave the account as found; their own first-run prompt still belongs to them.
        if (profileRestore) {
            const warning = await undoProfileSeed(ask, profileRestore, token, userSentinel, step);
            if (warning) warnings.push(warning);
        }
        if (leftover) warnings.push(leftover);
        carryRestoreWarnings(warnings, result, failure);
    }
}