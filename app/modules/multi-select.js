

import * as CoreAPI from './core-api.js';
import { actionsFor as extActionsFor, hasActions as extHasActions, runAction as extRunAction, EXT_ACTION_EVENT } from './extension-host.js';
import { defineCommand, runCommand } from './ext-registry.js';
import { registerFeedPatcher, settingsTouched } from './feed.js';
import Keymap from './keymap.js';

let isInitialized = false;

// ========================================
// THE SELECTION A VIEW OPTS INTO
// ========================================

// view -> its selection; a view's picks are its own, so a reader of one can never be handed another's ids
const SELECTIONS = new Map();
// the selection whose mode is on, or null: one mode at a time, drawn in the one bar
let live = null;

/**
 * A view's selection: ids picked by hand, or a Select All (the view's filter, its deselections, the server's count).
 * @param {string} view the view it belongs to
 * @param {object} spec noun, rows, idOf, rowEl, rowOf, fetchRows?, set?, verbs, slot?, contextKey?, contextRow?, command, canBegin?
 */
function createSelection(view, spec) {
    // the painted rows wearing the pick, for the sweep that clears them
    const pickedRows = spec.rows.split(',').map(s => `${s.trim()}.selected`).join(', ');
    return {
        view,
        spec,
        enabled: false,
        // a turn of the mode, or a Select All within one: an answer awaited in one turn never lands in another
        session: 0,
        picked: new Map(), // id -> row
        // a Select All: { filter, except: Set of deselected ids, count, the view's tally extras }, or null
        all: null,

        // the mode starts where its view can hold it, ending any other view's on the way
        enable() {
            // a selection is its view's: asked from another view (an extension's call), its mode does not start there
            if (this.enabled || CoreAPI.getCurrentView() !== view || (spec.canBegin && !spec.canBegin())) return;
            if (live && live !== this) live.disable();
            live = this;
            this.enabled = true;
            this.session++;
            document.body.classList.add('multi-select-mode');
            drawBar(this);
            this.updateToolbar();
            CoreAPI.debugLog(`[MultiSelect] Mode enabled (${view})`);
        },

        // Exit, the key and Escape end the mode and empty the selection through the command, so a wrapper hears it
        disable() {
            this.enabled = false;
            this.session++;
            if (live === this) {
                live = null;
                document.body.classList.remove('multi-select-mode');
            }
            this.updateToolbar();
            void runCommand(spec.command, { clear: true });
            CoreAPI.debugLog(`[MultiSelect] Mode disabled (${view})`);
        },

        // one row in or out, through the command
        toggle(id) {
            if (!this.enabled || !id) return;
            return runCommand(spec.command, { ids: [id], value: !this.isSelected(id) });
        },

        // a click on a row while the mode is on is a pick: the view's own click handler asks first, and stands down on true
        takeClick(id) {
            if (!this.enabled) return false;
            void this.toggle(id);
            return true;
        },

        // a right-click on a row that is one of several picked opens the selection's menu; null leaves the row its own
        menuFor(id) {
            return this.isSelected(id) && this.getCount() > 1 ? selectionMenu(this) : null;
        },

        // the bar's Select All: every row the view's query matches, through the command
        selectAll() {
            if (!this.enabled) return;
            return runCommand(spec.command, { all: true });
        },

        // a turn of its own: a Select All still counting, or rows still being read, land nowhere after it
        clearSelection() {
            this.session++;
            this.all = null;
            this.picked.clear();
            document.querySelectorAll(pickedRows).forEach(el => el.classList.remove('selected'));
            this.updateToolbar();
        },

        // deleted rows leave the selection so no verb acts on a ghost; a Select All is counted again
        forgetMany(ids) {
            if (this.all) {
                for (const id of ids) this.all.except.delete(id);
                retallySoon(this);
                return;
            }
            let gone = false;
            for (const id of ids) if (this.picked.delete(id)) gone = true;
            if (gone) this.updateToolbar();
        },

        // the page's row where it has one, the picked row otherwise; a Select All is a filter,
        // never a list (a verb reads getSelection)
        getSelected() {
            if (this.all) throw new Error('a Select All holds a filter: read getSelection()');
            return Array.from(this.picked, ([id, row]) => spec.rowOf(id) || row);
        },

        getCount() {
            return this.all ? this.all.count : this.picked.size;
        },

        // what a verb sends: exactly one of ids and filter, so it spreads into a command's args
        getSelection() {
            if (this.all) return { count: this.all.count, filter: selectionFilter(this) };
            return { count: this.picked.size, ids: [...this.picked.keys()] };
        },

        // "1 chat", "1,234 chats": a count in the view's own noun
        counted() {
            const n = this.getCount();
            return `${n.toLocaleString()} ${nounOf(spec, n)}`;
        },

        // the view re-asked: the Select All's own set recounts, any other set ends it; picked rows stay
        viewQueried(filter) {
            if (!this.all) return;
            if (filter !== null && spec.set.same(filter, this.all.filter)) { retallySoon(this); return; }
            void runCommand(spec.command, { clear: true });
            CoreAPI.showToast('Selection cleared: the view changed', 'info');
        },

        updateToolbar() {
            const toolbar = document.getElementById('multiSelectToolbar');
            if (!toolbar) return;
            if (live !== this) {
                if (!live) toolbar.classList.add('hidden');
                return;
            }
            const wasHidden = toolbar.classList.contains('hidden');
            toolbar.classList.remove('hidden');
            const count = this.getCount();
            const countEl = document.getElementById('multiSelectCount');
            if (countEl) countEl.textContent = count.toLocaleString();
            const labelEl = document.getElementById('multiSelectLabel');
            if (labelEl) labelEl.textContent = `${nounOf(spec, count)} selected`;
            // a verb does nothing with nothing picked, and one whose face follows the selection repaints
            for (const verb of spec.verbs) {
                const btn = document.getElementById(verb.id);
                if (!btn) continue;
                btn.disabled = count === 0;
                // the More's row for an off verb says why, where its title says what the verb does
                if (count === 0) btn.dataset.why = `No ${spec.noun[1]} selected`; else delete btn.dataset.why;
                verb.paint?.(btn, this);
            }
            renderExtensionVerbs(this);
            // fitted before its first paint rather than a frame after
            if (wasHidden) CoreAPI.refitRow(toolbar.querySelector('.multi-select-actions'));
        },

        isSelected(id) {
            return this.all ? !this.all.except.has(id) : this.picked.has(id);
        },

        // the body of the view's select command, which the view's own module defines by name
        select(args) {
            return selectFrom(this, args);
        },
    };
}

const nounOf = (spec, n) => spec.noun[n === 1 ? 0 : 1];

/**
 * Give a view the batch selection: its own picks, the bar while its mode is on, its end when the view is left.
 * @param {string} view the view's id, as getCurrentView answers it
 * @param {object} spec what the view's rows, set, verbs and words are (createSelection)
 * @returns the view's selection
 */
function defineSelection(view, spec) {
    if (SELECTIONS.has(view)) throw new Error(`defineSelection: the view "${view}" has a selection already`);
    const sel = createSelection(view, spec);
    SELECTIONS.set(view, sel);
    // the selection is its view's: left for another view it ends; the view's own tab pressed again is no leave
    sel.offExit = CoreAPI.onViewExit(view, (next) => { if (next !== view && sel.enabled) sel.disable(); });
    return sel;
}

// a view's selection taken back (its extension switched off): its mode ended, its leave hook and its bar gone
function removeSelection(sel) {
    if (SELECTIONS.get(sel.view) !== sel) return;
    if (sel.enabled) sel.disable();
    SELECTIONS.delete(sel.view);
    sel.offExit?.();
    const toolbar = document.getElementById('multiSelectToolbar');
    if (toolbar?.dataset.view === sel.view) delete toolbar.dataset.view;
}

// the Select All's filter as a verb sends it: the view's set, less the ids deselected since
function selectionFilter(sel) {
    const { filter, except } = sel.all;
    if (!except.size) return filter;
    const p = new URLSearchParams(filter);
    p.set('notIds', [...except].join(','));
    return p.toString();
}

// recount after a write moved the set: once per burst, a stale answer dropped, a failed count keeps the last
const RETALLY_MS = 150;
function retallySoon(sel) {
    clearTimeout(sel.retallyTimer);
    sel.retallyTimer = setTimeout(() => retallyNow(sel), RETALLY_MS);
}
async function retallyNow(sel) {
    const held = sel.all;
    if (!held) return;
    let tally;
    try { tally = await sel.spec.set.tally(selectionFilter(sel)); } catch (e) { console.warn('[MultiSelect] the selection could not be counted again:', e.message); return; }
    if (sel.all !== held) return;
    held.count = tally.total;
    Object.assign(held, sel.spec.set.held?.(tally));
    sel.updateToolbar();
}

// ========================================
// THE SELECT COMMAND
// ========================================

// select: { ids, value } | { all } | { clear }, answering the count; under a Select All ids edit its exceptions
async function selectFrom(sel, { ids, value = true, all = false, clear = false } = {}) {
    const { spec } = sel;
    if (clear) {
        sel.clearSelection();
        return sel.getCount();
    }
    if (!sel.enabled) {
        // run from another view it goes to its own first; a view that cannot start one now refuses
        if (CoreAPI.getCurrentView() !== sel.view) await CoreAPI.goToView(sel.view);
        if (CoreAPI.getCurrentView() !== sel.view || (spec.canBegin && !spec.canBegin())) throw new Error(`${spec.command}: this view cannot start a selection now`);
        sel.enable();
    }
    if (all) {
        await selectAllNow(sel);
        return sel.getCount();
    }
    const list = (Array.isArray(ids) ? ids : []).map(String);
    if (sel.all) {
        await selectWithinAll(sel, list, value);
        return sel.getCount();
    }
    // the ids the page has not loaded, read in one request per hundred rather than one each
    const unheld = value ? [...new Set(list.filter(id => !spec.rowOf(id)))] : [];
    if (unheld.length) {
        const { session } = sel;
        await spec.fetchRows?.(unheld);
        // the mode ended while the rows were read, or began again: nothing is picked into another turn of it
        if (sel.session !== session) return sel.getCount();
    }
    for (const id of list) {
        const el = spec.rowEl(id);
        if (value) {
            const row = spec.rowOf(id);
            if (!row) continue;
            sel.picked.set(id, row);
            el?.classList.add('selected');
        } else {
            sel.picked.delete(id);
            el?.classList.remove('selected');
        }
    }
    sel.updateToolbar();
    return sel.getCount();
}

// a Select All's deselect/reselect: a painted row moves the count itself, any other id is counted by the server once
async function selectWithinAll(sel, list, value) {
    const held = sel.all;
    let recount = false;
    for (const id of list) {
        if (value ? !held.except.has(id) : held.except.has(id)) continue;
        const el = sel.spec.rowEl(id);
        if (value) held.except.delete(id); else held.except.add(id);
        el?.classList.toggle('selected', value);
        const row = el ? sel.spec.rowOf(id) : null;
        if (!row) { recount = true; continue; }
        const step = value ? 1 : -1;
        held.count += step;
        sel.spec.set.step?.(held, row, step);
    }
    sel.updateToolbar();
    if (recount) await retallyNow(sel);
}

// select-all means the whole result set: held as the view's filter, counted by the server in one request, no ids read
async function selectAllNow(sel) {
    const { set } = sel.spec;
    if (!set) return;
    const filter = set.filter();
    if (filter === null) {
        CoreAPI.showToast('This view matches nothing to select', 'info');
        return;
    }
    // a Select All is a turn of its own: an earlier one still counting, or a read of rows, lands nowhere after it
    const session = ++sel.session;
    const tally = await set.tally(filter);
    if (sel.session !== session) return;
    // the view moved to another set while this one was counted: it is not held, and rows picked before it stay
    const now = set.filter();
    if (now === null || !set.same(filter, now)) {
        CoreAPI.showToast('Select All cancelled: the view changed', 'info');
        return;
    }
    sel.picked.clear();
    sel.all = { filter, except: new Set(), count: tally.total, ...set.held?.(tally) };
    document.querySelectorAll(sel.spec.rows).forEach(el => {
        if (sel.spec.idOf(el)) el.classList.add('selected');
    });
    sel.updateToolbar();
}

// a set the server could not read leaves the selection as it was and says so (the phone's confirm replays this click)
function selectAllFromToolbar() {
    return Promise.resolve(live?.selectAll())
        .catch(e => CoreAPI.showToast(`Could not select them all: ${e.message}`, 'error'));
}

// ========================================
// THE BAR
// ========================================

function injectMultiSelectToolbar() {
    if (document.getElementById('multiSelectToolbar')) return;

    const toolbarHtml = `
    <div id="multiSelectToolbar" class="multi-select-toolbar hidden" role="toolbar">
        <div class="multi-select-left">
            <div class="multi-select-badge">
                <i class="fa-solid fa-layer-group"></i>
                <span id="multiSelectCount">0</span>
            </div>
            <span id="multiSelectLabel" class="multi-select-label"></span>
        </div>

        <div class="multi-select-actions">
            <button id="multiSelectAllBtn" class="ms-btn ms-btn-ghost" data-overflow-label="Select all">
                <i class="fa-solid fa-check-double"></i>
                <span>Select All</span>
            </button>
            <div id="multiSelectViewActions" class="ms-view-actions"></div>
            <div id="multiSelectExtActions" class="ms-ext-actions"></div>
            <button id="multiSelectMoreBtn" class="ms-btn ms-btn-more" title="More actions" aria-label="More actions">
                <i class="fa-solid fa-ellipsis"></i>
                <span>More</span>
            </button>
        </div>

        <div class="multi-select-right">
            <div class="ms-divider"></div>
            <div id="multiSelectDangerActions" class="ms-view-actions"></div>
            <button id="multiSelectExitBtn" class="ms-btn ms-btn-exit" title="Exit multi-select mode (Esc)">
                <i class="fa-solid fa-arrow-right-from-bracket"></i>
            </button>
        </div>
    </div>`;

    const galleryContent = document.querySelector('.gallery-content');
    if (galleryContent) {
        galleryContent.insertAdjacentHTML('beforebegin', toolbarHtml);
    } else {
        const header = document.querySelector('header.topbar');
        if (header) {
            header.insertAdjacentHTML('afterend', toolbarHtml);
        } else {
            document.body.insertAdjacentHTML('afterbegin', toolbarHtml);
        }
    }

    const toolbar = document.getElementById('multiSelectToolbar');
    document.getElementById('multiSelectAllBtn')?.addEventListener('click', selectAllFromToolbar);
    document.getElementById('multiSelectExitBtn')?.addEventListener('click', () => live?.disable());
    // one listener for every view's verbs and every extension's: the bar's middle is redrawn as the view changes
    toolbar.addEventListener('click', (e) => {
        const ext = e.target.closest('[data-ext-action]');
        if (ext) { runExtensionVerb(ext.dataset.extAction); return; }
        const btn = e.target.closest('[data-ms-verb]');
        const verb = btn && live?.spec.verbs.find(v => v.id === btn.id);
        if (verb) verb.run(live.getSelection(), live);
    });
    // the bar keeps what fits, the rest behind More (extension verbs last); a phone keeps only the verbs marked for its bar
    const actions = toolbar.querySelector('.multi-select-actions');
    CoreAPI.fitRow(actions, {
        entries: () => [...actions.querySelectorAll('.ms-btn:not(#multiSelectMoreBtn)')],
        more: document.getElementById('multiSelectMoreBtn'),
        always: (el) => CoreAPI.isMobileMode() && !el.hasAttribute('data-phone-bar'),
    });
    // a verb that came or went while selecting shows or leaves at once, and a setting written here asks them again
    document.addEventListener(EXT_ACTION_EVENT, (e) => {
        if (live && e.detail?.slot === live.spec.slot) renderExtensionVerbs(live);
    });
    // the feed runs the shell's settings patcher first, so the when()s read what it re-read
    registerFeedPatcher('setting', patchExtensionVerbsFromFeed);
}

const verbButtonHtml = (v) => {
    const label = CoreAPI.escapeHtml(v.label);
    const more = v.overflowLabel ? ` data-overflow-label="${CoreAPI.escapeHtml(v.overflowLabel)}"` : '';
    return `<button id="${CoreAPI.escapeHtml(v.id)}" class="ms-btn${v.danger ? ' ms-btn-danger' : ''}" title="${CoreAPI.escapeHtml(v.title)}"${more}${v.phoneBar ? ' data-phone-bar' : ''} data-ms-verb><i class="${CoreAPI.escapeHtml(v.icon)}"></i><span>${label}</span></button>`;
};

// the bar as the live view words and stocks it; drawn when the view changes, so a view's buttons last across its modes
function drawBar(sel) {
    const toolbar = document.getElementById('multiSelectToolbar');
    if (!toolbar || toolbar.dataset.view === sel.view) return;
    const { spec } = sel;
    toolbar.dataset.view = sel.view;
    toolbar.setAttribute('aria-label', `Selected ${spec.noun[1]}`);
    // the label keeps room for its wider wording, so one pick more moves no verb
    document.getElementById('multiSelectLabel').dataset.widest = `${spec.noun[1]} selected`;
    const allBtn = document.getElementById('multiSelectAllBtn');
    allBtn.hidden = !spec.set;
    allBtn.title = `Select all filtered ${spec.noun[1]}`;
    document.getElementById('multiSelectViewActions').innerHTML = spec.verbs.filter(v => !v.danger).map(verbButtonHtml).join('');
    const danger = spec.verbs.filter(v => v.danger);
    document.getElementById('multiSelectDangerActions').innerHTML = danger.map(verbButtonHtml).join('');
    // the rule before the danger verbs goes with them
    toolbar.querySelector('.ms-divider').hidden = !danger.length;
    // another view's extension verbs never linger: the group is asked again for this one
    const ext = document.getElementById('multiSelectExtActions');
    delete ext.dataset.shown;
    ext.innerHTML = '';
}

/**
 * The phone's sheet in front of a bar button: the verb's own words, or Select All's; null for a button with none.
 * @param {HTMLElement} btn a button of the bar
 * @returns {{icon: string, title: string, desc: string, label: string, still: () => boolean}|null}
 */
function confirmOf(btn) {
    if (!live) return null;
    const sel = live, { spec, session } = sel;
    // the confirmed tap is for the turn of the mode that asked: ended or begun again since, it is dropped
    const still = () => live === sel && sel.session === session;
    if (btn.id === 'multiSelectAllBtn') {
        const shown = spec.set?.shown?.();
        const desc = shown == null ? `Select all filtered ${spec.noun[1]}` : `Select all ${shown.toLocaleString()} filtered ${nounOf(spec, shown)}`;
        return { icon: 'fa-solid fa-check-double', title: 'Select All', desc, label: 'Select All', still };
    }
    const verb = spec.verbs.find(v => v.id === btn.id);
    const words = verb?.confirm?.(sel);
    return words ? { icon: verb.icon, ...words, still } : null;
}

// ========================================
// THE MENU OF A SELECTION
// ========================================

/**
 * A selection's right-click menu: the bar's verbs by group, an extension's, the danger verbs, Clear Selection.
 * @param {object} sel
 * @returns {object[]} context menu items
 */
function selectionMenu(sel) {
    const { spec } = sel;
    const noun = nounOf(spec, sel.getCount());
    const items = [{ type: 'header', label: `${sel.getCount().toLocaleString()} ${noun[0].toUpperCase()}${noun.slice(1)} Selected` }];
    const rowsOf = (v) => v.menuRows?.(sel) || [{ icon: v.icon, label: v.menuLabel || v.label, className: v.danger ? 'danger' : undefined, action: () => (v.menuRun || v.run)(sel.getSelection(), sel) }];
    const groups = [...new Set(spec.verbs.filter(v => !v.danger).map(v => v.group || 1))].sort((a, b) => a - b);
    for (const g of groups) {
        for (const v of spec.verbs) if (!v.danger && (v.group || 1) === g) items.push(...rowsOf(v));
        items.push({ type: 'separator' });
    }
    // extension verbs behind their own separator, with the bar's contexts; the phone's sheet clones this menu
    const acts = spec.slot ? extActionsFor(spec.slot, whenContext(sel)) : [];
    if (acts.length) {
        for (const a of acts) items.push({ icon: `fa-solid ${a.icon}`, label: a.label, action: () => runExtensionVerb(a.key, sel) });
        items.push({ type: 'separator' });
    }
    const danger = spec.verbs.filter(v => v.danger);
    if (danger.length) {
        for (const v of danger) items.push(...rowsOf(v));
        items.push({ type: 'separator' });
    }
    items.push({ icon: 'fa-solid fa-xmark', label: 'Clear Selection', className: 'secondary', action: () => runCommand(spec.command, { clear: true }) });
    return items;
}

// ========================================
// EXTENSION VERBS
// ========================================

// when()'s context: count, filter and the rows copied once on first read (null under a Select All: unknown, not empty)
function whenContext(sel) {
    const selection = { count: sel.getCount(), filter: sel.all ? selectionFilter(sel) : null };
    const key = sel.spec.contextKey;
    if (sel.all) return { [key]: null, selection };
    let rows = null;
    return { get [key]() { return rows || (rows = contextRows(sel, sel.getSelected())); }, selection };
}

// a view's rows as an extension is handed them: the view's own public shape of a row where it has one
function contextRows(sel, rows) {
    return sel.spec.contextRow ? rows.map(sel.spec.contextRow) : rows;
}

/**
 * An extension verb's run context: the rows read at the click (a Select All walks its set a page at a time) and the selection.
 * @returns {Promise<object>} the rows under the view's context key, and selection { count, filter }
 */
async function runContext(sel) {
    const picked = sel.getSelection();
    const selection = { count: picked.count, filter: picked.filter ?? null };
    const key = sel.spec.contextKey;
    if (picked.filter === undefined) return { [key]: contextRows(sel, sel.getSelected()), selection };
    const rows = [];
    for await (const page of sel.spec.set.walk(picked.filter)) for (const row of page) rows.push(row);
    return { [key]: contextRows(sel, rows), selection };
}

// An extension's verb over the selection (the bar's and the menu's); a set the server could
// not read runs nothing and says so
async function runExtensionVerb(key, sel = live) {
    if (!sel) return;
    let context;
    try { context = await runContext(sel); } catch (e) {
        CoreAPI.showToast(`Could not read the selection: ${e.message}`, 'error');
        return;
    }
    extRunAction(key, context);
}

// extension verbs beside the view's: when() is asked on every change, the group repainted only when its verbs changed
function renderExtensionVerbs(sel) {
    const box = document.getElementById('multiSelectExtActions');
    if (!box) return;
    // nothing registered: one map read per toolbar update, never a copy of the selection
    if (!sel.spec.slot || !extHasActions(sel.spec.slot)) {
        if (box.dataset.shown !== '') { box.dataset.shown = ''; box.innerHTML = ''; CoreAPI.refitRow(box.parentElement); }
        return;
    }
    const acts = extActionsFor(sel.spec.slot, whenContext(sel));
    const shown = acts.map(a => `${a.key}\n${a.label}\n${a.icon}`).join('\n\n');
    if (box.dataset.shown === shown) return;
    box.dataset.shown = shown;
    box.innerHTML = acts.map(a => {
        const label = CoreAPI.escapeHtml(a.label);
        return `<button class="ms-btn" data-ext-action="${CoreAPI.escapeHtml(a.key)}" data-overflow-group="Extensions" title="${label}"><i class="fa-solid ${CoreAPI.escapeHtml(a.icon)}"></i><span>${label}</span></button>`;
    }).join('');
    CoreAPI.refitRow(box.parentElement);
}

// another tab's write of an extension's setting asks the drawn bar's when()s again, as a write here does
function patchExtensionVerbsFromFeed(records) {
    if (!live || !live.spec.slot || !extHasActions(live.spec.slot)) return;
    if (settingsTouched(records, (k) => String(k).startsWith('ext:'))) renderExtensionVerbs(live);
}

// ========================================
// THE CHARACTERS VIEW'S SELECTION
// ========================================

let MultiSelect = null;

// A selection's count and its favourites, counted by the server over the set: one request whatever
// the set's size
async function tallySelection(filter) {
    return CoreAPI.readAnswer(await CoreAPI.apiRequest('/characters/tally', 'POST', { filter }));
}

// one walk of the selection that stops at the first non-favorite, never a copy of it
function areAllSelectedFavorited() {
    if (!MultiSelect.picked.size) return false;
    for (const [id, row] of MultiSelect.picked) {
        if (!CoreAPI.isCharacterFavorite(CoreAPI.getCharacterById(id) || row)) return false;
    }
    return true;
}

// the bar's star: a Select All's from the server's count, a picked one off its rows
function allFavorited() {
    if (MultiSelect.all) return MultiSelect.all.count > 0 && MultiSelect.all.favorites === MultiSelect.all.count;
    return areAllSelectedFavorited();
}

// a favorite anywhere can change the bar's star: picked unloaded rows take the write's ids, a Select All recounts
function favoritesChanged(ids = [], value = undefined) {
    if (MultiSelect.all) { retallySoon(MultiSelect); return; }
    if (value !== undefined) for (const id of ids) { const row = MultiSelect.picked.get(id); if (row) row.fav = value; }
    if (MultiSelect.enabled) updateFavoriteToggleState();
}

// the Favorite verb's face: it offers the opposite of what the whole selection is
function updateFavoriteToggleState() {
    const btn = document.getElementById('multiSelectFavToggleBtn');
    if (!btn) return;

    const unfavorite = MultiSelect.allFavorited();
    const state = unfavorite ? 'unfavorite' : 'favorite';
    if (btn.dataset.state === state) return;
    btn.dataset.state = state;
    btn.innerHTML = unfavorite
        ? '<i class="fa-regular fa-star"></i><span>Unfavorite</span>'
        : '<i class="fa-solid fa-star"></i><span>Favorite</span>';
    btn.title = unfavorite ? 'Remove all from favorites' : 'Add all to favorites';
    btn.classList.toggle('ms-btn-ghost', unfavorite);
    // Unfavorite is the wider label, so the bar's cutoff moves with it
    CoreAPI.refitRow(btn.closest('.multi-select-actions'));
}

// The Characters verbs, one list for the bar, the More and the menu of a selection; group orders the menu's blocks
function characterVerbs() {
    const menu = () => CoreAPI.getModule('context-menu');
    return [
        {
            id: 'multiSelectBatchTagBtn', icon: 'fa-solid fa-tags', label: 'Tags', menuLabel: 'Edit Tags', title: 'Edit tags on selected characters',
            overflowLabel: 'Edit tags', phoneBar: true, group: 1,
            confirm: (sel) => ({ title: 'Batch Tagging', desc: `Edit tags on ${sel.getCount().toLocaleString()} selected ${nounOf(sel.spec, sel.getCount())}`, label: 'Open' }),
            run: () => CoreAPI.getModule('batch-tagging')?.openModal?.(),
        },
        {
            id: 'multiSelectFavToggleBtn', icon: 'fa-solid fa-star', label: 'Favorite', title: 'Toggle favorites', phoneBar: true, group: 2,
            paint: updateFavoriteToggleState,
            confirm: (sel) => ({ title: MultiSelect.allFavorited() ? 'Remove from Favorites' : 'Add to Favorites', desc: `${sel.counted()} will be updated`, label: 'Confirm' }),
            run: () => menu()?.bulkToggleFavorites?.(!MultiSelect.allFavorited()),
            menuRows: () => [
                { icon: 'fa-solid fa-star', label: 'Add All to Favorites', action: () => menu()?.bulkToggleFavorites?.(true) },
                { icon: 'fa-regular fa-star', label: 'Remove All from Favorites', action: () => menu()?.bulkToggleFavorites?.(false) },
            ],
        },
        {
            id: 'multiSelectExportBtn', icon: 'fa-solid fa-download', label: 'Export', menuLabel: 'Export All', title: 'Export all selected characters',
            overflowLabel: 'Export', group: 3,
            confirm: (sel) => ({ title: 'Export Characters', desc: `Export ${sel.counted()}: a bundle, card files or provider links`, label: 'Export' }),
            run: (selection) => CoreAPI.getModule('batch-transfer')?.openExportChooser?.(selection),
            // the menu's row exports at once, by the setting; the bar's opens the chooser
            menuRun: () => menu()?.bulkExport?.(),
        },
        {
            id: 'multiSelectCheckUpdatesBtn', icon: 'fa-solid fa-arrows-rotate', label: 'Updates', menuLabel: 'Check for Updates',
            title: 'Check selected characters for updates from linked providers', overflowLabel: 'Check for updates', group: 1,
            confirm: (sel) => ({ title: 'Check for Updates', desc: `Check ${sel.counted()} for provider updates`, label: 'Check' }),
            run: () => CoreAPI.getModule('card-updates')?.checkSelectedCharacters?.(),
        },
        {
            // always on the background queue, whatever the media setting: a batch never holds the page
            id: 'multiSelectDownloadMediaBtn', icon: 'fa-solid fa-cloud-arrow-down', label: 'Media', menuLabel: 'Download Media',
            title: 'Download the media of the selected characters, in the background', overflowLabel: 'Download media', group: 1,
            run: (selection) => { if (selection.count) CoreAPI.queueMediaDownloads(selection); },
        },
        {
            id: 'multiSelectPlaylistBtn', icon: 'fa-solid fa-list-ul', label: 'Playlist', menuLabel: 'Add to Playlist', title: 'Add selected characters to a playlist',
            overflowLabel: 'Add to playlist', group: 1,
            run: (selection) => { if (selection.count) CoreAPI.openPlaylistPicker(selection); },
        },
        {
            id: 'multiSelectDeleteBtn', icon: 'fa-solid fa-trash', label: 'Delete', menuLabel: 'Delete All', title: 'Delete all selected characters', danger: true,
            run: () => menu()?.bulkDelete?.(),
        },
    ];
}

function defineCharactersSelection() {
    MultiSelect = defineSelection('characters', {
        noun: ['character', 'characters'],
        rows: '.char-card',
        idOf: (el) => el.dataset.charId,
        rowEl: (id) => document.querySelector(`.char-card[data-char-id="${CSS.escape(id)}"]`),
        rowOf: (id) => CoreAPI.getCharacterById(id),
        fetchRows: (ids) => CoreAPI.fetchCharactersByIds(ids),
        set: {
            filter: () => CoreAPI.currentViewFilter(),
            tally: tallySelection,
            held: (tally) => ({ favorites: tally.favorites }),
            // a painted card moved in or out of a Select All moves its star's count with it
            step: (held, row, step) => { if (CoreAPI.isCharacterFavorite(row)) held.favorites += step; },
            same: (a, b) => CoreAPI.sameSet(a, b),
            shown: () => CoreAPI.getCurrentCharacters().length,
            walk: (filter) => CoreAPI.walkCharacterSetWhere(filter),
        },
        verbs: characterVerbs(),
        slot: 'bulk',
        contextKey: 'characters',
        command: 'library.select',
    });
    defineCommand('library.select', (args) => MultiSelect.select(args), { title: 'Select characters' });

    MultiSelect.favoritesChanged = favoritesChanged;
    MultiSelect.allFavorited = allFavorited;
    CoreAPI.onCharactersDeleted((ids) => MultiSelect.forgetMany(ids));

    window.MultiSelect = MultiSelect;
}

// ========================================
// THE MODE'S KEY AND ITS LAYER
// ========================================

function setupKeyboardShortcuts() {
    document.addEventListener('keydown', (e) => {
        if (!Keymap.is(e, 'library.selectionMode')) return;
        const sel = SELECTIONS.get(CoreAPI.getCurrentView());
        if (!sel) return;
        // a dialog open over the view keeps the key
        if (CoreAPI.hasOpenOverlay(['multiSelectToolbar'])) return;
        e.preventDefault();
        // a held key is one press
        if (e.repeat) return;
        // on a focused row in the mode the key ticks that row, as it ticks a checkbox; Escape and Exit end the mode
        const focused = sel.enabled && e.target.matches?.(sel.spec.rows) ? sel.spec.idOf(e.target) : null;
        if (focused) { void sel.toggle(focused); return; }

        if (sel.enabled) {
            sel.disable();
        } else {
            sel.enable();
        }
    });
}

function init() {
    if (isInitialized) {
        console.warn('[MultiSelect] Already initialized');
        return;
    }

    injectMultiSelectToolbar();
    setupKeyboardShortcuts();
    defineCharactersSelection();

    // the doors a view opts in through, and the phone's sheet asks; a view defined before this module loaded is taken now
    window.defineSelection = (view, spec) => {
        const sel = defineSelection(view, spec);
        return () => removeSelection(sel);
    };
    window.selectionOf = (view) => SELECTIONS.get(view) || null;
    window.selectionConfirmOf = confirmOf;
    for (const [view, spec] of window._pendingSelections.splice(0)) defineSelection(view, spec);

    // Tier 10 - mode toggle, closes after all modals/dropdowns
    window.registerOverlay?.({
        id: 'multiSelectToolbar',
        tier: 10,
        close: () => live?.disable(),
        visible: () => !!live,
    });

    isInitialized = true;
    CoreAPI.debugLog('[MultiSelect] Module initialized');
}

export default {
    init,
};
