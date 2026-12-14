import express, { Router } from 'express';
import { guardedFetch, readBodyCapped, RELAY_MAX_BYTES } from '../lib/net-guard.js';
import { setRelayedType } from '../services/shared.js';
import { closeSignal } from '../lib/request-guard.js';
import { gateHost, serverClosing, closeServerLeg, reopenServerLeg, readRefusal, answerClosed } from '../services/site-gate.js';

// CORS pass-through, bytes verbatim, mounted before the json parser; every hop through guardedFetch
const TIMEOUT_MS = 60_000;
// the methods a provider API is ever asked with; anything else is refused with the list
const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'];

export const proxyRouter = Router();

proxyRouter.use(express.raw({ type: () => true, limit: '100mb' }), async (req, res) => {
    if (!METHODS.includes(req.method)) {
        res.set('Allow', METHODS.join(', '));
        return res.status(405).json({ error: `method not proxied; allowed: ${METHODS.join(', ')}` });
    }
    const raw = req.originalUrl.replace(/^\/api\/proxy\//, '');
    let target;
    try {
        target = new URL(decodeURIComponent(raw));
    } catch {
        return res.status(400).json({ error: 'bad target url' });
    }
    if (!/^https?:$/.test(target.protocol)) return res.status(400).json({ error: 'http(s) targets only' });
    // a request that came by the providers' door keeps to the sites' gates; any other is relayed ungated
    const gated = req.headers['x-cl-site-gate'] === '1';
    // the reader's one deliberate ask of a closed site
    const tryNow = gated && req.headers['x-cl-try-now'] === '1';
    const closedAt = (url) => {
        const host = gated && !tryNow ? gateHost(url.host) : null;
        return host ? serverClosing(host) : null;
    };

    const headers = { 'User-Agent': 'Mozilla/5.0' };
    for (const h of ['accept', 'content-type', 'authorization', 'x-requested-with', 'referer', 'origin']) {
        if (req.headers[h]) headers[h] = req.headers[h];
    }
    // undici decompresses gzip/deflate/br; never advertise zstd (the ST /proxy/ lesson)
    headers['accept-encoding'] = 'gzip, deflate, br';

    // the upstream call ends when the client's does: a browser that navigated away must
    // not keep a 200MB download running on its behalf
    const gone = closeSignal(res);
    try {
        const init = {
            method: req.method,
            headers,
            signal: AbortSignal.any([gone, AbortSignal.timeout(TIMEOUT_MS)]),
        };
        if (req.method !== 'GET' && req.method !== 'HEAD' && Buffer.isBuffer(req.body) && req.body.length) {
            init.body = req.body;
        }
        const sentAt = Date.now();
        const hops = [];
        // a closed site is answered for at whichever hop reaches it, the first or a redirect's
        const upstream = await guardedFetch(target, init, {
            beforeHop: (hop) => {
                const at = closedAt(hop);
                if (at) throw Object.assign(new Error('site closed'), { closing: at });
                if (gated) hops.push(gateHost(hop.host));
            },
        });
        const buf = await readBodyCapped(upstream, RELAY_MAX_BYTES);
        if (!buf) return res.status(502).json({ error: 'response too large' });

        // the host that answered, which a redirect makes another than the one asked
        const host = gated ? gateHost(new URL(upstream.url || target).host) : null;
        const refusal = host ? readRefusal({ status: upstream.status, retryAfter: upstream.headers.get('retry-after'), body: buf }) : null;
        if (refusal) {
            res.set('X-CL-Site-Closed', String(closeServerLeg(host, refusal, sentAt, req.userHandle).until)).set('X-CL-Site-Host', host);
            const own = upstream.headers.get('retry-after');
            if (own) res.set('Retry-After', own);
        } else if (host) reopenServerLeg(host, sentAt);
        // every hop before the last answered with a redirect, which is no refusal either
        for (const hop of hops.slice(0, -1)) if (hop && hop !== host) reopenServerLeg(hop, sentAt);
        res.status(upstream.status);
        setRelayedType(res, upstream);
        res.send(buf);
    } catch (err) {
        if (gone.aborted) return;
        if (err?.closing) return answerClosed(res, err.closing);
        if (err?.statusCode === 403) return res.status(403).json({ error: err.message });
        res.status(502).json({ error: err.name === 'TimeoutError' ? 'upstream timed out' : err.message });
    }
});
