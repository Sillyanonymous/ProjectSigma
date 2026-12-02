import crypto from 'node:crypto';
import path from 'node:path';
import { guardedFetch, readBodyCapped } from './net-guard.js';
import { safeFileName, sniffMediaExt } from './stored-file.js';
import { httpError } from './http-error.js';

// Remote media intake for the gallery and the backgrounds: one copy of the size cap, timeout and type gate.

const FROM_URL_MAX_BYTES = 200 * 1024 * 1024;
const FROM_URL_TIMEOUT_MS = 60_000;
// the least a caller may give a host to start answering
const MIN_ANSWER_MS = 1000;
const GATEWAY_STATUS = new Set([502, 503, 504]);
const MEDIA_CT_RE = /^(image|video|audio)\//i;
export const IMAGE_CT_RE = /^image\//i;
// labels that say only "bytes", whatever they hold
const GENERIC_BINARY_RE = /^\s*(application\/(octet-stream|binary|x-binary|download|force-download)|binary\/octet-stream)\s*(;|$)/i;

const CT_EXT = {
    'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif',
    'image/avif': '.avif', 'video/mp4': '.mp4', 'video/webm': '.webm',
    'audio/mpeg': '.mp3', 'audio/ogg': '.ogg', 'audio/wav': '.wav', 'audio/mp4': '.m4a',
};

export function urlHashFor(url) {
    return crypto.createHash('sha256').update(String(url)).digest('hex');
}

// the url's last segment, its extension from the content type when missing, else from the bytes
export function displayNameForUrl(url, contentType, bytes = null) {
    let base = 'media';
    try {
        const segs = new URL(url).pathname.split('/').filter(Boolean);
        if (segs.length) {
            const seg = decodeURIComponent(segs[segs.length - 1]);
            // shortened at its stem, so a long name keeps the extension that says what it is
            const ext = /^\.[a-z0-9]{1,5}$/i.test(path.extname(seg)) ? path.extname(seg) : '';
            base = seg.length > 60 ? `${seg.slice(0, seg.length - ext.length).slice(0, 60 - ext.length)}${ext}` : seg;
        }
    } catch { /* a bad url or escape keeps the generic name */ }
    base = safeFileName(base, 'media');
    if (!path.extname(base)) {
        const ext = CT_EXT[(contentType || '').split(';')[0].toLowerCase()] || sniffMediaExt(bytes);
        if (ext) base += ext;
    }
    return base;
}

/**
 * Fetch remote bytes and validate them as media. Throws with `statusCode` set, and with
 * `noAnswer` when the host itself gave no answer.
 * @param {string} url
 * @param {object} [opts]
 * @param {RegExp} [opts.accept] content-type gate; IMAGE_CT_RE for image-only surfaces
 * @param {number} [opts.answerMs] how long the host gets to start answering; the whole download keeps its own limit
 * @param {AbortSignal} [opts.signal] the caller leaving
 */
export async function fetchMediaBytes(url, { accept = MEDIA_CT_RE, answerMs, signal } = {}) {
    // a wait that is no positive number is the default one
    const wait = Number.isFinite(answerMs) && answerMs > 0 ? Math.min(Math.max(answerMs, MIN_ANSWER_MS), FROM_URL_TIMEOUT_MS) : FROM_URL_TIMEOUT_MS;
    const silent = new AbortController();
    const waiting = wait < FROM_URL_TIMEOUT_MS ? setTimeout(() => silent.abort(), wait) : null;
    const signals = [AbortSignal.timeout(FROM_URL_TIMEOUT_MS), silent.signal];
    if (signal) signals.push(signal);
    let resp;
    try {
        // card authors control these URLs, so every hop is guarded off the server's own network
        resp = await guardedFetch(url, {
            signal: AbortSignal.any(signals),
            headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'image/*,video/*,audio/*,*/*' },
        });
    } catch (err) {
        // the guard's refusal, the caller leaving and a url that names no host say nothing about one
        if (err.statusCode || signal?.aborted || err.code === 'ERR_INVALID_URL') throw err;
        const timedOut = silent.signal.aborted || err.name === 'TimeoutError';
        throw httpError(502, timedOut ? 'download timed out' : err.message, { noAnswer: true });
    } finally {
        clearTimeout(waiting);
    }
    if (!resp.ok) throw httpError(502, `upstream ${resp.status}`, GATEWAY_STATUS.has(resp.status) ? { noAnswer: true } : undefined);

    // a generic binary label rides through (CDNs send octet-stream, Dropbox application/binary for good pngs); any other refused type is refused on its word
    const contentType = resp.headers.get('content-type') || '';
    if (contentType && !accept.test(contentType) && !GENERIC_BINARY_RE.test(contentType)) {
        throw httpError(415, `not media: ${contentType.split(';')[0]}`);
    }

    const bytes = await readBodyCapped(resp, FROM_URL_MAX_BYTES);
    if (!bytes) throw httpError(413, 'file too large');
    if (!bytes.length) throw httpError(502, 'empty response');
    return { bytes, contentType };
}

/** The status and body a caught intake error answers with, preserving the timeout wording; `kind: 'no-answer'` when the host gave none. */
export function intakeErrorResponse(err) {
    if (err.name === 'TimeoutError') return { status: 502, body: { error: 'download timed out' } };
    return { status: err.statusCode || 502, body: err.noAnswer ? { error: err.message, kind: 'no-answer' } : { error: err.message } };
}
