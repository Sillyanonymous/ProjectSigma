// the four lore-binding scopes as one shape: an ordered list of world names, each an FK to worlds; every writer comes through here
import { emitChange, reportCharactersUpdated, runWithRequest, RECORD_IDS_MAX } from './changes.js';
import { httpError } from '../lib/http-error.js';
import { rewritePresetRules, PRESET_LOREBOOK_FIELDS } from './documents-store.js';

const SCOPES = Object.freeze({
    char: { table: 'char_worlds', key: 'char_id', carrier: { table: 'characters', key: 'id', stamp: false } },
    chat: { table: 'chat_worlds', key: 'chat_id', carrier: { table: 'chats', key: 'id', stamp: true } },
    persona: { table: 'persona_worlds', key: 'persona_id', carrier: null },
    global: { table: 'global_worlds', key: null, carrier: null },
});

function scopeOf(scope) {
    const s = SCOPES[scope];
    if (!s) throw new Error(`unknown world scope: ${scope}`);
    return s;
}

/** Trim, drop blanks, dedupe, keep order. */
function cleanWorldNames(v) {
    return [...new Set((Array.isArray(v) ? v : []).map(w => String(w).trim()).filter(Boolean))];
}

/** A replace's whole list: anything but an array of non-empty names is a 400, before anything is written. */
export function putWorldNames(v) {
    if (!Array.isArray(v) || !v.every(w => typeof w === 'string' && w)) throw httpError(400, 'worlds must be an array of names');
    return cleanWorldNames(v);
}

/** An apply verb's add or remove: absent is none, anything but a list of names a 400 naming it (as /tags/apply refuses). */
export function applyWorldNames(v, label) {
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v) || !v.every(w => typeof w === 'string')) throw httpError(400, `${label} must be an array of lorebook names`);
    return cleanWorldNames(v);
}

export function worldExists(db, name) {
    return !!db.prepare('SELECT 1 FROM worlds WHERE name = ?').get(name);
}

/** The one place a world row is born without a book: an empty placeholder, filled in place when a book of that name arrives. */
export function ensureWorld(db, name) {
    return db.transaction(() => {
        if (worldExists(db, name)) return false;
        // the insert births the facts row, stamped; the mint flags it a placeholder
        db.prepare("INSERT INTO worlds (name, data) VALUES (?, '{}')").run(name);
        db.prepare('UPDATE world_facts SET placeholder = 1 WHERE world_name = ?').run(name);
        emitChange(db, { entity: 'world', op: 'created', ids: [name], placeholder: true });
        return true;
    })();
}

// a foreign key's refusal: the plain one, and RESTRICT's, which SQLite raises as a trigger's
const heldByForeignKey = (e) => e?.code === 'SQLITE_CONSTRAINT_FOREIGNKEY' || (e?.code === 'SQLITE_CONSTRAINT_TRIGGER' && /FOREIGN KEY/.test(e.message || ''));

const UNBOUND_SQL = Object.values(SCOPES).map(s => `NOT EXISTS (SELECT 1 FROM ${s.table} b WHERE b.world_name = worlds.name)`).join(' AND ');

/**
 * A placeholder is a name something binds: these names' placeholders that nothing binds any more go, read off the binding rows.
 * @returns {string[]} the names that went
 */
export function dropLonePlaceholders(db, names) {
    if (!db.inTransaction) throw new Error('dropLonePlaceholders runs inside the transaction of the write it follows');
    const gone = [];
    let flagged = null;
    let drop = null;
    for (const name of new Set(names)) {
        // a book is told apart on its facts row first: the delete compiles every cascade of the table, and few names need it
        flagged ??= db.prepare('SELECT 1 FROM world_facts WHERE world_name = ? AND placeholder = 1');
        if (!flagged.get(name)) continue;
        drop ??= db.prepare(`DELETE FROM worlds WHERE name = ? AND (SELECT placeholder FROM world_facts WHERE world_name = worlds.name) = 1
            AND NOT EXISTS (SELECT 1 FROM world_entries e WHERE e.world_name = worlds.name) AND ${UNBOUND_SQL}`);
        let went = 0;
        // an extension's table may hold the name by a foreign key that refuses at once: the placeholder stays, and the write it follows stands
        try { went = drop.run(name).changes; } catch (e) { if (!heldByForeignKey(e)) throw e; }
        if (!went) continue;
        forgetBookRules(db, name);
        // no tab asked for this, the one whose write it follows included: reported with no origin, every tab hears it
        runWithRequest({ clientId: null }, () => emitChange(db, { entity: 'world', op: 'deleted', ids: [name] }));
        gone.push(name);
    }
    return gone;
}

/** A gone book's saved filter rules go too, unless a book of that name in another case still answers them. */
export function forgetBookRules(db, name) {
    if (db.prepare('SELECT 1 FROM world_facts WHERE world_name = ? COLLATE NOCASE').get(name)) return 0;
    return rewritePresetRules(db, PRESET_LOREBOOK_FIELDS, name, null);
}

// what a carrier's delete unbinds by cascade; a character takes its chats' bindings with its own
const CASCADED_SQL = {
    char: ['SELECT world_name FROM char_worlds WHERE char_id IN (SELECT value FROM json_each(@ids))',
        'SELECT b.world_name FROM chats c CROSS JOIN chat_worlds b ON b.chat_id = c.id WHERE c.char_id IN (SELECT value FROM json_each(@ids))'],
    chat: ['SELECT world_name FROM chat_worlds WHERE chat_id IN (SELECT value FROM json_each(@ids))'],
    persona: ['SELECT world_name FROM persona_worlds WHERE persona_id IN (SELECT value FROM json_each(@ids))'],
};

/** The placeholders a set of carriers binds, read before their delete: its cascade takes the rows that named them. */
export function placeholdersBoundBy(db, scope, ids) {
    if (!ids.length) return [];
    return db.prepare(`SELECT DISTINCT f.world_name FROM (${CASCADED_SQL[scope].join(' UNION ')}) b
        CROSS JOIN world_facts f ON f.world_name = b.world_name WHERE f.placeholder = 1`).pluck().all({ ids: JSON.stringify(ids) });
}

// import paths mint placeholders for names with no book; API verbs only see names the pickers offered, so an unknown one is refused
function resolveNames(db, names, ensure) {
    for (const name of names) {
        if (ensure) ensureWorld(db, name);
        else if (!worldExists(db, name)) throw httpError(400, `no lorebook named "${name}"`);
    }
}

/** How many bindings, across the four scopes, name a world. */
export function countBindings(db, name) {
    let n = 0;
    for (const s of Object.values(SCOPES)) n += db.prepare(`SELECT COUNT(*) n FROM ${s.table} WHERE world_name = ?`).get(name).n;
    return n;
}

// a chat's binding write is an edit of the chat; a character's or persona's is a relation row and leaves its stamp
function touch(db, s, id, now) {
    if (s.carrier?.stamp && id) db.prepare(`UPDATE ${s.carrier.table} SET updated_at = ? WHERE ${s.carrier.key} = ?`).run(now, id);
}

// a character's head book is its card's extensions.world, so moving it reports the character (a worldLink record reaches no character patcher)
const headOfChar = (db, id) => db.prepare('SELECT world_name FROM char_worlds WHERE char_id = ? ORDER BY pos LIMIT 1').get(id)?.world_name ?? null;
function reportHeadMoved(db, scope, id, before) {
    if (scope === 'char' && id && headOfChar(db, id) !== before) reportCharactersUpdated(db, [id], ['extensions.world']);
}

/** The characters whose head book a world is: read before a rename or a delete moves their extensions.world. */
export function headCarriersOf(db, name) {
    return db.prepare(`SELECT cw.char_id AS id FROM char_worlds cw WHERE cw.world_name = ?
        AND cw.pos = (SELECT MIN(pos) FROM char_worlds h WHERE h.char_id = cw.char_id)`).all(name).map(r => r.id);
}

/** The ordered names bound at one scope (id ignored for global). */
export function listWorldsFor(db, scope, id) {
    const s = scopeOf(scope);
    const rows = s.key
        ? db.prepare(`SELECT world_name FROM ${s.table} WHERE ${s.key} = ? ORDER BY pos`).all(id)
        : db.prepare(`SELECT world_name FROM ${s.table} ORDER BY pos`).all();
    return rows.map(r => r.world_name);
}

/**
 * Every list of one keyed scope in one read, grouped by carrier, its live name inlined (null for an orphan link).
 * @returns {Array<{id: string, name: string|null, worlds: string[]}>}
 */
export function listAllWorldsFor(db, scope) {
    const s = scopeOf(scope);
    if (!s.key) return [{ id: null, name: null, worlds: listWorldsFor(db, scope) }];
    const nameJoin = s.carrier
        ? `LEFT JOIN ${s.carrier.table} t ON t.${s.carrier.key} = b.${s.key}`
        : '';
    const rows = db.prepare(`
        SELECT b.${s.key} AS id, b.world_name, ${s.carrier ? 't.name' : 'NULL'} AS name
        FROM ${s.table} b ${nameJoin}
        ORDER BY b.${s.key}, b.pos`).all();
    const grouped = new Map();
    for (const r of rows) {
        if (!grouped.has(r.id)) grouped.set(r.id, { id: r.id, name: r.name ?? null, worlds: [] });
        grouped.get(r.id).worlds.push(r.world_name);
    }
    return [...grouped.values()];
}

/** The head of the list: what a card carries as extensions.world, what a chat's JSONL header carries as world_info. */
export function headWorldFor(db, scope, id) {
    return listWorldsFor(db, scope, id)[0] || null;
}

/** Replace the whole list (the PUT shape; putWorldNames refuses a malformed one). Returns the cleaned list that was written. */
export function replaceWorldsFor(db, scope, id, names, { ensure = false } = {}) {
    const s = scopeOf(scope);
    const list = putWorldNames(names);
    db.transaction(() => {
        resolveNames(db, list, ensure);
        const before = scope === 'char' ? headOfChar(db, id) : null;
        // the list's difference alone is written: a name that left goes, one that stays keeps its row, a moved one takes its place
        const kept = JSON.stringify(list);
        const left = (s.key
            ? db.prepare(`DELETE FROM ${s.table} WHERE ${s.key} = ? AND world_name NOT IN (SELECT value FROM json_each(?)) RETURNING world_name`).all(id, kept)
            : db.prepare(`DELETE FROM ${s.table} WHERE world_name NOT IN (SELECT value FROM json_each(?)) RETURNING world_name`).all(kept)).map(r => r.world_name);
        const put = s.key
            ? db.prepare(`INSERT INTO ${s.table} (${s.key}, world_name, pos) VALUES (?, ?, ?)
                ON CONFLICT(${s.key}, world_name) DO UPDATE SET pos = excluded.pos WHERE pos IS NOT excluded.pos`)
            : db.prepare(`INSERT INTO ${s.table} (world_name, pos) VALUES (?, ?)
                ON CONFLICT(world_name) DO UPDATE SET pos = excluded.pos WHERE pos IS NOT excluded.pos`);
        list.forEach((w, i) => (s.key ? put.run(id, w, i) : put.run(w, i)));
        touch(db, s, id, Date.now());
        emitChange(db, { entity: 'worldLink', op: 'updated', scope, ids: s.key ? [id] : [] });
        reportHeadMoved(db, scope, id, before);
        dropLonePlaceholders(db, left);
    })();
    return list;
}

/**
 * Atomic add/remove: appends after the tail, removes by name, never reading the list to change it. Reports only real changes.
 * @returns {{ added: string[], removed: string[] }}
 */
export function applyWorldsFor(db, scope, id, { add = [], remove = [], ensure = false } = {}) {
    const s = scopeOf(scope);
    const addNames = cleanWorldNames(add);
    const removeNames = cleanWorldNames(remove);
    let out;
    db.transaction(() => {
        resolveNames(db, addNames, ensure);
        const before = scope === 'char' ? headOfChar(db, id) : null;
        out = linkRows(db, s, linkStatements(db, s), id, addNames, removeNames);
        if (out.added.length || out.removed.length) {
            emitChange(db, { entity: 'worldLink', op: 'updated', scope, ids: s.key ? [id] : [] });
            reportHeadMoved(db, scope, id, before);
            dropLonePlaceholders(db, out.removed);
        }
    })();
    return out;
}

// each is prepared when it first runs: a statement on a binding table compiles its count trigger with it
function linkStatements(db, s) {
    let ins = null;
    let del = null;
    return {
        ins: () => (ins ??= s.key
            ? db.prepare(`INSERT OR IGNORE INTO ${s.table} (${s.key}, world_name, pos)
                VALUES (?, ?, (SELECT COALESCE(MAX(pos), -1) + 1 FROM ${s.table} WHERE ${s.key} = ?))`)
            : db.prepare(`INSERT OR IGNORE INTO ${s.table} (world_name, pos)
                VALUES (?, (SELECT COALESCE(MAX(pos), -1) + 1 FROM ${s.table}))`)),
        del: () => (del ??= s.key
            ? db.prepare(`DELETE FROM ${s.table} WHERE ${s.key} = ? AND world_name = ?`)
            : db.prepare(`DELETE FROM ${s.table} WHERE world_name = ?`)),
    };
}

// one carrier's appends and removes with its stamp, reported by the caller (once a carrier, or once a batch)
function linkRows(db, s, stmts, id, addNames, removeNames) {
    const added = [];
    const removed = [];
    for (const w of addNames) { if ((s.key ? stmts.ins().run(id, w, id) : stmts.ins().run(w)).changes) added.push(w); }
    for (const w of removeNames) { if ((s.key ? stmts.del().run(id, w) : stmts.del().run(w)).changes) removed.push(w); }
    if (added.length || removed.length) touch(db, s, id, Date.now());
    return { added, removed };
}

// a batch's carriers in one record; past RECORD_IDS_MAX it reads as all, as a character write's report does
function reportLinksUpdated(db, scope, ids) {
    if (!ids.length) return;
    emitChange(db, ids.length > RECORD_IDS_MAX
        ? { entity: 'worldLink', op: 'updated', scope, all: true }
        : { entity: 'worldLink', op: 'updated', scope, ids: [...ids] });
}

/**
 * applyWorldsFor over many carriers (char or chat), one transaction reported once; an unknown id is skipped, a name with no book a 400 before anything lands.
 * @returns {{touched: number, affected: string[], skipped: string[], deltas: Array<{charId?: string, chatId?: string, added: string[], removed: string[]}>}}
 */
export function applyWorldsBatch(db, scope, ids, { add = [], remove = [], ensure = false } = {}) {
    const s = scopeOf(scope);
    if (!s.carrier) throw new Error(`world scope ${scope} has no carrier rows to batch over`);
    const idKey = scope === 'chat' ? 'chatId' : 'charId';
    const addNames = cleanWorldNames(add);
    const removeNames = cleanWorldNames(remove);
    const exists = db.prepare(`SELECT 1 FROM ${s.carrier.table} WHERE ${s.carrier.key} = ?`);
    const skipped = [];
    const touched = [];
    const deltas = [];
    const moved = [];
    const headsMoved = [];
    db.transaction(() => {
        let stmts = null;
        for (const rawId of ids) {
            // no filename tolerance: an unknown id lands in skipped, never in a strip
            const id = String(rawId);
            if (!exists.get(id)) { skipped.push(id); continue; }
            if (!stmts) {
                resolveNames(db, addNames, ensure);
                stmts = linkStatements(db, s);
            }
            const before = scope === 'char' ? headOfChar(db, id) : null;
            const { added, removed } = linkRows(db, s, stmts, id, addNames, removeNames);
            if (added.length || removed.length) {
                deltas.push({ [idKey]: id, added, removed });
                moved.push(id);
                if (scope === 'char' && headOfChar(db, id) !== before) headsMoved.push(id);
            }
            touched.push(id);
        }
        reportLinksUpdated(db, scope, moved);
        if (headsMoved.length) reportCharactersUpdated(db, headsMoved, ['extensions.world']);
        if (deltas.some(d => d.removed.length)) dropLonePlaceholders(db, removeNames);
    })();
    return { touched: touched.length, affected: touched, skipped, deltas };
}

/**
 * The head slot, the interchange verb: a name moves to the head, '' or null unlinks the head only. extensions.world and world_info write here.
 * @returns {boolean} whether the list changed
 */
export function setHeadWorldFor(db, scope, id, name, { ensure = true } = {}) {
    const s = scopeOf(scope);
    if (!s.key) throw new Error('the global list has no head slot');
    const target = typeof name === 'string' ? name.trim() : '';
    return db.transaction(() => {
        if (target) resolveNames(db, [target], ensure);
        const head = db.prepare(`SELECT world_name, pos FROM ${s.table} WHERE ${s.key} = ? ORDER BY pos LIMIT 1`).get(id);
        if (!target) {
            if (!head) return false;
            db.prepare(`DELETE FROM ${s.table} WHERE ${s.key} = ? AND world_name = ?`).run(id, head.world_name);
            touch(db, s, id, Date.now());
            emitChange(db, { entity: 'worldLink', op: 'updated', scope, ids: [id] });
            reportHeadMoved(db, scope, id, head.world_name);
            dropLonePlaceholders(db, [head.world_name]);
            return true;
        }
        if (head?.world_name === target) return false;
        const newPos = head ? head.pos - 1 : 0;
        db.prepare(`INSERT INTO ${s.table} (${s.key}, world_name, pos) VALUES (?, ?, ?)
            ON CONFLICT(${s.key}, world_name) DO UPDATE SET pos = excluded.pos`).run(id, target, newPos);
        touch(db, s, id, Date.now());
        emitChange(db, { entity: 'worldLink', op: 'updated', scope, ids: [id] });
        reportHeadMoved(db, scope, id, head?.world_name ?? null);
        return true;
    })();
}

// a rename onto a name a carrier already has would collide on the PK, so that row goes first; a plain remove leaves the presets
function sweepRename(db, from, to) {
    let n = 0;
    const carriers = {};
    for (const [scope, s] of Object.entries(SCOPES)) {
        const ids = s.key ? new Set(db.prepare(`SELECT ${s.key} AS id FROM ${s.table} WHERE world_name = ?`).all(from).map(r => r.id)) : null;
        n += (s.key
            ? db.prepare(`DELETE FROM ${s.table} WHERE world_name = ?
                AND ${s.key} IN (SELECT ${s.key} FROM ${s.table} WHERE world_name = ?)`)
            : db.prepare(`DELETE FROM ${s.table} WHERE world_name = ?
                AND EXISTS (SELECT 1 FROM ${s.table} WHERE world_name = ?)`)).run(from, to).changes;
        n += db.prepare(`UPDATE ${s.table} SET world_name = ? WHERE world_name = ?`).run(to, from).changes;
        if (ids?.size) carriers[scope] = [...ids];
    }
    rewritePresetRules(db, PRESET_LOREBOOK_FIELDS, from, to);
    return { n, carriers };
}
function sweepRemove(db, name) {
    let n = 0;
    const carriers = {};
    for (const [scope, s] of Object.entries(SCOPES)) {
        const rows = db.prepare(`DELETE FROM ${s.table} WHERE world_name = ?${s.key ? ` RETURNING ${s.key} AS id` : ''}`)[s.key ? 'all' : 'run'](name);
        if (s.key) { n += rows.length; if (rows.length) carriers[scope] = rows.map(r => r.id); } else n += rows.changes;
    }
    return { n, carriers };
}
function settleSweep(db, carriers) {
    const now = Date.now();
    for (const id of carriers.chat || []) touch(db, SCOPES.chat, id, now);
    if (carriers.char?.length) reportCharactersUpdated(db, carriers.char, ['extensions.world']);
}

/**
 * Re-point every binding naming a world onto an existing book, or drop them all, across the four tables in one transaction.
 * @param {object} op { rename: { from, to } } or { remove: name }
 * @returns {number} rows touched
 */
export function sweepWorldName(db, { rename, remove } = {}) {
    if (rename && typeof rename.from === 'string' && typeof rename.to === 'string') {
        if (!worldExists(db, rename.to)) throw httpError(400, `no lorebook named "${rename.to}"`);
        // onto itself there is nothing to point anywhere, and the collision delete would take every binding
        if (rename.from === rename.to) return 0;
        return db.transaction(() => {
            const { n, carriers } = sweepRename(db, rename.from, rename.to);
            if (n) emitChange(db, { entity: 'worldLink', op: 'updated', all: true, world: rename.from, to: rename.to });
            settleSweep(db, carriers);
            dropLonePlaceholders(db, [rename.from]);
            return n;
        })();
    }
    if (typeof remove === 'string' && remove) {
        return db.transaction(() => {
            const { n, carriers } = sweepRemove(db, remove);
            if (n) emitChange(db, { entity: 'worldLink', op: 'updated', all: true, world: remove });
            settleSweep(db, carriers);
            dropLonePlaceholders(db, [remove]);
            return n;
        })();
    }
    throw httpError(400, 'sweep needs {rename: {from, to}} or {remove: name}');
}

/**
 * Rename a world, its entries and bindings following by ON UPDATE CASCADE; refuses a taken name.
 * @returns {{ touched: number }|null} null when the world does not exist
 */
export function renameWorld(db, from, to) {
    const target = typeof to === 'string' ? to.trim() : '';
    if (!target) throw httpError(400, 'new name required');
    if (!db.prepare('SELECT 1 FROM worlds WHERE name = ?').get(from)) return null;
    if (target === from) return { touched: 0 };
    if (db.prepare('SELECT 1 FROM worlds WHERE name = ?').get(target)) {
        throw httpError(409, 'a world with that name already exists');
    }
    return db.transaction(() => {
        const touched = countBindings(db, from);
        const heads = headCarriersOf(db, from);
        // an ST-shaped world may carry its own name inside the meta blob; it follows the row
        db.prepare(`UPDATE worlds SET name = ?,
            data = CASE WHEN json_type(data, '$.name') IS NOT NULL THEN json_set(data, '$.name', ?) ELSE data END
            WHERE name = ?`).run(target, target, from);
        rewritePresetRules(db, PRESET_LOREBOOK_FIELDS, from, target);
        emitChange(db, { entity: 'world', op: 'updated', ids: [from], to: target });
        if (heads.length) reportCharactersUpdated(db, heads, ['extensions.world']);
        return { touched };
    })();
}
