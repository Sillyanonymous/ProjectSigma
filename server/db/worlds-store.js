import { countBindings, headCarriersOf, worldExists, forgetBookRules } from './world-links-store.js';
import { emitChange, reportCharactersUpdated } from './changes.js';
import { encodeCursor, decodeCursor } from './cursor.js';
import { caseFold, ftsWordsQuery, textMatch } from './rule-filters.js';
import { entryUid } from '../lib/world-entry.js';
import { crc32 } from '../lib/png-card.js';
import { httpError } from '../lib/http-error.js';
import { NOW_MS } from './database.js';

// Worlds are rows + entry rows; the ST-shaped doc ({ entries: {uid: entry}, ...meta })
// exists only as a compose/decompose view for interchange and the whole-doc PUT.

// an entry keeps its row (and its id, the search index's key) across writes; an unchanged one is not written at all
const ENTRY_UPSERT_SQL = `INSERT INTO world_entries (world_name, uid, data) VALUES (?, ?, ?)
    ON CONFLICT(world_name, uid) DO UPDATE SET data = excluded.data WHERE data IS NOT excluded.data`;

// every entry gets a numeric uid: ST keys pass through, foreign keys (uuid strings) remap onto free uids in key order
function resolveEntries(entries) {
    const resolved = [];
    const pending = [];
    for (const [key, entry] of Object.entries(entries)) {
        const uid = entryUid(key, entry);
        if (Number.isFinite(uid)) resolved.push([uid, entry]);
        else pending.push(entry);
    }
    let next = resolved.reduce((m, [u]) => Math.max(m, u), -1) + 1;
    for (const entry of pending) {
        resolved.push([next, { ...entry, uid: next }]);
        next++;
    }
    return resolved;
}

/** A world written whole; expect 'absent' refuses a taken name (any case), 'placeholder' a filled book. false when refused. */
export function upsertWorld(db, name, data, { imported = false, expect = null } = {}) {
    const doc = data && typeof data === 'object' ? data : {};
    const entries = doc.entries && typeof doc.entries === 'object' ? doc.entries : {};
    const meta = { ...doc };
    delete meta.entries;

    const resolved = resolveEntries(entries);

    return db.transaction(() => {
        const existed = worldExists(db, name);
        // the book's own row answers for its name, the facts row for a twin by case
        if (expect === 'absent' && worldNameTaken(db, name) !== null) return false;
        if (expect === 'placeholder' && db.prepare('SELECT placeholder FROM world_facts WHERE world_name = ?').get(name)?.placeholder !== 1) return false;
        // a book's doc is written over only when it changed; a new book's insert births its facts row
        if (existed) db.prepare('UPDATE worlds SET data = @doc WHERE name = @name AND data IS NOT @doc').run({ name, doc: JSON.stringify(meta) });
        else db.prepare('INSERT INTO worlds (name, data) VALUES (?, ?)').run(name, JSON.stringify(meta));

        // the doc replaces the entry set: the uids it does not hold go, the rest are written over (the last of a duplicate wins)
        db.prepare('DELETE FROM world_entries WHERE world_name = ? AND uid NOT IN (SELECT value FROM json_each(?))').run(name, JSON.stringify(resolved.map(([uid]) => uid)));
        const write = db.prepare(ENTRY_UPSERT_SQL);
        for (const [uid, entry] of resolved) write.run(name, uid, JSON.stringify(entry));
        // the triggers keep what the rows decide; a save writes the two facts it alone knows
        if (imported) db.prepare(`UPDATE world_facts SET imported_at = ${NOW_MS} WHERE world_name = ?`).run(name);
        if (existed) db.prepare('UPDATE world_facts SET placeholder = 0 WHERE world_name = ? AND placeholder = 1').run(name);
        emitChange(db, { entity: 'world', op: existed ? 'updated' : 'created', ids: [name] });
        return true;
    })();
}

// the icon and color columns hold what the doc's extensions.cl does, and a doc from anywhere may hold neither a name nor a hex
const lookIcon = (v) => (typeof v === 'string' && /^fa-[a-z0-9-]+$/.test(v) ? v : '');
const lookColor = (v) => (typeof v === 'string' && /^#[0-9a-f]{3,8}$/i.test(v) ? v : '');

// a shelf row as every list answers it: the summary, its source, and its reach counted per kind when asked
const worldSummary = (r) => ({
    name: r.name, entryCount: r.entry_count, importedAt: r.imported_at, createdAt: r.created_at, updatedAt: r.updated_at, placeholder: !!r.placeholder,
    icon: lookIcon(r.look_icon), color: lookColor(r.look_color),
    source: r.src_provider ? { provider: r.src_provider, externalId: r.src_external_id, path: r.src_path, url: r.src_url, linkedAt: r.src_linked_at } : null,
    ...(r.n_chars === undefined ? {} : { chars: r.n_chars, chats: r.n_chats, global: !!r.n_global, personas: r.n_personas }),
});
// every list reads a book's facts row alone: the row that holds its doc is never opened
const WORLD_COLUMNS = `SELECT w.world_name AS name, w.entry_count, w.imported_at, w.created_at, w.updated_at, w.placeholder,
            w.icon AS look_icon, w.color AS look_color,
            s.provider AS src_provider, s.external_id AS src_external_id, s.path AS src_path, s.url AS src_url, s.linked_at AS src_linked_at`;
const WORLD_FROM = 'FROM world_facts w LEFT JOIN world_sources s ON s.world_name = w.world_name';
// each kind's count off the facts row, where the binding tables' triggers keep it: a page reads no binding
const WORLD_COUNT_COLUMNS = ', w.char_count AS n_chars, w.chat_count AS n_chats, w.global_count AS n_global, w.persona_count AS n_personas';

export function listWorlds(db) {
    return db.prepare(`${WORLD_COLUMNS}
        ${WORLD_FROM} ORDER BY w.world_name COLLATE NOCASE`)
        .all()
        .map(worldSummary);
}

// the shelf's orders: each one's key, the index that holds it, the way that index runs and the way asked when none is
export const WORLD_SORTS = Object.assign(Object.create(null), {
    name: { key: null, index: 'idx_world_facts_name_nocase', runs: 'asc', first: 'asc' },
    entries: { key: 'w.entry_count', index: 'idx_world_facts_entries', runs: 'desc', first: 'desc' },
    linked: { key: 'w.reach', index: 'idx_world_facts_reach', runs: 'desc', first: 'desc' },
    created: { key: 'w.created_at', index: 'idx_world_facts_created', runs: 'asc', first: 'desc' },
    modified: { key: 'w.updated_at', index: 'idx_world_facts_updated', runs: 'asc', first: 'desc' },
});
// who binds a book: the test, spelled as its index is (a count above zero), and the index that lists those books by name
export const WORLD_BOUND = Object.assign(Object.create(null), {
    chars: { test: 'char_count > 0', index: 'idx_world_facts_bound_chars' },
    chats: { test: 'chat_count > 0', index: 'idx_world_facts_bound_chats' },
    personas: { test: 'persona_count > 0', index: 'idx_world_facts_bound_personas' },
    global: { test: 'global_count > 0', index: 'idx_world_facts_bound_global' },
    none: { test: 'reach = 0', index: 'idx_world_facts_reach' },
});
const NAME_KEY = 'w.world_name COLLATE NOCASE';
const whereOf = (conds) => (conds.length ? ` WHERE ${conds.map(c => c.sql).join(' AND ')}` : '');
const paramsOf = (conds) => conds.flatMap(c => c.params);

// what a facts row alone holds, two ways: tested on each row a walk passes, or its books found once as a set of rowids
const rowFilter = (test, params, set, body, not = false) => ({
    test: { sql: test, params },
    set: { sql: `+w.rowid ${not ? 'NOT IN' : 'IN'} (SELECT rid FROM ${set})`, params: [], cte: { sql: `${set}(rid) AS MATERIALIZED (${body})`, params } },
});

/** A shelf question, read once for its page, its count and a book's place: filters, order, and the index a walk rides. */
function shelfQuestion({ q, carried = null, sort = 'name', order, bound, placeholders = true, keep }) {
    const s = WORLD_SORTS[sort];
    if (!s) throw httpError(400, `unknown sort '${sort}'; valid: ${Object.keys(WORLD_SORTS).join(', ')}`);
    if (order !== undefined && order !== 'asc' && order !== 'desc') throw httpError(400, "order is 'asc' or 'desc'");
    const b = bound === undefined ? null : WORLD_BOUND[bound];
    if (b === undefined) throw httpError(400, `unknown bound '${bound}'; valid: ${Object.keys(WORLD_BOUND).join(', ')}`);
    const match = q ? textMatch('w.world_name', q) : null;
    // carried: the books a character, a chat or a persona of that name binds, listed with the books of that name
    const held = match && carried ? { sql: 'w.world_name IN (SELECT value FROM json_each(?))', params: [JSON.stringify(carried)] } : null;
    // named: what any of the shelf's indexes answers, each holding the name
    const named = held ? [{ sql: `(${match.sql} OR ${held.sql})`, params: [...match.params, ...held.params] }] : match ? [match] : [];
    const kin = b && { ...rowFilter(`w.${b.test}`, [], 'kin', `SELECT k.rowid FROM world_facts k INDEXED BY ${b.index} WHERE k.${b.test}`), index: b.index };
    // keep: the one placeholder listed while the rest are left out, the book a reader has open. No index holds the flag
    const hid = placeholders ? null : keep
        ? rowFilter('(w.placeholder = 0 OR w.world_name = ?)', [keep], 'hid', 'SELECT p.rowid FROM world_facts p NOT INDEXED WHERE p.placeholder = 1 AND p.world_name <> ?', true)
        : rowFilter('w.placeholder = 0', [], 'hid', 'SELECT p.rowid FROM world_facts p NOT INDEXED WHERE p.placeholder = 1', true);
    const dir = order || s.first;
    // an order is its index read one way or back: equal keys run by name upward the index's way, downward the other
    const way = (up) => (up ? 'ASC' : 'DESC');
    const along = dir === s.runs;
    const terms = [...(s.key ? [[s.key, way(dir === 'asc')]] : []), [NAME_KEY, way(along)], ['w.rowid', way(along)]];
    // a bound filter's index lists its books by name: the name order rides it, and so does the order that index is
    const rides = kin && (!s.key || kin.index === s.index) ? kin.index : s.index;
    return { match, held, named, kin, hid, terms, orderSql: terms.map(([expr, w]) => `${expr} ${w}`).join(', '), nameUp: !s.key && along, rides, kinRidden: !!kin && rides === kin.index };
}

// a statement over the shelf with the sets its conditions name, each found once
const withSets = (conds) => { const sets = conds.filter(c => c.cte).map(c => c.cte); return { lead: sets.length ? `WITH ${sets.map(c => c.sql).join(', ')} ` : '', setParams: paramsOf(sets) }; };

// what one row read off the facts table costs, in entries read off an index, once a shelf outgrows the page cache
const ROW_READ = 40;

/** A question's count as a statement, and its bound filter's books counted to a limit and no further. */
function shelfCount(db, Q) {
    const size = db.prepare('SELECT MAX(rowid) FROM world_facts').pluck().get() || 0;
    const boundTo = (most) => db.prepare(`SELECT COUNT(*) FROM (SELECT 1 FROM world_facts w INDEXED BY ${Q.kin.index} WHERE ${Q.kin.test.sql} LIMIT ?)`).pluck().get(most);
    const atMost = (most) => !!Q.kin && boundTo(most + 1) <= most;
    // lean: a bound filter with so few books that reading each one's row costs less than reading the table through
    const lean = Math.floor(size / ROW_READ);
    const bound = Q.kin ? boundTo(lean + 1) : null;
    const row = [...(Q.kin ? [Q.kin.test] : []), ...(Q.hid ? [Q.hid.test] : [])];
    // the flag is on the row alone: a count that needs it reads the table through, unless a bound filter is lean
    const from = Q.kin && (bound <= lean || !Q.hid) ? ` INDEXED BY ${Q.kin.index}` : Q.hid ? ' NOT INDEXED' : '';
    // the carried books are counted by their names, apart from the scan that counts the names matching
    const parts = Q.held
        ? [[from, [Q.match, ...row]], ['', [Q.held, { sql: `NOT (${Q.match.sql})`, params: Q.match.params }, ...row]]]
        : [[from, [...Q.named, ...row]]];
    const counted = parts.map(([src, conds]) => `SELECT COUNT(*) AS n FROM world_facts w${src}${whereOf(conds)}`);
    return {
        size, atMost,
        known: Q.kin && bound <= lean && !Q.match && !Q.hid ? bound : null,
        countSql: counted.length === 1 ? counted[0] : `SELECT ${counted.map(sql => `(${sql})`).join(' + ')} AS n`,
        countParams: parts.flatMap(([, conds]) => paramsOf(conds)),
    };
}

/**
 * The page queryWorlds runs, exported so its plan can be read: the window found on one index, then its rows read.
 * @returns {{ sql: string, params: any[], countSql: string, countParams: any[], known: number|null, nameUp: boolean }}
 */
export function worldPageQuery(db, { limit, after, offset = 0, counts = false, ...ask }) {
    const Q = shelfQuestion(ask);
    const { size, atMost, known, countSql, countParams } = shelfCount(db, Q);
    const conds = [...Q.named];
    if (after !== undefined) {
        if (!Q.nameUp) throw httpError(400, 'after walks the name order upward; any other order is read by offset');
        const cur = decodeCursor(after, 2, { intLast: true });
        if (!cur) throw httpError(400, 'invalid after cursor');
        conds.push({ sql: 'w.world_name >= ? COLLATE NOCASE AND (w.world_name > ? COLLATE NOCASE OR w.rowid > ?)', params: [cur[0], cur[0], cur[1]] });
    }
    // the window's reach: the books of its list a walk must find; each way of reading it is costed in rows read
    const reach = offset + limit;
    const sieve = !!Q.kin && !Q.kinRidden;
    // a bound filter under another order: few books are found and sorted, most read row by row, the rest found once as a set
    const sorted = sieve && atMost(Math.floor(Math.sqrt(reach * size / ROW_READ)));
    const rowByRow = sieve ? !atMost(Math.ceil(Math.sqrt(reach * size * ROW_READ)) - 1) : reach * ROW_READ <= size;
    const how = sorted || rowByRow ? 'test' : 'set';
    if (Q.kin) conds.push(Q.kinRidden ? Q.kin.test : Q.kin[how]);
    if (Q.hid) conds.push(Q.hid[how]);
    const { lead, setParams } = withSets(conds);
    // the window leads the join (CROSS JOIN holds it there): only its own rows are read whole, and sorted again as few
    const sql = `${lead}${WORLD_COLUMNS}, w.rowid AS rid${counts ? WORLD_COUNT_COLUMNS : ''}
        FROM (SELECT w.rowid AS rid FROM world_facts w INDEXED BY ${sorted ? Q.kin.index : Q.rides}${whereOf(conds)} ORDER BY ${Q.orderSql} LIMIT ? OFFSET ?) pg
        CROSS JOIN world_facts w ON w.rowid = pg.rid LEFT JOIN world_sources s ON s.world_name = w.world_name
        ORDER BY ${Q.orderSql}`;
    return { sql, params: [...setParams, ...paramsOf(conds), limit, offset], countSql, countParams, known, nameUp: Q.nameUp };
}

// who a book binds, asked by the name's start as the carrier search asks it, for a question that folds it in
const carriersOf = (db, q, carriers) => (q && carriers ? new Map(searchWorldCarriers(db, q).map(r => [r.name, r.matches])) : null);

/**
 * A page of the shelf: sorted, filtered by who binds a book, searched by name (and by carriers), past a cursor or an offset.
 * @returns {{ items: object[], total: number|null, limit: number, nextCursor: string|null }}
 */
export function queryWorlds(db, { q, carriers = false, sort, order, bound, limit, after, offset = 0, counts = false, placeholders = true, keep, count = true }) {
    const via = carriersOf(db, q, carriers);
    const { sql, params, countSql, countParams, known, nameUp } = worldPageQuery(db, { q, carried: via && [...via.keys()], sort, order, bound, placeholders, keep, limit, after, offset, counts });
    const rows = db.prepare(sql).all(...params);
    // a short page read from the top by offset has met the list's end: its rows are the count
    const ended = after === undefined && rows.length < limit && (rows.length > 0 || offset === 0);
    const total = count === false ? null : ended ? offset + rows.length : known ?? db.prepare(countSql).get(...countParams).n;
    const last = rows[rows.length - 1];
    // matches: the names that carried a book into a search, for a book its own name did not
    const items = rows.map(r => ({ ...worldSummary(r), ...(via ? { matches: via.get(r.name) || [] } : {}) }));
    return { items, total, limit, nextCursor: nameUp && rows.length === limit ? encodeCursor([last.name, last.rid]) : null };
}

/**
 * Where a book stands in a shelf question, counted from the top; index is null when the question leaves the book out.
 * @returns {{ index: number|null, total: number }}
 */
export function worldPlace(db, name, { q, carriers = false, sort, order, bound, placeholders = true, keep } = {}) {
    const via = carriersOf(db, q, carriers);
    const Q = shelfQuestion({ q, carried: via && [...via.keys()], sort, order, bound, placeholders, keep });
    const { known, countSql, countParams } = shelfCount(db, Q);
    const total = known ?? db.prepare(countSql).get(...countParams).n;
    const key = Q.terms.length === 3 ? Q.terms[0] : null;
    const asked = [...Q.named, ...(Q.kin ? [Q.kin.test] : []), ...(Q.hid ? [Q.hid.test] : []), { sql: 'w.world_name = ?', params: [name] }];
    const row = db.prepare(`SELECT w.rowid AS rid, w.world_name AS name${key ? `, ${key[0]} AS k` : ''} FROM world_facts w${whereOf(asked)}`).get(...paramsOf(asked));
    if (!row) return { index: null, total };
    const before = (way) => (way === 'ASC' ? '<' : '>');
    // the books ahead are a stretch of the order's index, however long: what the index lacks is met as a set, never row by row
    const filters = [...Q.named, ...(Q.kin ? [Q.kinRidden ? Q.kin.test : Q.kin.set] : []), ...(Q.hid ? [Q.hid.set] : [])];
    const cmp = before(Q.terms[Q.terms.length - 1][1]);
    // spelled as a bound on the name and then the tie, the form an index seeks; a row value is compared book by book
    const tied = { sql: `w.world_name ${cmp}= ? COLLATE NOCASE AND (w.world_name ${cmp} ? COLLATE NOCASE OR w.rowid ${cmp} ?)`, params: [row.name, row.name, row.rid] };
    // among its own key the books of an earlier name, and every book of an earlier key
    const stretches = key
        ? [[{ sql: `${key[0]} ${before(key[1])} ?`, params: [row.k] }], [{ sql: `${key[0]} = ?`, params: [row.k] }, tied]]
        : [[tied]];
    const counted = stretches.map(range => [...filters, ...range]);
    const { lead, setParams } = withSets(filters);
    const index = db.prepare(`${lead}SELECT ${counted.map(conds => `(SELECT COUNT(*) FROM world_facts w INDEXED BY ${Q.rides}${whereOf(conds)})`).join(' + ')} AS n`)
        .get(...setParams, ...counted.flatMap(paramsOf)).n;
    return { index, total };
}

/** The stored name a new book of this name would meet (its own, or a twin by case in any alphabet), else null. */
export function worldNameTaken(db, name) {
    if (worldExists(db, name)) return name;
    const twin = textMatch('world_name', name, 'equals');
    return db.prepare(`SELECT world_name FROM world_facts WHERE ${twin.sql}`).pluck().get(...twin.params) ?? null;
}

// where a book came from (world_sources): one row per world, its FK riding a rename and a delete

/** @returns {{provider: string, externalId: string, path: string|null, url: string|null, linkedAt: number}|null} */
function getWorldSource(db, name) {
    const r = db.prepare('SELECT provider, external_id, path, url, linked_at FROM world_sources WHERE world_name = ?').get(name);
    return r ? { provider: r.provider, externalId: r.external_id, path: r.path, url: r.url, linkedAt: r.linked_at } : null;
}

/**
 * Record or replace where a world came from; onlyIfMissing never overwrites a source the world has.
 * @returns {{ok: true, written: boolean}|null} null when the world does not exist
 */
export function setWorldSource(db, name, { provider, externalId, path = null, url = null }, { onlyIfMissing = false } = {}) {
    return db.transaction(() => {
        if (!worldExists(db, name)) return null;
        if (onlyIfMissing && getWorldSource(db, name)) return { ok: true, written: false };
        const now = Date.now();
        db.prepare(`INSERT INTO world_sources (world_name, provider, external_id, path, url, linked_at) VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(world_name) DO UPDATE SET provider = excluded.provider, external_id = excluded.external_id, path = excluded.path, url = excluded.url, linked_at = excluded.linked_at`)
            .run(name, String(provider), String(externalId), path == null ? null : String(path), url == null ? null : String(url), now);
        emitChange(db, { entity: 'world', op: 'updated', ids: [name], fields: ['source'] });
        return { ok: true, written: true };
    })();
}

/**
 * The shelf probe: which of a provider's keys (external ids, or paths case folded) name a book on the shelf.
 * @returns {string[]} the keys found, in input order
 */
export function probeWorldSources(db, { provider, keys }) {
    const wanted = [...new Set((keys || []).map(String))];
    if (!wanted.length || !provider) return [];
    const found = new Set(db.prepare(`
        SELECT k.value AS key FROM json_each(?) k
        WHERE EXISTS (SELECT 1 FROM world_sources s WHERE s.provider = ? AND s.external_id = k.value)
           OR EXISTS (SELECT 1 FROM world_sources s WHERE s.provider = ? AND s.path = k.value COLLATE NOCASE)`)
        .all(JSON.stringify(wanted), String(provider), String(provider)).map(r => r.key));
    return wanted.filter(k => found.has(k));
}


// the carrier search's rows per arm and form, unless asked, and the most it answers
export const CARRIERS_DEFAULT = 200;
export const CARRIERS_MAX = 1000;

/**
 * The shelf's search by who a book binds: characters, chats (own or character name) or personas whose name begins with prefix.
 * @returns {Array<{ name: string, matches: string[] }>}
 */
export function searchWorldCarriers(db, prefix, { limit = CARRIERS_DEFAULT } = {}) {
    const typed = String(prefix ?? '').trim();
    if (!typed) return [];
    const cap = Math.max(1, Math.min(CARRIERS_MAX, Number(limit) || CARRIERS_DEFAULT));
    const byWorld = new Map();
    const add = (world, label) => {
        if (!byWorld.has(world)) byWorld.set(world, new Set());
        byWorld.get(world).add(label);
    };
    // NOCASE folds ASCII alone: past it, a range per case of the first letter, each name's letters then matched by their cases
    const fold = caseFold(typed);
    const cased = (col) => (fold ? ` AND ${col} GLOB ?` : '');
    const chars = db.prepare(`SELECT cw.world_name, ch.name FROM characters ch INDEXED BY idx_characters_name_id
            JOIN char_worlds cw ON cw.char_id = ch.id
            WHERE ch.name >= ? COLLATE NOCASE AND ch.name < ? COLLATE NOCASE${cased('ch.name')} LIMIT ?`);
    const chats = db.prepare(`SELECT cw.world_name, ct.name, ch.name AS char_name FROM chats ct INDEXED BY idx_chats_name
            JOIN chat_worlds cw ON cw.chat_id = ct.id
            LEFT JOIN characters ch INDEXED BY idx_characters_id_name ON ch.id = ct.char_id
            WHERE ct.name >= ? COLLATE NOCASE AND ct.name < ? COLLATE NOCASE${cased('ct.name')} LIMIT ?`);
    const charChats = db.prepare(`SELECT cw.world_name, ct.name, ch.name AS char_name FROM characters ch INDEXED BY idx_characters_name_id
            JOIN chats ct INDEXED BY idx_chats_char_sort ON ct.char_id = ch.id
            JOIN chat_worlds cw ON cw.chat_id = ct.id
            WHERE ch.name >= ? COLLATE NOCASE AND ch.name < ? COLLATE NOCASE${cased('ch.name')} LIMIT ?`);
    const personas = db.prepare(`SELECT pw.world_name, pe.name FROM personas pe JOIN persona_worlds pw ON pw.persona_id = pe.id
            WHERE pe.name >= ? COLLATE NOCASE AND pe.name < ? COLLATE NOCASE${cased('pe.name')} LIMIT ?`);
    for (const lo of fold ? fold.starts : [typed]) {
        const hi = `${lo}\uffff`;
        const args = fold ? [lo, hi, `${fold.glob}*`, cap] : [lo, hi, cap];
        for (const r of chars.all(...args)) add(r.world_name, r.name);
        for (const r of chats.all(...args)) add(r.world_name, `${r.char_name || '?'}: ${r.name}`);
        for (const r of charChats.all(...args)) add(r.world_name, `${r.char_name || '?'}: ${r.name}`);
        for (const r of personas.all(...args)) add(r.world_name, `${r.name} (persona)`);
    }
    return [...byWorld.entries()].map(([name, matches]) => ({ name, matches: [...matches] }));
}

// the entry search's page, unless asked, the most it answers, and the newest matches it ranks
export const ENTRY_SEARCH_DEFAULT = 50;
export const ENTRY_SEARCH_MAX = 500;
export const ENTRY_SEARCH_RANKED = 10000;

// ranked among the newest matches alone; the page's marks read in one pass of the match, each row reached by its id
export const ENTRY_SEARCH_SQL = `
        WITH hit AS (SELECT rowid AS rid, bm25(world_entries_fts, 4.0, 1.0) AS rk FROM world_entries_fts
                     WHERE world_entries_fts MATCH @match ORDER BY rowid DESC LIMIT @ranked),
             page AS MATERIALIZED (SELECT rid, rk FROM hit ORDER BY rk, rid LIMIT @lim OFFSET @off),
             marked AS MATERIALIZED (SELECT rowid AS rid, highlight(world_entries_fts, 0, '<mark>', '</mark>') AS title_mark,
                    snippet(world_entries_fts, 1, '<mark>', '</mark>', '…', 14) AS snip FROM world_entries_fts
                WHERE world_entries_fts MATCH @match AND rowid BETWEEN (SELECT MIN(rid) FROM page) AND (SELECT MAX(rid) FROM page)
                  AND +rowid IN (SELECT rid FROM page))
        SELECT e.world_name, e.uid, e.comment, e.enabled, json_extract(e.data, '$.key[0]') AS first_key, marked.title_mark, marked.snip
        FROM page JOIN world_entries e ON e.id = page.rid LEFT JOIN marked ON marked.rid = page.rid
        ORDER BY page.rk, page.rid
`;

/**
 * Every book's entries whose title or content hold each word typed (each a prefix), the best first; a title weighs four times its content.
 * @returns {{items: object[], total: number|null, limit: number, offset: number, capped: boolean}}
 */
export function searchWorldEntries(db, { q, limit = ENTRY_SEARCH_DEFAULT, offset = 0, count = true } = {}) {
    const lim = Number.isInteger(limit) && limit > 0 ? Math.min(limit, ENTRY_SEARCH_MAX) : ENTRY_SEARCH_DEFAULT;
    const off = Number.isInteger(offset) && offset > 0 ? offset : 0;
    const match = ftsWordsQuery(q);
    // a text of no words matches nothing, rather than every entry
    if (!match) return { items: [], total: count === false ? null : 0, limit: lim, offset: off, capped: false };
    const total = count === false ? null : db.prepare('SELECT COUNT(*) n FROM world_entries_fts WHERE world_entries_fts MATCH ?').get(match).n;
    const capped = total !== null ? total > ENTRY_SEARCH_RANKED
        : db.prepare('SELECT COUNT(*) n FROM (SELECT 1 FROM world_entries_fts WHERE world_entries_fts MATCH ? LIMIT ?)').get(match, ENTRY_SEARCH_RANKED + 1).n > ENTRY_SEARCH_RANKED;
    const items = db.prepare(ENTRY_SEARCH_SQL).all({ match, ranked: ENTRY_SEARCH_RANKED, lim, off }).map(r => ({
        world: r.world_name,
        uid: r.uid,
        title: typeof r.comment === 'string' ? r.comment : '',
        titleMarked: typeof r.title_mark === 'string' ? r.title_mark : '',
        firstKey: typeof r.first_key === 'string' ? r.first_key : null,
        snippet: typeof r.snip === 'string' ? r.snip : '',
        enabled: r.enabled === 1,
    }));
    return { items, total, limit: lim, offset: off, capped };
}

// the two id-to-name reads of a book's reach; INDEXED BY since the planner never rates (id, name) covering on a generated column
export const WORLD_USAGE_SQL = {
    chars: `SELECT cw.char_id AS id, ch.name FROM char_worlds cw
            LEFT JOIN characters ch INDEXED BY idx_characters_id_name ON ch.id = cw.char_id
            WHERE cw.world_name = ? ORDER BY cw.pos`,
    chats: `SELECT ct.id, ct.name, ct.char_id AS charId, ch.name AS charName FROM chat_worlds cw JOIN chats ct ON ct.id = cw.chat_id
            LEFT JOIN characters ch INDEXED BY idx_characters_id_name ON ch.id = ct.char_id
            WHERE cw.world_name = ? ORDER BY ct.sort_at DESC`,
    // a placeholder's linked characters whose card carries entries; the joins run as written, so k, the lorebook index, is asked before c, the card
    sources: `SELECT c.id, c.name, json_extract(c.card, '$.data.character_book.name') AS book,
                json_array_length(c.card, '$.data.character_book.entries') AS entries
            FROM char_worlds cw CROSS JOIN characters x ON x.id = cw.char_id
                CROSS JOIN characters k INDEXED BY idx_characters_lorebook ON k.has_lorebook = 1 AND k.rowid = x.rowid
                CROSS JOIN characters c ON c.rowid = x.rowid
            WHERE cw.world_name = ? AND json_array_length(c.card, '$.data.character_book.entries') > 0
            LIMIT ?`,
};

const PLACEHOLDER_SOURCES_MAX = 12;

// the first of them that hold entries, the most entries first, and whether there are more
function placeholderSources(db, name) {
    const rows = db.prepare(WORLD_USAGE_SQL.sources).all(name, PLACEHOLDER_SOURCES_MAX + 1);
    const sources = rows.slice(0, PLACEHOLDER_SOURCES_MAX)
        .map(r => ({ id: r.id, name: r.name, book: typeof r.book === 'string' && r.book.trim() ? r.book.trim() : null, entries: r.entries }))
        .sort((a, b) => b.entries - a.entries || String(a.name).localeCompare(String(b.name)));
    return { sources, moreSources: rows.length > PLACEHOLDER_SOURCES_MAX };
}

/** One world's whole reach by its name (every binding table indexes it); null when there is no such world. */
export function worldUsageOf(db, name) {
    const w = db.prepare('SELECT world_name AS name, entry_count, imported_at, created_at, updated_at, placeholder FROM world_facts WHERE world_name = ?').get(name);
    if (!w) return null;
    return {
        ...(w.placeholder ? placeholderSources(db, w.name) : {}),
        name: w.name, missing: false, placeholder: !!w.placeholder, entryCount: w.entry_count,
        importedAt: w.imported_at, createdAt: w.created_at, updatedAt: w.updated_at,
        chars: db.prepare(WORLD_USAGE_SQL.chars).all(w.name),
        chats: db.prepare(WORLD_USAGE_SQL.chats).all(w.name),
        global: !!db.prepare('SELECT 1 FROM global_worlds WHERE world_name = ?').get(w.name),
        personas: db.prepare(`SELECT pw.persona_id AS id, pe.name FROM persona_worlds pw JOIN personas pe ON pe.id = pw.persona_id
            WHERE pw.world_name = ? ORDER BY pw.pos`).all(w.name),
    };
}

/**
 * Delete a world, its entries and bindings following by FK cascade, a preset rule naming it going too.
 * @returns {{ unbound: number }|null} null when there was no such world
 */
export function deleteWorld(db, name) {
    return db.transaction(() => {
        if (!worldExists(db, name)) return null;
        const unbound = countBindings(db, name);
        const heads = headCarriersOf(db, name);
        db.prepare('DELETE FROM worlds WHERE name = ?').run(name);
        forgetBookRules(db, name);
        emitChange(db, { entity: 'world', op: 'deleted', ids: [name] });
        // the cascade took their head book, so the next one is their extensions.world now
        if (heads.length) reportCharactersUpdated(db, heads, ['extensions.world']);
        return { unbound };
    })();
}

export function getWorld(db, name) {
    // the doc is the book: it is read whether or not its facts row is there to say more
    const row = db.prepare(`SELECT w.name, w.data, f.entry_count, f.updated_at, f.placeholder
        FROM worlds w LEFT JOIN world_facts f ON f.world_name = w.name WHERE w.name = ?`).get(name);
    if (!row) return null;
    const meta = JSON.parse(row.data);
    const entries = {};
    for (const e of db.prepare('SELECT uid, data FROM world_entries WHERE world_name = ? ORDER BY uid').all(name)) {
        entries[String(e.uid)] = JSON.parse(e.data);
    }
    return { name: row.name, data: { ...meta, entries }, entryCount: row.entry_count ?? Object.keys(entries).length, updatedAt: row.updated_at, placeholder: !!row.placeholder, source: getWorldSource(db, name) };
}

// the entries as a write stores them and a read composes them (by uid), so a file keyed by name matches its stored copy
const worldHash = (data) => {
    const entries = data?.entries && typeof data.entries === 'object' ? data.entries : {};
    return crc32(Buffer.from(JSON.stringify(Object.fromEntries(resolveEntries(entries).sort(([a], [b]) => a - b))), 'utf8'));
};

/**
 * A book under its trimmed name, as link writers trim: absent or placeholder takes it, same entries reuse it, else the next free "Name (N)".
 * @param {(name: string) => boolean} [opts.replaces] a held name this import writes over in place (a migration re-run heals its own)
 * @returns {string} the name the book is stored under
 */
export function importWorld(db, rawName, data, { replaces = null } = {}) {
    const name = String(rawName ?? '').trim() || String(rawName ?? '');
    if (replaces?.(name)) { upsertWorld(db, name, data, { imported: true }); return name; }
    const existing = getWorld(db, name);
    // a placeholder is the slot this book was waited for in: fill it, never mint "Name (2)"
    if (!existing || existing.placeholder) { upsertWorld(db, name, data, { imported: true }); return name; }
    if (worldHash(existing.data) === worldHash(data)) return name;
    for (let n = 2; ; n++) {
        const candidate = `${name} (${n})`;
        const clash = getWorld(db, candidate);
        if (!clash) { upsertWorld(db, candidate, data, { imported: true }); return candidate; }
        if (worldHash(clash.data) === worldHash(data)) return candidate;
    }
}

/**
 * One entry as stored, without composing the book around it.
 * @returns {object|null} null when the world, the entry or a readable blob is missing
 */
export function getWorldEntry(db, name, uid) {
    const row = db.prepare('SELECT data FROM world_entries WHERE world_name = ? AND uid = ?').get(name, uid);
    if (!row) return null;
    try { return JSON.parse(row.data); } catch { return null; }
}

/** Write one entry, merging over whats stored: absent keeps a field, null or empty clears it (ST's "inherit the global"). */
export function upsertWorldEntry(db, name, uid, entry) {
    if (!worldExists(db, name)) return false;
    const existing = getWorldEntry(db, name, uid);
    const data = { ...(existing || {}), ...entry, uid };
    db.transaction(() => {
        db.prepare(ENTRY_UPSERT_SQL).run(name, uid, JSON.stringify(data));
        emitChange(db, { entity: 'worldEntry', op: existing ? 'updated' : 'created', world: name, ids: [uid] });
    })();
    return true;
}

export function createWorldEntry(db, name, entry) {
    if (!worldExists(db, name)) return null;
    return db.transaction(() => {
        const next = db.prepare('SELECT COALESCE(MAX(uid) + 1, 0) AS uid FROM world_entries WHERE world_name = ?').get(name).uid;
        upsertWorldEntry(db, name, next, entry);
        return next;
    })();
}

export function deleteWorldEntry(db, name, uid) {
    return db.transaction(() => {
        const changed = db.prepare('DELETE FROM world_entries WHERE world_name = ? AND uid = ?').run(name, uid).changes > 0;
        if (changed) emitChange(db, { entity: 'worldEntry', op: 'deleted', world: name, ids: [uid] });
        return changed;
    })();
}
