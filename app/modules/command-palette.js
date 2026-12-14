// The command palette: one field for the whole app. Its key (the one under Esc by default) or the menu's first item opens it.
import * as CoreAPI from './core-api.js';
import { runCommand, listCommands } from './ext-registry.js';
import { rankEntries, rankKind, countKinds, groupLabel, pushRecent, readRecent, matchScore, emptyText, partialText } from './command-palette-model.js';
import { setActivePersona } from './personas.js';

const SEARCH_MS = 60;
// a letter or two names most of a library's words, so the card and message searches wait for a third
const INSIDE_MIN = 3;
const PREVIEW_MIN_WIDTH = 900;
// how many of a row's own lines its preview lists before it says how many more
const PREVIEW_LINES = 14;
const RECENT_KEY = 'cl-palette-recent';
const OWN_MENU_ITEM = 'commandPaletteMenuBtn';
// a group opened from its heading asks its list a page of this many at a time
const GROUP_PAGE = 50;
// what the quick search asks of each list the server answers: an answer this long may hold more
const ASKED = { character: 6, chat: 4, message: 4, lorebook: 4, entry: 4, tag: 4 };

let el = null, box = null, input = null, list = null, previewEl = null, chipEl = null, footEl = null;
let shown = [];
let at = 0;
let seq = 0;
let timer = 0;
let served = {};
// the text the server's rows were asked for: rows from an older text count only where their own words match
let servedFor = '';
let moreSeq = 0;
// the text the shown rows were drawn for: an Enter after a newer text redraws before it picks
let shownFor = null;
let activePersona = null;
// null while searching, else the open mode: 'actions', 'arg' or 'group'; prev is the group an actions or arg mode came from
let mode = null;
let searchText = '';
// the kinds whose quick answer came back full, and the headings that offer more than they show
let servedFull = new Set();
let drillable = new Set();
// the row a step back highlights again
let pendingId = null;
// the requests still out for the current text, and whether one failed: an empty list says which
let waiting = 0;
let failed = false;
// the current text's search requests: a new text or a close aborts them, so the server skips what nobody waits for
let searchCtl = null;
// when the list last changed hands (the palette opened, a mode opened): the click ending the double-click that did it picks nothing
let turnedAt = 0;
// what held the focus when a screen's picker opened, handed it back as the picker closes
let returnTo = null;

const esc = (s) => CoreAPI.escapeHtml(s ?? '');
const thumb = (id) => (id ? CoreAPI.getCharacterAvatarSmallThumbUrl(id) || '' : '');

// ========================================
// THE RESULTS
// ========================================

async function getJson(path, signal) {
    try {
        const resp = await CoreAPI.apiRequest(path, 'GET', null, signal ? { signal } : undefined);
        return resp.ok ? await resp.json() : null;
    } catch {
        return null;
    }
}

function characterEntry(c) {
    return {
        kind: 'character', id: `char:${c.id}`, title: c.name || 'Unnamed', note: c.creator ? `by ${c.creator}` : '',
        pic: thumb(c.id), served: true, ref: { id: c.id }, data: c,
        run: () => runCommand('character.open', { id: c.id }),
        actions: () => characterActions(c),
    };
}

async function characterActions(c) {
    const char = await CoreAPI.ensureCharacterById(c.id);
    const fav = !!(char?.fav ?? c.fav);
    const linked = !!(CoreAPI.getProviderLinkInfo(char || c)?.fullPath);
    return [
        { title: 'Open', icon: 'fa-solid fa-id-card', run: () => runCommand('character.open', { id: c.id }) },
        { title: 'Chat', icon: 'fa-solid fa-comments', run: () => char && CoreAPI.openConversationForCharacter(char) },
        { title: fav ? 'Remove from favorites' : 'Add to favorites', icon: 'fa-solid fa-star', run: () => runCommand('character.favorite', { ids: [c.id], value: !fav }) },
        { title: 'Add a tag', icon: 'fa-solid fa-tag', arg: { kind: 'tag', title: `Add a tag to ${c.name || 'this character'}`, free: true, run: (tag) => runCommand('tags.apply', { ids: [c.id], add: [tag] }) } },
        { title: 'Add to a playlist', icon: 'fa-solid fa-list', run: () => CoreAPI.openPlaylistPicker([c.id]) },
        ...(linked ? [{ title: 'Check for updates', icon: 'fa-solid fa-arrows-rotate', run: () => char && CoreAPI.getModule('card-updates')?.checkSingleCharacter?.(char) }] : []),
        { title: 'Delete', icon: 'fa-solid fa-trash', danger: true, run: async () => {
            const ok = await CoreAPI.showConfirm({ title: 'Delete character', message: `Delete ${c.name || 'this character'}? This cannot be undone.`, confirmLabel: 'Delete', danger: true });
            if (ok) { await runCommand('character.delete', { ids: [c.id] }); forget(`char:${c.id}`); }
        } },
    ];
}

function chatEntry(ch) {
    return {
        kind: 'chat', id: `chat:${ch.id}`, title: ch.name || 'Untitled chat', note: ch.characterName || ch.charName || '',
        pic: thumb(ch.charId), served: true, ref: { id: ch.id, charId: ch.charId }, data: ch,
        run: () => CoreAPI.openChatById(ch.id),
        actions: () => [
            { title: 'Open the chat', icon: 'fa-solid fa-comments', run: () => CoreAPI.openChatById(ch.id) },
            ...(ch.charId ? [{ title: `Open ${ch.characterName || ch.charName || 'the character'}`, icon: 'fa-solid fa-id-card', run: () => runCommand('character.open', { id: ch.charId }) }] : []),
        ],
    };
}

// a matched line from the server: its text escaped, its <mark> runs kept as marks
function markedHtml(snippet) {
    let inside = false;
    return String(snippet || '').replace(/\s+/g, ' ').split(/(<mark>|<\/mark>)/).map(part => {
        if (part === '<mark>') { inside = true; return ''; }
        if (part === '</mark>') { inside = false; return ''; }
        return inside ? `<mark>${esc(part)}</mark>` : esc(part);
    }).join('');
}

function messageEntry(h) {
    const line = String(h.snippet || '').replace(/<\/?mark>/g, '').replace(/\s+/g, ' ').trim();
    // the row id, never the seq: a message deleted above it renumbers the seqs
    const open = () => CoreAPI.openChatById(h.chatId, Number.isInteger(h.messageId) ? { messageId: h.messageId } : { seq: h.seq });
    return {
        kind: 'message', id: `message:${h.chatId}:${h.messageId ?? h.seq}`, title: line || 'A message', titleHtml: markedHtml(h.snippet),
        note: [h.chatName, h.charName].filter(Boolean).join(', '), pic: thumb(h.charId), served: true, score: 1.5,
        ref: { chatId: h.chatId, messageId: h.messageId, seq: h.seq, charId: h.charId, snippet: h.snippet }, data: h,
        run: open,
        actions: () => [
            { title: 'Open the chat at this message', icon: 'fa-solid fa-comments', run: open },
            ...(h.charId ? [{ title: `Open ${h.charName || 'the character'}`, icon: 'fa-solid fa-id-card', run: () => runCommand('character.open', { id: h.charId }) }] : []),
        ],
    };
}

function lorebookEntry(w) {
    const entries = Number(w.entryCount);
    return {
        kind: 'lorebook', id: `lorebook:${w.name}`, title: w.name, note: Number.isFinite(entries) ? `${entries} ${entries === 1 ? 'entry' : 'entries'}` : '',
        icon: 'fa-solid fa-book-atlas', served: true, ref: { name: w.name, entryCount: w.entryCount }, data: w, detail: 'Opens in the Lorebook Manager.',
        run: () => runCommand('lorebook.open', { name: w.name }),
        actions: () => [{ title: 'Open in the Lorebook Manager', icon: 'fa-solid fa-book-atlas', run: () => runCommand('lorebook.open', { name: w.name }) }],
    };
}

function loreEntry(h) {
    const name = h.title || h.firstKey || `Entry ${h.uid}`;
    const open = () => runCommand('lorebook.open', { name: h.world, uid: h.uid });
    const line = String(h.snippet || '').trim();
    return {
        kind: 'entry', id: `entry:${h.world}:${h.uid}`, title: name,
        titleHtml: `<span class="cl-palette-entry-name">${h.title && h.titleMarked ? markedHtml(h.titleMarked) : esc(name)}</span>${line ? ` <span class="cl-palette-entry-text">${markedHtml(line)}</span>` : ''}`,
        note: h.enabled === false ? `${h.world}, off` : h.world, icon: 'fa-solid fa-scroll', served: true, score: 1.5,
        ref: { world: h.world, uid: h.uid }, data: h,
        run: open,
        actions: () => [
            { title: 'Open the entry', icon: 'fa-solid fa-scroll', run: open },
            { title: `Open ${h.world}`, icon: 'fa-solid fa-book-atlas', run: () => runCommand('lorebook.open', { name: h.world }) },
        ],
    };
}

function tagEntry(t) {
    return {
        kind: 'tag', id: `tag:${t.name}`, title: t.name, note: Number.isFinite(Number(t.count)) ? `${t.count} ${Number(t.count) === 1 ? 'character' : 'characters'}` : '',
        icon: 'fa-solid fa-tag', served: true, ref: { name: t.name, count: t.count }, detail: 'Shows the characters that carry this tag.',
        run: () => runCommand('library.filter', { tag: t.name }),
        actions: () => [
            { title: 'Show its characters', icon: 'fa-solid fa-filter', run: () => runCommand('library.filter', { tag: t.name }) },
            ...(selectionCount() ? [{ title: 'Add it to the selected characters', icon: 'fa-solid fa-tag', run: () => tagSelection(t.name) }] : []),
        ],
    };
}

function playlistEntry(p) {
    return {
        kind: 'playlist', id: `playlist:${p.id}`, title: p.name || 'Untitled playlist', note: 'Playlist', keywords: 'playlist',
        icon: p.icon || 'fa-solid fa-list', ref: { id: p.id, name: p.name, icon: p.icon }, detail: 'Shows the characters in this playlist.',
        run: () => runCommand('library.filter', { playlist: p.id }),
    };
}

function personaEntry(p) {
    const name = p.name || 'Unnamed persona';
    const use = async () => { if (await setActivePersona(p.id)) CoreAPI.showToast(`You are ${name} now`, 'success'); };
    return {
        kind: 'persona', id: `persona:${p.id}`, title: name, note: p.id === activePersona ? 'Persona, in use' : 'Persona', keywords: `persona ${p.description || ''}`.slice(0, 200),
        icon: 'fa-solid fa-user', ref: { id: p.id, name: p.name }, data: p, detail: p.description || 'Makes this your persona in every chat.',
        run: use,
        actions: () => [
            { title: 'Use this persona', icon: 'fa-solid fa-user-check', run: use },
            { title: 'Edit it in Settings', icon: 'fa-solid fa-pen', run: () => editPersona(p.id) },
        ],
    };
}

async function editPersona(id) {
    await runCommand('settings.open', { section: 'chat' });
    document.querySelector(`#personaList .persona-row[data-id="${CSS.escape(id)}"] .persona-edit`)?.click();
}

// the bar's views, an extension's included, read off the bar itself
function viewEntries() {
    return [...document.querySelectorAll('.view-toggle-btn[data-view]')].map(b => {
        const label = b.textContent.trim() || b.dataset.view;
        return { kind: 'view', id: `view:${b.dataset.view}`, title: `Go to ${label}`, icon: b.querySelector('i')?.className || 'fa-solid fa-arrow-right', ref: { view: b.dataset.view }, detail: `Switches to the ${label} view.`, run: () => runCommand('view.switch', { view: b.dataset.view }) };
    });
}

// the menu's verbs, an extension's app actions included, read off the menu itself and run by pressing the item
function menuEntries() {
    return [...document.querySelectorAll('#moreOptionsMenu .dropdown-item')].filter(b => b.id !== OWN_MENU_ITEM && b.textContent.trim()).map(b => ({
        kind: 'action', id: `menu:${b.id || b.textContent.trim()}`, title: b.textContent.trim(), icon: b.querySelector('i')?.className || 'fa-solid fa-bolt',
        note: 'Menu', detail: 'From the More Options menu.', run: () => pressMenuItem(b),
    }));
}

function pressMenuItem(b) {
    const scope = b.dataset.viewScope;
    if (scope && (CoreAPI.getCurrentView() || 'characters') !== scope) CoreAPI.switchView(scope);
    b.click();
}

// every setting by its label, from the dialog's own rows; Settings opens on its section with the search set to it
function settingEntries() {
    const out = [];
    const clean = (t) => String(t || '').replace(/\s+/g, ' ').trim();
    for (const panel of document.querySelectorAll('#gallerySettingsModal .settings-panel[data-section]')) {
        const section = panel.dataset.section;
        const sectionLabel = clean(document.querySelector(`#gallerySettingsModal .settings-nav-item[data-section="${CSS.escape(section)}"]`)?.textContent) || section;
        for (const row of panel.querySelectorAll('.settings-row')) {
            const label = clean(row.querySelector('label')?.textContent).replace(/:$/, '').slice(0, 70);
            if (label.length < 3) continue;
            const group = clean(row.closest('.settings-group')?.querySelector('.settings-group-title')?.textContent);
            const hint = clean(row.querySelector('.settings-hint')?.textContent).slice(0, 240);
            out.push({
                kind: 'setting', id: `setting:${section}:${label}`, title: label, note: [sectionLabel, group].filter(Boolean).join(', '),
                keywords: group, detail: hint || 'Opens Settings at this setting.', icon: 'fa-solid fa-gear',
                ref: { section, label }, run: () => openSettingsAt(section, label),
            });
        }
    }
    return out;
}

async function openSettingsAt(section, label) {
    await runCommand('settings.open', { section });
    const search = document.getElementById('settingsSearchInput');
    if (search && label) {
        search.value = label;
        search.dispatchEvent(new Event('input'));
    }
}

// an extension's own command that needs nothing to run
function commandEntries() {
    return listCommands().filter(c => c.owner && c.owner !== 'core' && c.title && !c.args).map(c => ({
        kind: 'command', id: `cmd:${c.id}`, title: c.title, note: c.owner, icon: 'fa-solid fa-terminal', ref: { command: c.id }, detail: `The ${c.owner} extension's ${c.id} command.`,
        run: () => runCommand(c.id),
    }));
}

function selectionCount() {
    return CoreAPI.getSelection()?.count || 0;
}

function tagSelection(tag, sel = CoreAPI.getSelection()) {
    return runCommand('tags.apply', sel.filter !== undefined ? { filter: sel.filter, add: [tag] } : { ids: sel.ids, add: [tag] });
}

// the verbs that ask for their input in the field itself
function argumentVerbs() {
    const verbs = [
        { title: 'Chat with', label: 'Chat with…', icon: 'fa-solid fa-comments', detail: 'Pick a character: their latest chat opens, or their first one starts.', arg: { kind: 'character', title: 'Chat with', run: async (c) => { const char = await CoreAPI.ensureCharacterById(c.id); if (char) await CoreAPI.openConversationForCharacter(char); } } },
        { title: 'Open a lorebook', label: 'Open a lorebook…', icon: 'fa-solid fa-book-atlas', detail: 'Pick a lorebook to open in the Lorebook Manager.', arg: { kind: 'lorebook', title: 'Open a lorebook', run: (w) => runCommand('lorebook.open', { name: w.name }) } },
        { title: 'Show characters tagged', label: 'Show characters tagged…', icon: 'fa-solid fa-filter', detail: 'Pick a tag: the library shows the characters that carry it.', arg: { kind: 'tag', title: 'Show characters tagged', run: (tag) => runCommand('library.filter', { tag }) } },
        { title: 'Search the library for', label: 'Search the library for…', icon: 'fa-solid fa-magnifying-glass', detail: 'Type a search: the library runs it in Characters.', arg: { kind: 'text', title: 'Search the library for', run: (query) => runCommand('library.search', { query }) } },
    ];
    // read once, as the verb is offered: the count it shows is the set it tags, whatever the selection becomes behind the tag picker
    const sel = CoreAPI.getSelection();
    if (sel?.count) verbs.push({ title: 'Add a tag to the selection', label: 'Add a tag to the selection…', note: `${sel.count} selected`, icon: 'fa-solid fa-tags', detail: 'Pick a tag, or type a new one, for every selected character.', arg: { kind: 'tag', title: 'Add a tag to the selection', free: true, run: (tag) => tagSelection(tag, sel) } });
    return verbs.map(v => ({ kind: 'action', id: `verb:${v.title}`, title: v.label, note: v.note, icon: v.icon, detail: v.detail, arg: v.arg }));
}

/** A recent entry rebuilt from what was stored. */
function fromRecent(r) {
    const ref = r.ref || {};
    let e = null;
    if (r.kind === 'character' && ref.id) e = characterEntry({ id: ref.id, name: r.title, creator: r.note.replace(/^by /, '') });
    else if (r.kind === 'chat' && ref.id) e = chatEntry({ id: ref.id, name: r.title, characterName: r.note, charId: ref.charId });
    else if (r.kind === 'message' && ref.chatId) e = messageEntry({ chatId: ref.chatId, messageId: ref.messageId, seq: ref.seq, charId: ref.charId, snippet: ref.snippet, chatName: r.note });
    else if (r.kind === 'lorebook' && ref.name) e = lorebookEntry({ name: ref.name, entryCount: ref.entryCount });
    else if (r.kind === 'entry' && ref.world && Number.isInteger(ref.uid)) e = loreEntry({ world: ref.world, uid: ref.uid, title: r.title });
    else if (r.kind === 'tag' && ref.name) e = tagEntry({ name: ref.name, count: ref.count });
    else if (r.kind === 'playlist' && ref.id) e = playlistEntry({ id: ref.id, name: ref.name, icon: ref.icon });
    else if (r.kind === 'persona' && ref.id) e = personaEntry({ id: ref.id, name: ref.name });
    else if (r.kind === 'view' && ref.view) e = viewEntries().find(v => v.ref.view === ref.view) || null;
    else if (r.kind === 'setting' && ref.section) e = { kind: 'setting', id: r.id, title: r.title, note: r.note, icon: 'fa-solid fa-gear', ref, run: () => openSettingsAt(ref.section, ref.label) };
    else if (r.kind === 'command' && ref.command) e = { kind: 'command', id: r.id, title: r.title, note: r.note, icon: 'fa-solid fa-terminal', ref, run: () => runCommand(ref.command) };
    return e && { ...e, group: 'recent' };
}

function recentList() {
    try { return readRecent(localStorage.getItem(CoreAPI.userScopedKey(RECENT_KEY))); } catch { return []; }
}

function remember(entry) {
    if (!entry.ref || entry.kind === 'action') return;
    try { localStorage.setItem(CoreAPI.userScopedKey(RECENT_KEY), JSON.stringify(pushRecent(recentList(), entry))); } catch { /* a browser that keeps nothing keeps no recents */ }
}

function forget(id) {
    try { localStorage.setItem(CoreAPI.userScopedKey(RECENT_KEY), JSON.stringify(recentList().filter(r => r.id !== id))); } catch { /* nothing kept to forget */ }
}

async function playlists() {
    try {
        await CoreAPI.playlistsLoadPlaylists();
        return (CoreAPI.playlistsGetAll() || []).filter(p => p?.uid).map(p => ({ ...p, id: p.uid }));
    } catch {
        return [];
    }
}

// built once an opening: the menu, the views, the settings and the extensions can each change between two
let localCache = null;
function localEntries() {
    localCache ||= (async () => {
        const [got, lists] = await Promise.all([getJson('/personas'), playlists()]);
        activePersona = got?.activeId ?? null;
        return [...argumentVerbs(), ...menuEntries(), ...viewEntries(), ...lists.map(playlistEntry), ...(got?.personas || []).map(personaEntry), ...settingEntries(), ...commandEntries()];
    })();
    return localCache;
}

// ========================================
// THE FIELD
// ========================================

function searchNow() {
    clearTimeout(timer);
    const q = input.value.trim();
    const mine = ++seq;
    searchCtl?.abort();
    searchCtl = new AbortController();
    const signal = searchCtl.signal;
    waiting = 0;
    failed = false;
    if (mode?.kind === 'arg') return argumentSearch(q, mine, signal);
    if (mode?.kind === 'group') return groupSearch(q, mine, signal);
    if (mode?.kind === 'actions') return draw();
    moreSeq++;
    if (!q) { served = {}; servedFor = ''; draw(); return; }
    waiting = 1;
    draw();
    timer = setTimeout(async () => {
        const enc = encodeURIComponent(q);
        // asked first, so the server answers them first
        const fast = Promise.all([
            getJson(`/characters?q=${enc}&limit=6&count=false`, signal),
            getJson(`/chats?q=${enc}&limit=4&count=false`, signal),
            getJson(`/worlds?q=${enc}&limit=4&count=false`, signal),
            getJson(`/tags?q=${enc}&limit=4&count=false`, signal),
        ]);
        const inside = q.length >= INSIDE_MIN;
        // card text is its own request, so it never crowds a name out of the six
        const cards = inside && CoreAPI.getSetting('paletteSearchCards') !== false ? getJson(`/characters?words=${enc}&limit=6&count=false`, signal) : null;
        const messages = inside && CoreAPI.getSetting('paletteSearchMessages') !== false ? getJson(`/chats/search?q=${enc}&limit=4&count=false`, signal) : null;
        const entries = inside && CoreAPI.getSetting('paletteSearchLore') !== false ? getJson(`/world-entries?q=${enc}&limit=4&count=false`, signal) : null;
        waiting = 1 + [cards, messages, entries].filter(Boolean).length;
        const [chars, chats, worlds, tags] = await fast;
        if (mine !== seq || !el) return;
        waiting--;
        if ([chars, chats, worlds, tags].includes(null)) failed = true;
        served = { character: chars?.items || [], chat: chats?.items || [], lorebook: worlds?.items || [], tag: tags?.items || [] };
        servedFor = q;
        servedFull = new Set(Object.entries(served).filter(([kind, items]) => items.length >= ASKED[kind]).map(([kind]) => kind));
        draw();
        // the inside answers join as they land, never holding the rest
        cards?.then(found => {
            if (mine !== seq || !el) return;
            waiting--;
            if (found === null) failed = true;
            const named = served.character;
            served.character = [...named, ...(found?.items || []).filter(c => !named.some(n => n.id === c.id))];
            if ((found?.items || []).length >= ASKED.character) servedFull.add('character');
            draw(true);
        });
        messages?.then(found => {
            if (mine !== seq || !el) return;
            waiting--;
            if (found === null) failed = true;
            served.message = found?.items || [];
            if (served.message.length >= ASKED.message) servedFull.add('message');
            draw(true);
        });
        entries?.then(found => {
            if (mine !== seq || !el) return;
            waiting--;
            if (found === null) failed = true;
            served.entry = found?.items || [];
            if (served.entry.length >= ASKED.entry) servedFull.add('entry');
            draw(true);
        });
    }, SEARCH_MS);
}

// a new text un-answers the list: no pager and no text answered until its first page lands, the last text's being aborted
const dropPager = (m) => Object.assign(m, { walk: null, next: null, stalled: false, itemsFor: null });

// a caller's own row, for a picker over the list it was handed: drawn as given, nested by its depth
function ownEntry(it) {
    return {
        kind: 'choice', id: `choice:${it.id}`, title: String(it.title ?? ''), note: it.note || '', icon: it.icon || 'fa-solid fa-circle',
        depth: it.depth || 0, tone: it.tone || '', status: it.status || '', lines: it.lines || [], data: it,
    };
}

// a nested list under a text, by title: a match, the rows under a heading that matches, the heading over a match (marked aside)
function nestedMatches(items, q) {
    if (!q) return items;
    // a note says what a row holds, which is no name to find it by
    const hit = items.map(e => matchScore(e.title, q) > 0);
    return items.flatMap((e, i) => {
        if (hit[i]) return [e];
        for (let j = i - 1, d = e.depth; j >= 0 && d > 0; j--) if (items[j].depth < d) { if (hit[j]) return [e]; d = items[j].depth; }
        for (let j = i + 1; j < items.length && items[j].depth > e.depth; j++) if (hit[j]) return [{ ...e, aside: true }];
        return [];
    });
}

// a picker lists its kind as the kind's own group does: the first page, the rest as the list nears its end
function argumentSearch(q, mine, signal) {
    const m = mode;
    dropPager(m);
    // a caller's own list is whole from the start: nothing is asked for, and the text only filters it
    if (m.spec.items) { waiting = 0; Object.assign(m, { items: m.spec.items.map(ownEntry), itemsFor: '' }); return draw(); }
    const walk = walkFor(m.spec.kind, q, signal, m.direct);
    // a text argument lists nothing: what is typed is the answer
    if (!walk) { Object.assign(m, { walk: null, items: [], itemsFor: q, next: null }); return draw(); }
    clearTimeout(timer);
    waiting = 1;
    timer = setTimeout(async () => {
        const page = await walk(null);
        if (mine !== seq || !el || mode !== m) return;
        waiting = 0;
        failed = !page;
        // a failed page answers nothing, so the same text asks again
        Object.assign(m, { walk, items: page?.items || [], itemsFor: page ? q : null, next: page?.next || null, loading: false });
        draw();
    }, q ? SEARCH_MS : 0);
    draw();
}

// each kind's whole answer past the quick search's few, a page at a time by the cursor or offset its list pages by
const cursorWalk = (path, build, signal) => async (st) => {
    const got = await getJson(`${path}&limit=${GROUP_PAGE}&count=false${st?.after ? `&after=${encodeURIComponent(st.after)}` : ''}`, signal);
    return got && { items: (got.items || []).map(build), next: got.nextCursor ? { after: got.nextCursor } : null };
};
const offsetWalk = (path, build, signal) => async (st) => {
    const offset = st?.offset || 0;
    const got = await getJson(`${path}&limit=${GROUP_PAGE}&count=false&offset=${offset}`, signal);
    const items = got?.items || [];
    return got && { items: items.map(build), next: items.length === GROUP_PAGE ? { offset: offset + items.length } : null };
};

// one list after another, each walked to its end before the next is asked
const chainWalk = (walks) => async (st) => {
    const i = st?.list || 0;
    const page = await walks[i](st?.after ? { after: st.after } : null);
    return page && { items: page.items, next: page.next ? { list: i, after: page.next.after } : i + 1 < walks.length ? { list: i + 1 } : null };
};

// direct: a picker opened for another screen, which has no tag group and no shelf beside it
function walkFor(kind, q, signal, direct = false) {
    const enc = encodeURIComponent(q);
    const inside = q.length >= INSIDE_MIN;
    if (kind === 'character') {
        // the names first, then the card text's, as the quick search lists them; a screen's picker reaches by tag between the two
        return chainWalk([
            cursorWalk(`/characters?q=${enc}`, characterEntry, signal),
            direct && q ? cursorWalk(`/characters?q=${enc}&qIn=tags`, characterEntry, signal) : null,
            inside && CoreAPI.getSetting('paletteSearchCards') !== false ? cursorWalk(`/characters?words=${enc}`, characterEntry, signal) : null,
        ].filter(Boolean));
    }
    if (kind === 'chat') return cursorWalk(`/chats?q=${enc}`, chatEntry, signal);
    if (kind === 'message') return offsetWalk(`/chats/search?q=${enc}`, messageEntry, signal);
    // a screen's picker lists the shelf as the shelves do: placeholder books by the reader's setting
    if (kind === 'lorebook') return cursorWalk(`/worlds?q=${enc}${direct && CoreAPI.getSetting('loreShowPlaceholders') !== true ? '&placeholders=false' : ''}`, lorebookEntry, signal);
    if (kind === 'entry') return offsetWalk(`/world-entries?q=${enc}`, loreEntry, signal);
    if (kind === 'tag') return cursorWalk(`/tags?q=${enc}`, tagEntry, signal);
    return null;
}

// a group of the page's own entries filters what it holds; a server's group asks for its first page
function groupSearch(q, mine, signal) {
    const m = mode;
    if (!ASKED[m.group]) return draw();
    // the same text answered: its next pages go under this search's signal, since the new search aborted the last one's
    if (m.itemsFor === q) { if (m.walk) m.walk = walkFor(m.group, q, signal); return draw(); }
    dropPager(m);
    if (!q) { m.items = []; m.itemsFor = q; return draw(); }
    waiting = 1;
    draw();
    timer = setTimeout(async () => {
        const walk = walkFor(m.group, q, signal);
        const page = await walk(null);
        if (mine !== seq || mode !== m) return;
        waiting = 0;
        failed = !page;
        // a failed page answers nothing, so the same text asks again rather than showing an empty answer
        Object.assign(m, { walk, items: page?.items || [], itemsFor: page ? q : null, next: page?.next || null, loading: false });
        draw(true);
    }, SEARCH_MS);
}

// the next page as the list nears its end, one in flight at a time; a failed one waits for the reader (byReader)
async function loadMore(byReader = false) {
    const m = mode;
    if ((m?.kind !== 'group' && m?.kind !== 'arg') || !m.next || m.loading || !m.walk || (m.stalled && !byReader)) return;
    m.loading = true;
    // a failed page asked again reads as loading while it is out
    if (m.stalled) { m.stalled = false; failed = false; draw(true); }
    const mine = seq;
    let page = null;
    // a pager that throws (its setting changed under it) answers no page
    try { page = await m.walk(m.next); } catch { page = null; }
    m.loading = false;
    if (mine !== seq || mode !== m) return;
    m.stalled = !page;
    failed = !page;
    if (page) {
        const have = new Set(m.items.map(e => e.id));
        m.items.push(...page.items.filter(e => !have.has(e.id)));
        m.next = page.next;
    }
    draw(true);
}

function openGroup(group) {
    if (mode || !input.value.trim()) return;
    searchText = input.value;
    // what the heading showed paints at once, the first page replacing it as it lands
    const items = shown.filter(e => e.kind === group).map(e => ({ ...e }));
    setMode({ kind: 'group', group, items, itemsFor: null, next: null }, `Search ${groupLabel(group).toLowerCase()}`, { text: input.value });
}

// whether a row's own words hold what is typed: the test a row from an older answer has to pass
const ownWords = (e, q) => matchScore(e.title, q) > 0 || matchScore(e.note, q) > 0;

// keep: a repaint that only adds rows keeps the highlighted one highlighted
async function draw(keep = false) {
    const keptId = pendingId ?? (keep ? shown[at]?.id : null);
    pendingId = null;
    // an empty field lists the page's own verbs and views, drawn at once: an opening never shows the last search's rows
    const instant = !mode && !input.value.trim() ? [...argumentVerbs(), ...viewEntries()] : null;
    // a picker and a row's actions list none of the page's entries: they paint at once, never under the last mode's rows
    const local = instant || (mode?.kind === 'arg' || mode?.kind === 'actions' ? [] : await localEntries());
    if (!el || el.hidden) return;
    const q = input.value.trim();
    shownFor = q;
    if (mode?.kind === 'actions') {
        const kept = q ? mode.actions.filter(a => a.title.toLowerCase().includes(q.toLowerCase())) : mode.actions;
        shown = kept.map(a => ({ ...a, kind: 'action', group: 'action', id: `act:${a.title}` }));
    } else if (mode?.kind === 'arg') {
        const spec = mode.spec;
        // a caller's word on a row (Linked, Bound) is its status; a row's own hint tells of its own open, which is not this pick
        const own = !!spec.items;
        // a caller's own list carries its own words and headings: no kind heading, and its rows keep their nesting under a text
        const items = (own ? nestedMatches(mode.items || [], q) : (mode.items || []).filter(e => mode.itemsFor === q || ownWords(e, q)))
            .map(e => ({ ...e, group: own ? '' : e.kind, status: own ? e.status : markOf(spec, e), detail: '' }));
        const free = q && (spec.kind === 'text' || (spec.free && !items.some(e => e.title.toLowerCase() === q.toLowerCase())));
        const typed = free ? [{
            kind: 'action', group: own ? '' : 'action', id: `free:${q}`, icon: spec.freeIcon || 'fa-solid fa-arrow-turn-down', free: q,
            title: typedTitle(spec, q),
        }] : [];
        // in a caller's list the typed row comes last: Enter picks what matches, and makes a new one only when nothing does
        shown = own ? [...items, ...typed] : [...typed, ...items];
        // a heading kept only to stand over a match is not where Enter starts
        if (own && !keptId && at === 0) at = Math.max(0, shown.findIndex(e => !e.aside));
    } else if (mode?.kind === 'group') {
        const g = mode.group;
        // a server's group in the order it answered, pages appended; the page's own entries ranked, uncapped
        shown = ASKED[g] ? (mode.items || []).filter(e => mode.itemsFor === q || ownWords(e, q)).map(e => ({ ...e, group: g })) : rankKind(local, q, g);
    } else if (!q) {
        drillable = new Set();
        shown = [...recentList().map(fromRecent).filter(Boolean), ...local.filter(e => e.kind === 'view' || e.id.startsWith('verb:')).map(e => ({ ...e, group: e.kind }))];
    } else {
        const remote = [...(served.character || []).map(characterEntry), ...(served.chat || []).map(chatEntry), ...(served.message || []).map(messageEntry), ...(served.lorebook || []).map(lorebookEntry), ...(served.entry || []).map(loreEntry), ...(served.tag || []).map(tagEntry)]
            .map(e => (servedFor === q ? e : { ...e, served: false, score: ownWords(e, q) ? 1 : 0 }));
        shown = rankEntries([...remote, ...local], q);
        // a heading offers its kind whole when the kind holds more than is listed, or its server's answer came back full
        const counts = countKinds([...remote, ...local], q);
        drillable = new Set([...counts].filter(([kind, n]) => n > shown.filter(e => e.kind === kind).length || (servedFor === q && servedFull.has(kind))).map(([kind]) => kind));
    }
    const was = at;
    const kept = keptId ? shown.findIndex(e => e.id === keptId) : -1;
    at = kept >= 0 ? kept : Math.min(at, Math.max(0, shown.length - 1));
    // rows added under a cursor that stayed put leave the list where the reader scrolled it
    paintList(keep && at === was);
}

function paintList(stay = false) {
    const top = stay ? list.scrollTop : 0;
    // more lists to come is a search still out; one that failed is said, and waits for the reader
    const coming = !!mode?.next && !mode.stalled;
    const amiss = failed || !!mode?.stalled;
    // a picker over a kind that holds nothing says so: there is nothing to type for
    const none = mode?.kind === 'arg' && mode.walk && mode.itemsFor === '' && !input.value.trim() ? `No ${groupLabel(mode.spec.kind).toLowerCase()} yet` : '';
    let group = '';
    list.innerHTML = shown.length ? shown.map((e, i) => {
        const head = e.group !== group && !mode?.kind?.match(/^(actions|group)$/) ? headingHtml((group = e.group)) : '';
        const pic = e.pic
            ? `<span class="cl-palette-pic"><img src="${esc(e.pic)}" alt="" loading="lazy" decoding="async"></span>`
            : `<span class="cl-palette-icon"><i class="${esc(e.icon || 'fa-solid fa-circle')}" aria-hidden="true"></i></span>`;
        const more = (!mode || mode.kind === 'group') && e.actions ? `<span class="cl-palette-hint"><kbd class="cl-kbd">Tab</kbd> actions</span><button type="button" class="cl-palette-more" data-more="${i}" aria-label="Actions for ${esc(e.title)}"><i class="fa-solid fa-ellipsis" aria-hidden="true"></i></button>`
            : !mode && e.arg ? '<span class="cl-palette-hint"><kbd class="cl-kbd">Enter</kbd> continue</span>' : '';
        const hint = more.replace(/<button[\s\S]*<\/button>/, '');
        const button = more.match(/<button[\s\S]*<\/button>/)?.[0] || '';
        return `${head}<li class="cl-palette-item${e.danger ? ' is-danger' : ''}${e.kind === 'message' ? ' is-message' : ''}${e.kind === 'entry' ? ' is-entry' : ''}${e.depth ? ' is-nested' : ''}${e.tone ? ` is-tone-${e.tone === 'b' ? 'b' : 'a'}` : ''}" role="presentation" data-at="${i}"><div class="cl-palette-option" role="option" id="cl-palette-opt-${i}" aria-selected="false">${pic}<span class="cl-palette-text"><span class="cl-palette-title">${e.titleHtml ?? esc(e.title)}</span>${e.note ? `<span class="cl-palette-note">${esc(e.note)}</span>` : ''}</span>${statusHtml(e)}${hint}</div>${button}</li>`;
    }).join('') + (coming ? '<li class="cl-palette-empty" role="presentation">Loading more</li>' : '')
        + (partialText({ waiting, failed: amiss }) ? `<li class="cl-palette-empty" role="presentation">${partialText({ waiting, failed: amiss })}</li>` : '')
        : `<li class="cl-palette-empty" role="presentation">${emptyText({ waiting: waiting || (coming ? 1 : 0), failed: amiss, prompt: !!mode && mode.kind !== 'actions' && !input.value.trim(), none })}</li>`;
    list.scrollTop = top;
    moveTo(at, { reveal: !stay });
}

// a picker's row the screen already holds: the caller's word, ticked
const statusHtml = (e) => (e.status ? `<span class="cl-palette-status"><i class="fa-solid fa-check" aria-hidden="true"></i>${esc(e.status)}</span>` : '');

// a heading that offers its whole kind is a button, picked by a click, a tap or the keys
function headingHtml(group) {
    const label = esc(groupLabel(group));
    if (mode || !drillable.has(group)) return `<li class="cl-palette-group" role="presentation"><span class="cl-palette-group-label">${label}</span></li>`;
    return `<li class="cl-palette-group" role="presentation"><button type="button" class="cl-palette-group-all" data-group="${esc(group)}" aria-label="Show all ${label}"><span class="cl-palette-group-label">${label}</span><span class="cl-palette-group-more">Show all<i class="fa-solid fa-chevron-right" aria-hidden="true"></i></span></button></li>`;
}

// whether the list's end is on screen, or near it
const endInView = () => list.scrollTop + list.clientHeight >= list.scrollHeight - 160;

// the cursor moves without a repaint, so a row's picture never reloads under the pointer
function moveTo(i, { reveal = true, byReader = false } = {}) {
    at = i;
    for (const li of list.querySelectorAll('.cl-palette-item')) {
        const on = Number(li.dataset.at) === i;
        li.classList.toggle('is-on', on);
        li.querySelector('[role="option"]')?.setAttribute('aria-selected', String(on));
    }
    if (shown.length) input.setAttribute('aria-activedescendant', `cl-palette-opt-${i}`);
    else input.removeAttribute('aria-activedescendant');
    // a repaint that kept the reader's scroll brings no row into view
    if (reveal) list.querySelector('.is-on')?.scrollIntoView?.({ block: 'nearest' });
    // a list too short to scroll has no end to reach: the cursor near it, or the end in view, asks
    if (i >= shown.length - 5 || endInView()) void loadMore(byReader);
    paintPreview();
}

// a character's notes excerpt, read for the row the preview shows: the searches answer without the notes
const excerpts = new Map();
let excerptCtl = null;
function previewExcerpt(id) {
    if (!id || excerpts.has(id)) return excerpts.get(id) || '';
    excerpts.set(id, '');
    // the row the preview moved past is aborted, as a search the reader moved past is
    excerptCtl?.abort();
    excerptCtl = new AbortController();
    const signal = excerptCtl.signal;
    void getJson(`/characters?${new URLSearchParams({ ids: id, fields: 'creatorNotesExcerpt', count: 'false' })}`, signal).then((got) => {
        if (!got) { excerpts.delete(id); return; }
        const text = got.items?.[0]?.creatorNotesExcerpt || '';
        excerpts.set(id, text);
        const e = mode?.kind === 'actions' ? mode.entry : shown[at];
        if (text && el && !el.hidden && e?.kind === 'character' && e.data?.id === id) paintPreview();
    });
    return '';
}

function paintPreview() {
    if (!previewEl) return;
    const e = mode?.kind === 'actions' ? mode.entry : shown[at];
    const wide = !CoreAPI.isMobileMode() && window.innerWidth >= PREVIEW_MIN_WIDTH;
    box.classList.toggle('has-preview', wide);
    if (!wide) return;
    if (!e) { previewEl.innerHTML = ''; return; }
    const d = e.data || {};
    let body = '';
    if (e.kind === 'character') {
        const tags = (d.tags || []).slice(0, 8).map(t => `<span class="cl-palette-tag">${esc(t)}</span>`).join('');
        const excerpt = previewExcerpt(d.id);
        body = `<img class="cl-palette-portrait" src="${esc(CoreAPI.getCharacterAvatarThumbUrl(d.id) || '')}" alt="" decoding="async">
            <div class="cl-palette-pv-title">${esc(e.title)}</div>${e.note ? `<div class="cl-palette-pv-note">${esc(e.note)}</div>` : ''}${statusHtml(e)}
            ${tags ? `<div class="cl-palette-tags">${tags}</div>` : ''}
            ${excerpt ? `<p class="cl-palette-pv-text">${esc(String(excerpt).slice(0, 260))}</p>` : ''}`;
    } else if (e.kind === 'message') {
        body = `${e.pic ? `<img class="cl-palette-avatar" src="${esc(e.pic)}" alt="" decoding="async">` : ''}
            <div class="cl-palette-pv-title">${esc(d.chatName || 'A chat')}</div><div class="cl-palette-pv-note">${esc([d.charName, d.isUser ? 'your message' : ''].filter(Boolean).join(', '))}</div>
            <p class="cl-palette-pv-text">${markedHtml(d.snippet)}</p>`;
    } else if (e.kind === 'entry') {
        body = `<span class="cl-palette-pv-icon"><i class="fa-solid fa-scroll" aria-hidden="true"></i></span>
            <div class="cl-palette-pv-title">${esc(e.title)}</div><div class="cl-palette-pv-note">${esc([d.world, d.enabled === false ? 'off' : '', d.firstKey && d.title ? `keys: ${d.firstKey}` : ''].filter(Boolean).join(', '))}</div>
            ${d.snippet ? `<p class="cl-palette-pv-text">${markedHtml(d.snippet)}</p>` : ''}`;
    } else if (e.kind === 'chat') {
        const when = d.lastMesAt ? new Date(d.lastMesAt).toLocaleDateString() : '';
        body = `${e.pic ? `<img class="cl-palette-avatar" src="${esc(e.pic)}" alt="" decoding="async">` : ''}
            <div class="cl-palette-pv-title">${esc(e.title)}</div><div class="cl-palette-pv-note">${esc([e.note, d.messageCount ? `${d.messageCount} messages` : '', when].filter(Boolean).join(', '))}</div>
            ${d.lastMes ? `<p class="cl-palette-pv-text">${esc(String(d.lastMes).slice(0, 300))}</p>` : ''}`;
    } else {
        // a caller's own row may say what it holds, a line each
        const lines = (e.lines || []).slice(0, PREVIEW_LINES);
        const rest = (e.lines || []).length - lines.length;
        body = `<span class="cl-palette-pv-icon"><i class="${esc(e.icon || 'fa-solid fa-circle')}" aria-hidden="true"></i></span>
            <div class="cl-palette-pv-title">${esc(e.title)}</div>${e.note ? `<div class="cl-palette-pv-note">${esc(e.note)}</div>` : ''}${statusHtml(e)}
            ${e.detail ? `<p class="cl-palette-pv-text">${esc(String(e.detail).slice(0, 300))}</p>` : ''}
            ${lines.length ? `<ul class="cl-palette-pv-lines">${lines.map(l => `<li>${esc(l)}</li>`).join('')}${rest > 0 ? `<li class="cl-palette-pv-rest">and ${rest} more</li>` : ''}</ul>` : ''}`;
    }
    previewEl.innerHTML = body;
}

const FOOT = {
    search: [['↑ ↓', 'move'], ['Enter', 'open'], ['Tab', 'actions'], ['Esc', 'close']],
    actions: [['↑ ↓', 'move'], ['Enter', 'run'], ['Esc', 'back']],
    arg: [['↑ ↓', 'move'], ['Enter', 'pick'], ['Esc', 'back']],
    pick: [['↑ ↓', 'move'], ['Enter', 'pick'], ['Esc', 'close']],
    group: [['↑ ↓', 'move'], ['Enter', 'open'], ['Tab', 'actions'], ['Esc', 'back']],
};

function paintFoot() {
    footEl.innerHTML = FOOT[mode?.direct ? 'pick' : mode?.kind || 'search'].map(([keys, what]) => `<span>${keys.split(' ').map(k => `<kbd class="cl-kbd">${k}</kbd>`).join('')} ${what}</span>`).join('');
}

function setMode(next, placeholder, { text = '' } = {}) {
    mode = next;
    turnedAt = performance.now();
    paintFoot();
    el.querySelector('.cl-palette-close-label').textContent = next && !next.direct ? 'Back' : 'Cancel';
    chipEl.hidden = !next;
    chipEl.textContent = !next ? '' : next.kind === 'arg' ? next.spec.title : next.kind === 'group' ? groupLabel(next.group) : next.entry.title;
    input.value = text;
    input.placeholder = placeholder;
    // a caller's list may wear its screen's two colours on its rows' icons; any other mode wears none
    ['a', 'b'].forEach((k, i) => box.style.setProperty(`--cl-palette-tone-${k}`, next?.spec?.tones?.[i] || ''));
    at = 0;
    searchNow();
    if (!CoreAPI.isMobileMode()) input.focus();
}

const SEARCH_PLACEHOLDER = 'Search characters, chats, lorebooks, settings and actions';

function back() {
    // a picker another screen opened has nothing behind it: stepping out of it closes the palette
    if (!mode || mode.direct) return false;
    const from = mode;
    if (from.prev) {
        pendingId = from.kind === 'actions' ? from.entry.id : null;
        setMode(from.prev, `Search ${groupLabel(from.prev.group).toLowerCase()}`, { text: from.prevText });
        return true;
    }
    setMode(null, SEARCH_PLACEHOLDER, { text: from.kind === 'group' ? input.value : searchText });
    return true;
}

// Tab on a result: its actions, or a verb's argument
async function openMore(entry) {
    if (entry?.arg) { openArg(entry.arg); return; }
    if (!entry?.actions) return;
    const mine = ++moreSeq;
    const from = mode?.kind === 'group' ? mode : null;
    const text = input.value;
    const actions = await entry.actions();
    if (mine !== moreSeq || !el || el.hidden || mode !== from) return;
    if (!from) searchText = text;
    setMode({ kind: 'actions', entry, actions, prev: from, prevText: text }, `Actions for ${entry.title}`);
}

function openArg(spec, { direct = false } = {}) {
    const from = mode?.kind === 'group' ? mode : null;
    if (!mode) searchText = input.value;
    setMode({ kind: 'arg', spec, items: [], prev: from, prevText: input.value, direct }, spec.placeholder || (spec.kind === 'text' ? 'Type what to search for' : `Pick a ${spec.kind}${spec.free ? ', or type a new one' : ''}`));
}

// a caller's word for a row; a mark that throws marks nothing, and the list is still drawn
const markOf = (spec, e) => { try { return String(spec.mark?.(pickedValue(spec, e)) || ''); } catch { return ''; } };

// the typed row's title: the caller's words for it, or the picker's own where it has none or its own throw
const typedTitle = (spec, q) => {
    if (spec.freeTitle) try { return String(spec.freeTitle(q.slice(0, 60))); } catch { /* the picker's own, below */ }
    return spec.kind === 'text' ? `${spec.title} "${q.slice(0, 60)}"` : `${spec.title}: "${q.slice(0, 40)}"`;
};

// what a picker answers for a listed row: a tag's name, a lorebook's or a character's row, a caller's own item
const pickedValue = (spec, e) => (spec.kind === 'tag' ? e.title : spec.kind === 'lorebook' ? e.data || { name: e.title } : e.data || { id: e.ref?.id });

async function runAt(i) {
    if (shownFor !== input.value.trim()) await draw();
    const e = shown[i];
    if (!e) return;
    if (e.arg && !e.free) { openArg(e.arg); return; }
    if (mode?.kind === 'arg') {
        const { spec, direct } = mode;
        const value = e.free !== undefined ? e.free : pickedValue(spec, e);
        close();
        // a pick made for another screen is no visit of the palette's own to remember
        if (e.free === undefined && !direct) remember(e);
        await guarded(spec.title, () => spec.run(value));
        return;
    }
    const from = mode;
    close();
    if (!e.danger) remember(from?.kind === 'actions' ? from.entry : e);
    const opened = await guarded(e.title, () => e.run());
    // an open answers false for what is gone: a recent of it leaves
    if (opened === false) {
        CoreAPI.showToast(`${e.title} is no longer there`, 'warning');
        forget((from?.kind === 'actions' ? from.entry : e).id);
    }
}

async function guarded(label, fn) {
    try {
        return await fn();
    } catch (err) {
        CoreAPI.showToast(`${label}: ${err instanceof Error ? err.message : String(err)}`, 'error');
        return undefined;
    }
}

// ========================================
// OPEN AND CLOSE
// ========================================

function build() {
    el = document.getElementById('commandPalette');
    if (el) return;
    el = document.createElement('div');
    el.id = 'commandPalette';
    el.className = 'cl-palette';
    el.hidden = true;
    el.innerHTML = `
        <div class="cl-palette-box" role="dialog" aria-modal="true" aria-label="Search everything">
            <div class="cl-palette-head">
                <i class="fa-solid fa-magnifying-glass cl-palette-mark" aria-hidden="true"></i>
                <span class="cl-palette-chip" hidden></span>
                <input type="search" class="cl-palette-input" role="combobox" aria-expanded="true" aria-controls="commandPaletteList" aria-autocomplete="list" autocomplete="one-time-code" spellcheck="false" maxlength="120">
                <button type="button" class="cl-palette-close" aria-label="Close"><kbd class="cl-kbd">Esc</kbd><span class="cl-palette-close-label">Cancel</span></button>
            </div>
            <div class="cl-palette-body">
                <ul class="cl-palette-list" id="commandPaletteList" role="listbox" aria-label="Results"></ul>
                <div class="cl-palette-preview" aria-hidden="true"></div>
            </div>
            <div class="cl-palette-foot"></div>
        </div>`;
    document.body.appendChild(el);
    box = el.querySelector('.cl-palette-box');
    input = el.querySelector('.cl-palette-input');
    list = el.querySelector('.cl-palette-list');
    previewEl = el.querySelector('.cl-palette-preview');
    chipEl = el.querySelector('.cl-palette-chip');
    footEl = el.querySelector('.cl-palette-foot');

    // prevented, so the press moves no focus onto the backdrop: close hands it back to a door
    el.addEventListener('pointerdown', (e) => { if (e.target === el) { e.preventDefault(); close(); } });
    el.querySelector('.cl-palette-close').addEventListener('click', () => { if (!back()) close(); });
    input.addEventListener('input', () => { at = 0; searchNow(); });
    // on the palette, not the field: a click or a right-click inside it never leaves the keys dead
    el.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            if (!shown.length) { void loadMore(true); return; }
            // with more to come the last row stays the last: the walk never wraps to the top under a page in flight
            if (e.key === 'ArrowDown' && at === shown.length - 1 && mode?.next) { void loadMore(true); return; }
            moveTo((at + (e.key === 'ArrowDown' ? 1 : -1) + shown.length) % shown.length, { byReader: true });
        } else if (e.key === 'Enter') {
            e.preventDefault();
            void runAt(at);
        } else if (e.key === 'Tab') {
            e.preventDefault();
            if (!mode || mode.kind === 'group') void openMore(shown[at]);
        } else if (e.key === 'Backspace' && !input.value && mode) {
            e.preventDefault();
            back();
        }
    });
    // a group's or a picker's next page as its list nears the end
    list.addEventListener('scroll', () => {
        if (endInView()) void loadMore(true);
    }, { passive: true });
    list.addEventListener('pointermove', (e) => {
        const i = Number(e.target.closest?.('[data-at]')?.dataset.at);
        if (Number.isInteger(i) && i !== at) moveTo(i, { reveal: false, byReader: true });
    });
    list.addEventListener('click', (e) => {
        // the click that ends a double-click on what opened this list: the list came up under it, and it chose nothing
        if (e.detail > 1 && e.timeStamp - turnedAt < 600) return;
        // Try again, tapped, once nothing is still out: a list too short to scroll has no other way to ask on a phone
        if ((failed || mode?.stalled) && !waiting && e.target.closest?.('.cl-palette-empty')) {
            // the line is no control: the focus goes back to the field, where the keys are
            if (!CoreAPI.isMobileMode()) input.focus();
            if (mode?.stalled) void loadMore(true); else searchNow();
            return;
        }
        const all = e.target.closest?.('[data-group]');
        if (all) { openGroup(all.dataset.group); return; }
        const more = e.target.closest?.('[data-more]');
        if (more) { moveTo(Number(more.dataset.more), { byReader: true }); void openMore(shown[at]); return; }
        const i = Number(e.target.closest?.('[data-at]')?.dataset.at);
        if (Number.isInteger(i)) void runAt(i);
    });
    list.addEventListener('contextmenu', (e) => {
        const i = Number(e.target.closest?.('[data-at]')?.dataset.at);
        if (!Number.isInteger(i) || !(shown[i]?.actions || shown[i]?.arg) || (mode && mode.kind !== 'group')) return;
        e.preventDefault();
        moveTo(i, { byReader: true });
        void openMore(shown[i]);
    });
}

export function open() {
    build();
    if (!el.hidden) { input.focus(); return; }
    turnedAt = performance.now();
    served = {};
    servedFull = new Set();
    drillable = new Set();
    localCache = null;
    excerpts.clear();
    shown = [];
    at = 0;
    mode = null;
    chipEl.hidden = true;
    paintFoot();
    el.querySelector('.cl-palette-close-label').textContent = 'Cancel';
    input.value = '';
    input.placeholder = SEARCH_PLACEHOLDER;
    el.hidden = false;
    // a phone's keyboard comes up with it: focused inside the opening tap, the one moment every phone browser raises it
    if (CoreAPI.isMobileMode()) input.focus({ preventScroll: true });
    void draw();
    // the server's entries are read meanwhile for the first key; a listed persona switched elsewhere redraws its mark
    const persona = activePersona;
    void localEntries().then(() => {
        if (el && !el.hidden && !mode && !input.value.trim() && activePersona !== persona && shown.some(e => e.kind === 'persona')) void draw(true);
    });
    // shown on the next frame, so its fade runs
    requestAnimationFrame(() => {
        el?.classList.add('is-open');
        if (!CoreAPI.isMobileMode()) input?.focus();
        // a guard of its own: a phone's back closes the palette, never the page
        else window.pushOverlayGuard?.();
    });
}

export function close() {
    if (!el || el.hidden) return;
    clearTimeout(timer);
    seq++;
    waiting = 0;
    searchCtl?.abort();
    searchCtl = null;
    excerptCtl?.abort();
    el.classList.remove('is-open');
    el.hidden = true;
    // a closed palette holds no rows: a click sent to one by code would run it
    shown = [];
    list.innerHTML = '';
    const left = mode?.kind === 'arg' ? mode.spec.left : null;
    // a screen's picker hands the focus back to its door on a desktop; on a phone a field focused would raise the keyboard
    if (mode?.direct && returnTo?.isConnected && !CoreAPI.isMobileMode()) returnTo.focus({ preventScroll: true });
    returnTo = null;
    mode = null;
    left?.();
}

/**
 * The palette opened on one of its pickers, for another screen: a character, a lorebook, a tag, or one of the caller's own rows.
 * @param {{kind: 'character'|'lorebook'|'tag'|'choice', title: string, mark?: (value: object|string) => string, items?: object[], placeholder?: string, free?: boolean, freeTitle?: (text: string) => string, freeIcon?: string, tones?: string[]}} spec what to pick, the chip the field wears, and a word for a listed row; for 'choice', items are the rows ({ id, title, note, icon, depth, tone, status, lines })
 * @returns {Promise<object|string|null>} what the reader picked (a character's or a lorebook's row, a tag's name, the caller's own item, or the text typed for a new one); null when they left it
 */
export function pick(spec) {
    return new Promise((resolve) => {
        let picked = false;
        // one picker at a time: one already open is left, and answers nothing picked
        close();
        const door = document.activeElement;
        open();
        returnTo = door && door !== document.body ? door : null;
        // a pick closes the palette first and answers in the same turn, so leaving waits a turn to see which it was
        openArg({ ...spec, run: (value) => { picked = true; resolve(value); }, left: () => queueMicrotask(() => { if (!picked) resolve(null); }) }, { direct: true });
    });
}

export function toggle() {
    if (el && !el.hidden) close();
    else open();
}

export function isOpen() {
    return !!el && !el.hidden;
}

export function init() {
    // the topmost layer, so a phone's back reaches it first; Escape and back step out of a result's actions before closing
    window.registerOverlay?.({ id: 'commandPalette', tier: 0, close: () => { if (!back()) close(); }, visible: (node) => !node.hidden });
}

export default { init, open, close, toggle, isOpen, pick };
