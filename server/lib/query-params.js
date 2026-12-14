import { httpError } from './http-error.js';

// Query-string readers shared by the routes. a value outside its set is a 400 by name, never a default

// exported for the spec, whose query-flag enum is these words and no others
export const BOOL_TRUE = ['1', 'true', 'yes'];
export const BOOL_FALSE = ['0', 'false', 'no'];

/** A boolean flag: undefined when absent, true or false for the named words, 400 for anything else. */
export function boolOf(v, name) {
    if (v === undefined) return undefined;
    const s = String(v).toLowerCase();
    if (BOOL_TRUE.includes(s)) return true;
    if (BOOL_FALSE.includes(s)) return false;
    throw httpError(400, `${name} must be one of: ${[...BOOL_TRUE, ...BOOL_FALSE].join(', ')}`);
}

/** A comma list (or a repeated param): trimmed, blanks dropped, [] when absent. */
export function listOf(v) {
    return v === undefined ? []
        : (Array.isArray(v) ? v : String(v).split(',')).map(s => String(s).trim()).filter(Boolean);
}

/** A body's id list as strings, each once, the empty dropped; not an array answers none. */
export const cleanIds = ids => [...new Set((Array.isArray(ids) ? ids : []).map(v => String(v)).filter(Boolean))];

/** An integer: undefined when absent, NaN when not a number (the caller answers 400 by name). */
export function intOf(v) {
    if (v === undefined) return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? Math.trunc(n) : NaN;
}

// the lists whose query a body may carry, by their POST doors: each only reads
export const QUERY_DOORS = ['/characters/query', '/chats/query', '/media-jobs/query'];

const isScalar = (v) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
// a key an address carries n times: an empty value for none, the value for one, a list for more
const asRepeated = (values) => (values.length === 0 ? '' : values.length === 1 ? String(values[0]) : values.map(String));
// rules as the address spells them (their JSON text, once or repeated), told from rules sent as JSON
const isRulesText = (v) => Array.isArray(v) && v.length > 0 && v.every(x => typeof x === 'string');
// rules sent as JSON, back to their text; a number past a double's range stays the word its text would be read as
const rulesText = (rules) => JSON.stringify(rules, (key, v) => (typeof v === 'number' && !Number.isFinite(v) ? String(v) : v));

/**
 * A list query sent as a JSON body, in the exact shape an address gives the readers. Anything it cannot carry is a 400.
 * @param {*} body the parsed request body; rules may be sent as JSON
 * @returns {Object<string, string|string[]>}
 */
export function bodyQuery(body) {
    if (body === null || typeof body !== 'object' || Array.isArray(body)) throw httpError(400, 'the body must be a JSON object holding the list\'s parameters');
    // no prototype, as a parsed address has none: a parameter named like an Object member is only itself
    const query = Object.create(null);
    for (const [key, value] of Object.entries(body)) {
        if (isScalar(value)) query[key] = String(value);
        else if (key === 'rules' ? isRulesText(value) : (Array.isArray(value) && value.every(isScalar))) query[key] = asRepeated(value);
        else if (key === 'rules' && typeof value === 'object') {
            // nesting too deep to write back out is no set of rules
            try { query[key] = rulesText(value); } catch { throw httpError(400, 'rules must be URL-encoded JSON'); }
        } else throw httpError(400, `${key} must be a string, a number, a boolean or a list of them`);
    }
    return query;
}

// a list that grows with the library answers a page; a whole-set reader walks nextCursor
export const PAGE_DEFAULT = 100;
export const PAGE_MAX = 1000;

/**
 * A page's limit and cursor from a list query; a limit outside 1 to max is refused by name.
 * @returns {{ limit: number, after: string|undefined }}
 */
export function pageOf(query, { def = PAGE_DEFAULT, max = PAGE_MAX, what = '', cursor = true } = {}) {
    const limit = query.limit === undefined ? def : Number(query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > max) {
        throw httpError(400, `limit is 1 to ${max}${what}${cursor ? '; walk the nextCursor (after) for more' : ''}`);
    }
    return { limit, after: query.after === undefined ? undefined : String(query.after) };
}

// the most keys one probe request names (/characters/match, /provider-links/probe, /worlds/probe);
// the client pages its probes by the same number, PROBE_PAGE
export const PROBE_MAX_KEYS = 500;

// the most of a remote card's text the browse hint reads: a tagline or a description's opening is all its signature needs
export const HINT_TEXT_MAX = 4000;

// the most character ids a set write or tally names a request: a write's one transaction locks for all of them, so clients chunk
export const IDS_MAX = 10000;

// the most updates a batch card write takes a request: each is a whole PATCH, run back to back, so clients chunk
export const FIELDS_APPLY_MAX = 5000;
