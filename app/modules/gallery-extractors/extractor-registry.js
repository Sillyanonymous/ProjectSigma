/**
 * Gallery Extractor Registry
 *
 * Discovers external gallery page URLs in character card text and dispatches
 * to host-specific extractors that resolve them to direct image URLs.
 *
 * @typedef {Object} Extractor
 * @property {string} id - Unique extractor identifier
 * @property {string} name - Human-readable name for logs
 * @property {RegExp[]} patterns - URL patterns this extractor handles
 * @property {function(string, Object): Promise<ExtractorResult>} extractImages
 *
 * @typedef {Object} ExtractorResult
 * @property {Array<{url: string, filename: string}>} images - Resolved direct image URLs
 * @property {boolean} [aborted] - True if the operation was aborted
 * @property {string} [error] - Error message if the extraction failed entirely
 */

import CoreAPI from '../core-api.js';
import { fetchWithProxy } from '../providers/provider-utils.js';

const extractors = [];
// an extension's, asked before the app's own so one can take a host over
const added = [];
const everyExtractor = () => (added.length ? [...added, ...extractors] : extractors);

const isExtractor = (extractor) => !!extractor?.id && !!extractor?.patterns?.length && typeof extractor.extractImages === 'function';

/**
 * Register a gallery extractor
 * @param {Extractor} extractor
 */
export function registerExtractor(extractor) {
    if (!isExtractor(extractor)) {
        console.warn('[ExtractorRegistry] Invalid extractor:', extractor?.id);
        return;
    }
    extractors.push(extractor);
}

/**
 * Register an extension's extractor, asked before the app's own; throws on a bad one or a taken id.
 * @param {Extractor} extractor
 * @returns {function(): void} its removal
 */
export function registerExtensionExtractor(extractor) {
    if (!isExtractor(extractor)) throw new Error(`invalid gallery extractor ${extractor?.id ?? ''}`.trim());
    if (everyExtractor().some(e => e.id === extractor.id)) throw new Error(`a gallery host ${extractor.id} is already registered`);
    added.push(extractor);
    return () => {
        const at = added.indexOf(extractor);
        if (at !== -1) added.splice(at, 1);
    };
}

/**
 * A gallery page's text, read directly or through the server's proxy when the browser may not read it.
 * @param {string} url
 * @param {AbortSignal} [signal]
 * @returns {Promise<string>}
 */
export async function fetchPage(url, signal) {
    return (await fetchWithProxy(url, { signal })).text();
}

/**
 * Find gallery page URLs in a block of text.
 * Returns deduplicated URLs that match any registered extractor.
 * @param {string} text
 * @returns {string[]}
 */
function findGalleryUrls(text) {
    const asked = everyExtractor();
    if (!text || asked.length === 0) return [];

    const found = new Set();

    const urlRegex = /https?:\/\/[^\s<>"')\]]+/gi;
    let m;
    while ((m = urlRegex.exec(text)) !== null) {
        const url = m[0].replace(/[.,;:!?)}\]]+$/, ''); // trim trailing punctuation
        for (const ext of asked) {
            if (ext.patterns.some(p => p.test(url))) {
                found.add(url);
                break;
            }
        }
    }

    return [...found];
}

/**
 * Scan all text fields of a character for gallery page URLs.
 * @param {Object} character - Character object (must be hydrated)
 * @returns {string[]}
 */
export function findCharacterGalleryUrls(character) {
    if (!character) return [];
    const { main, lorebook } = CoreAPI.collectCardTextChunks(character);
    return findGalleryUrls([...main, ...lorebook].join('\n'));
}

/**
 * Dispatch a gallery URL to the matching extractor and resolve direct image URLs.
 * @param {string} url - Gallery page URL
 * @param {Object} [opts]
 * @param {AbortSignal} [opts.signal]
 * @returns {Promise<ExtractorResult>}
 */
const EXTRACT_TIMEOUT_MS = 15000;

export async function extractGalleryImages(url, opts = {}) {
    const safety = CoreAPI.isUrlSafeForDownload(url);
    if (!safety.ok) {
        return { images: [], error: `URL rejected: ${safety.reason}` };
    }
    for (const ext of everyExtractor()) {
        if (ext.patterns.some(p => p.test(url))) {
            const timeout = ext.extractTimeout ?? EXTRACT_TIMEOUT_MS;
            const timeoutSignal = timeout > 0 ? AbortSignal.timeout(timeout) : null;
            const combined = timeoutSignal
                ? (opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal)
                : (opts.signal || null);
            // only the reader's own cancel stops the run: a page past its time, or stopped by its host, fails alone
            const cancelled = () => !!opts.signal?.aborted;
            const alone = () => ({ images: [], error: timeoutSignal?.aborted ? 'Extraction timed out' : 'Extraction stopped by its host' });
            try {
                const out = await ext.extractImages(url, { ...opts, signal: combined });
                return out?.aborted && !cancelled() ? alone() : out;
            } catch (err) {
                if (err?.name === 'TimeoutError') return { images: [], error: 'Extraction timed out' };
                if (err?.name === 'AbortError' && !cancelled()) return alone();
                throw err;
            }
        }
    }
    return { images: [], error: 'No extractor matched this URL' };
}

/**
 * Identify which extractor names match a set of URLs.
 * @param {string[]} urls
 * @returns {string[]} Deduplicated extractor names in match order
 */
export function identifyGallerySources(urls) {
    if (!urls?.length) return [];
    const seen = new Set();
    const names = [];
    const asked = everyExtractor();
    for (const url of urls) {
        // the host extractGalleryImages hands it to, never a later one that also matches
        const ext = asked.find(e => e.patterns.some(p => p.test(url)));
        if (ext && !seen.has(ext.id)) {
            seen.add(ext.id);
            names.push(ext.name);
        }
    }
    return names;
}
