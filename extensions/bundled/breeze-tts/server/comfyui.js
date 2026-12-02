// SPDX-License-Identifier: MIT

// The ComfyUI kind: Breeze TTS 2's nodes in the reader's ComfyUI, one graph per call, read back from
// its temp folder.

const POLL_MS = 350;
const JSON_CAP = 8 * 1024 * 1024;
const AUDIO_CAP = 64 * 1024 * 1024;
const JOB_MS = 240_000;
const CLIENT_ID = 'sigma-breeze-tts';
// a kept voice's clip lives in ComfyUI's input folder under this subfolder, where Load Audio reads it
const SUBFOLDER = 'breeze-tts';

const sampling = (seed) => ({
    max_new_tokens: 1500, temperature: 0.9, top_k: 50, top_p: 1.0, repetition_penalty: 1.1,
    depth_temperature: 0.9, depth_top_k: 50, depth_top_p: 1.0, seed,
});

const sleep = (ms, signal) => new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    const t = setTimeout(() => { signal?.removeEventListener('abort', stop); resolve(); }, ms);
    const stop = () => { clearTimeout(t); reject(signal.reason ?? new DOMException('Aborted', 'AbortError')); };
    signal?.addEventListener('abort', stop, { once: true });
});

const isAbort = (e) => e?.name === 'AbortError';

// a body read no further than its cap, refused at once when its declared length is past it
async function readCapped(resp, cap, what) {
    const tooBig = () => new Error(`ComfyUI's ${what} is larger than ${Math.round(cap / 1048576)} MB`);
    if (Number(resp.headers.get('content-length')) > cap) { resp.body?.cancel().catch(() => {}); throw tooBig(); }
    if (!resp.body) return new Uint8Array(0);
    const reader = resp.body.getReader();
    const parts = [];
    let size = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > cap) { reader.cancel().catch(() => {}); throw tooBig(); }
        parts.push(value);
    }
    const out = new Uint8Array(size);
    let at = 0;
    for (const p of parts) { out.set(p, at); at += p.byteLength; }
    return out;
}

// ComfyUI's words for a refused graph or a failed node, as short as they can be said
function errorOf(body, fallback) {
    if (body?.error?.message) {
        const nodes = Object.values(body.node_errors || {}).flatMap(n => (n.errors || []).map(e => e.details || e.message)).filter(Boolean);
        return nodes.length ? `${body.error.message}: ${nodes.join('; ')}` : body.error.message;
    }
    if (typeof body?.error === 'string') return body.error;
    return fallback;
}
const failureOf = (messages) => {
    const err = (messages || []).find(m => m[0] === 'execution_error')?.[1];
    return err ? `${err.node_type || 'a node'} failed: ${String(err.exception_message || '').trim()}` : 'ComfyUI could not run the voice graph';
};

// a FLAC's length in seconds, from its STREAMINFO block; null when the bytes are not one
export function flacSeconds(bytes) {
    const b = Buffer.from(bytes);
    if (b.length < 26 || b.toString('latin1', 0, 4) !== 'fLaC') return null;
    const rate = (b[18] << 12) | (b[19] << 4) | (b[20] >> 4);
    const total = (b[21] & 0x0f) * 2 ** 32 + b.readUInt32BE(22);
    return rate ? total / rate : null;
}

/**
 * The engine from the extension's settings: the one function index.js imports, so another engine is this file replaced.
 * @param {(key: string) => any} setting the account's settings of this extension
 * @param {string|null} [address] an address to try in place of the stored one
 */
export function engineFrom(setting, address = null) {
    const url = String(address ?? setting('comfyUrl')).trim();
    if (!/^https?:\/\/[^\s/]+/i.test(url)) throw Object.assign(new Error('the ComfyUI address in the Breeze TTS settings is not an http(s) address'), { status: 400 });
    return comfyui({ url, model: String(setting('model')), decode: setting('decode') === 'eager' ? 'eager' : 'cuda_graphs' });
}

/**
 * @param {{ url: string, model: string, decode: string }} opts
 */
export function comfyui({ url, model, decode }) {
    const base = String(url || '').replace(/\/+$/, '');
    const loader = { class_type: 'BreezeTTS2LoadModel', inputs: { model, dtype: 'auto', device: 'auto', attention: 'auto', decode_mode: decode, download_if_missing: false } };

    async function request(path, init, signal) {
        try {
            return await fetch(base + path, { ...init, signal });
        } catch (e) {
            if (isAbort(e)) throw e;
            throw new Error(`ComfyUI at ${base} did not answer (${e?.cause?.code || e?.message || e})`);
        }
    }
    async function json(path, init, signal) {
        const resp = await request(path, init, signal);
        const text = new TextDecoder().decode(await readCapped(resp, JSON_CAP, 'answer'));
        let body = null;
        try { body = JSON.parse(text); } catch { /* not JSON: said below by status */ }
        if (!resp.ok) throw new Error(errorOf(body, `ComfyUI answered ${resp.status}`));
        return body;
    }
    const post = (path, value, signal) => json(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) }, signal);

    // queued, waited on, and the first audio it made read back
    async function render(prompt, signal) {
        const { prompt_id: id } = await post('/prompt', { prompt, client_id: CLIENT_ID }, signal);
        const until = Date.now() + JOB_MS;
        try {
            for (;;) {
                if (Date.now() > until) throw new Error('ComfyUI took longer than four minutes on one line');
                await sleep(POLL_MS, signal);
                const entry = (await json(`/history/${id}`, {}, signal))?.[id];
                if (!entry) continue;
                if (entry.status?.status_str === 'error') throw new Error(failureOf(entry.status.messages));
                if (!entry.status?.completed) continue;
                const file = Object.values(entry.outputs || {}).flatMap(o => o.audio || [])[0];
                if (!file) throw new Error('ComfyUI finished without any audio');
                const query = new URLSearchParams({ filename: file.filename, subfolder: file.subfolder || '', type: file.type || 'temp' });
                const resp = await request(`/view?${query}`, {}, signal);
                if (!resp.ok) throw new Error(`ComfyUI would not hand over the audio (${resp.status})`);
                return readCapped(resp, AUDIO_CAP, 'audio');
            }
        } catch (e) {
            // a reader who left takes the job off the queue when it has not started; a running one finishes
            if (isAbort(e)) void post('/queue', { delete: [id] }).catch(() => {});
            throw e;
        }
    }

    const graph = (node) => ({ '1': loader, ...node, '3': { class_type: 'PreviewAudio', inputs: { audio: ['2', 0] } } });

    return {
        kind: 'comfyui',
        label: 'Breeze TTS 2 in ComfyUI',
        // what the audio is, and what makes it differ: the model, never the speed
        format: { ext: 'flac', mime: 'audio/flac' },
        identity: `comfyui:${model}`,
        lengthOf: flacSeconds,
        can: { design: true, clone: true, direct: true },

        // reachable, and with the Breeze nodes installed
        async check(signal) {
            const info = await json('/object_info/BreezeTTS2VoiceDesign', {}, signal);
            if (!info?.BreezeTTS2VoiceDesign) throw new Error('ComfyUI answers, but the Breeze TTS 2 nodes are not installed in it');
            return true;
        },

        // a voice from words alone
        design({ text, description, seed }, signal) {
            return render(graph({ '2': { class_type: 'BreezeTTS2VoiceDesign', inputs: { breeze_model: ['1', 0], text, instruction: description, cfg_scale: 4.0, ...sampling(seed) } } }), signal);
        },

        // a kept voice read anew: its clip and the clip's own words, with a delivery when one is asked for
        speak({ text, ref, refText, delivery, seed }, signal) {
            const source = { '4': { class_type: 'LoadAudio', inputs: { audio: ref } } };
            const node = delivery
                ? { class_type: 'BreezeTTS2VoiceDirection', inputs: { breeze_model: ['1', 0], text, reference_audio: ['4', 0], reference_text: refText, instruction: delivery, cfg_scale: 4.0, stitch_reference: 'none', ...sampling(seed) } }
                : { class_type: 'BreezeTTS2VoiceClone', inputs: { breeze_model: ['1', 0], text, reference_audio: ['4', 0], reference_text: refText, cfg_scale: 1.0, ...sampling(seed) } };
            return render(graph({ ...source, '2': node }), signal);
        },

        // a clip put where Load Audio reads it; answers the name a graph gives it
        async upload(name, bytes, signal) {
            const form = new FormData();
            form.append('image', new Blob([bytes], { type: 'audio/flac' }), name);
            form.append('type', 'input');
            form.append('subfolder', SUBFOLDER);
            form.append('overwrite', 'true');
            const out = await json('/upload/image', { method: 'POST', body: form }, signal);
            return `${out?.subfolder || SUBFOLDER}/${out?.name || name}`;
        },

        // a clip Load Audio refused, so the caller uploads it again
        missingClip: (e) => /Invalid audio file/i.test(String(e?.message || '')),
    };
}
