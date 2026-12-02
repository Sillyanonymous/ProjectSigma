/**
 * The Online view's extension seam: every door extensions open on an Online site, the host handed in once by the module loader.
 */

import CoreAPI from '../core-api.js';

// ========================================
// THE HOST
// ========================================

// the extension host: the providers sit below it, so it is handed over once it has loaded, never imported
let host = null;

/**
 * Hand over the extension host (the module loader, once the host has loaded).
 * @param {{EXT_ACTION_EVENT: string, EXT_LIST_EVENT: string, hasActions: Function, getActions: Function, actionShows: Function, actionPressed: Function, runAction: Function, listsFor: Function, runList: Function}} extensionHost
 */
export function connectBrowseExtensions(extensionHost) {
    host = extensionHost;
    document.addEventListener(host.EXT_LIST_EVENT, onListsChanged);
    for (const [view, menu] of menus) paintListRows(view, menu);
}

const pid = (view) => String(view.provider?.id ?? '');
const esc = (s) => CoreAPI.escapeHtml(s);

// ========================================
// RESULT BUTTONS (browse.result.action)
// ========================================

const ACTION_SLOT = 'browseResult';
const ACTION_BOX = 'browse-result-actions';
// a card is a fixed box, as for its badges: past this many it shows the first ones, and the preview shows every one
const BUTTONS_PER_CARD = 3;

// provider id -> { view, hits: Map(key -> hit) }: the rows drawn while the slot was used, kept through a switch-off
const drawn = new Map();
// hit -> its frozen { providerId, key, hit }, built once however often the row draws
const bases = new WeakMap();
// the slot's changes are heard once anything was drawn, the click only while an action exists
let actionsHeard = false;
let clicksWired = false;
// a repaint asked for this turn: null for every row, else the keys
let pendingRepaint;

const actionsUsed = () => !!host && host.hasActions(ACTION_SLOT);

function baseOf(view, hit, key) {
    let base = bases.get(hit);
    if (!base || base.key !== key) {
        base = Object.freeze({ providerId: pid(view), key, hit: Object.freeze({ ...hit }) });
        bases.set(hit, base);
    }
    return base;
}

function keyOf(view, hit) {
    const key = hit ? view.hitLinkKey(hit) : null;
    return key == null || key === '' ? null : String(key);
}

// the actions one row shows on one surface, each with its toggle state
function shownFor(base, surface) {
    const context = Object.freeze({ ...base, surface, anchor: null });
    const room = surface === 'card' ? BUTTONS_PER_CARD : Infinity;
    const shown = [];
    for (const a of host.getActions(ACTION_SLOT)) {
        if (shown.length >= room) break;
        if (host.actionShows(a, context)) shown.push({ a, pressed: host.actionPressed(a, context) });
    }
    return shown;
}

function boxHtml(base, surface, shown) {
    if (!shown.length) return '';
    const buttons = shown.map(({ a, pressed }) => `<button type="button" class="browse-result-action${pressed ? ' is-pressed' : ''}" data-result-action="${esc(a.key)}" title="${esc(a.label)}" aria-label="${esc(a.label)}"${pressed === null ? '' : ` aria-pressed="${pressed}"`}><i class="fa-solid ${esc(a.icon)}" aria-hidden="true"></i></button>`).join('');
    return `<span class="${ACTION_BOX}" data-result-provider="${esc(base.providerId)}" data-result-key="${esc(base.key)}" data-result-surface="${surface}">${buttons}</span>`;
}

function rememberRow(view, key, hit) {
    let entry = drawn.get(pid(view));
    // a reloaded provider is a new view under the same id: its rows replace the old one's
    if (!entry || entry.view !== view) drawn.set(pid(view), entry = { view, hits: new Map() });
    entry.hits.set(key, hit);
    hearActions();
    wireClicks(true);
}

function previewRow(view) {
    const id = view.previewModalId;
    return id ? document.getElementById(id)?.querySelector('.browse-char-meta') || null : null;
}

/** A card's buttons for a row, inside its image: '' while no extension uses the slot. */
export function resultActionsHtml(view, hit) {
    if (!actionsUsed()) return '';
    const key = keyOf(view, hit);
    if (key === null) return '';
    rememberRow(view, key, hit);
    const base = baseOf(view, hit, key);
    return boxHtml(base, 'card', shownFor(base, 'card'));
}

/** The open preview's buttons at the end of its meta row (a phone lists them in the preview's menu). */
export function paintPreviewActions(view, hit) {
    if (!actionsUsed()) return;
    const row = previewRow(view);
    const key = keyOf(view, hit);
    if (!row) return;
    // the meta row outlives its previews: a row with no key must not keep the last one's buttons
    if (key === null) return row.querySelector(`.${ACTION_BOX}`)?.remove();
    rememberRow(view, key, hit);
    paintBox(row, row.querySelector(`.${ACTION_BOX}`), baseOf(view, hit, key), 'preview');
}

function hearActions() {
    if (actionsHeard) return;
    actionsHeard = true;
    document.addEventListener(host.EXT_ACTION_EVENT, onActionsChanged);
}

// capture, so the card's own click (its preview) never hears a button press
function wireClicks(on) {
    if (on === clicksWired) return;
    clicksWired = on;
    document[on ? 'addEventListener' : 'removeEventListener']('click', onClick, true);
}

function onClick(e) {
    const btn = e.target?.closest?.('button[data-result-action]');
    const box = btn?.closest(`.${ACTION_BOX}[data-result-key]`);
    if (!box) return;
    e.preventDefault();
    e.stopPropagation();
    const entry = drawn.get(box.dataset.resultProvider);
    const key = box.dataset.resultKey;
    const hit = entry?.hits.get(key);
    if (!hit) return;
    // the stopped click never reaches the document handler that closes the view's dropdowns
    entry.view.closeDropdowns();
    // a button pressed from a menu (the phone's preview) has no box to anchor beside
    const anchor = btn.getClientRects().length ? btn : null;
    const context = Object.freeze({ ...baseOf(entry.view, hit, key), surface: box.dataset.resultSurface, anchor });
    host.runAction(btn.dataset.resultAction, context, { settled: () => repaintSoon(key) });
}

function onActionsChanged(e) {
    if (e.detail?.slot !== ACTION_SLOT) return;
    repaintSoon(e.detail.refresh && e.detail.key != null ? String(e.detail.key) : null);
}

// the asks of one turn (an extension's actions leaving together, a run and a refresh) paint once
function repaintSoon(key) {
    const first = pendingRepaint === undefined;
    if (key === null) pendingRepaint = null;
    else if (pendingRepaint !== null) (pendingRepaint ||= new Set()).add(key);
    if (first) queueMicrotask(flushRepaint);
}

function flushRepaint() {
    const only = pendingRepaint;
    pendingRepaint = undefined;
    const live = actionsUsed();
    wireClicks(live);
    for (const { view, hits } of drawn.values()) {
        for (const gridId of view.libraryBadgeGridIds || []) {
            for (const card of document.getElementById(gridId)?.querySelectorAll('.browse-card[data-link-key]') || []) {
                const key = card.dataset.linkKey;
                if (only !== null && !only.has(key)) continue;
                const hit = hits.get(key);
                const box = card.querySelector(`.${ACTION_BOX}`);
                if (!live) box?.remove();
                else if (hit) paintBox(card.querySelector('.browse-card-image'), box, baseOf(view, hit, key), 'card');
            }
        }
        const previewed = view.previewHit;
        if (!live) previewRow(view)?.querySelector(`.${ACTION_BOX}`)?.remove();
        else if (previewed && (only === null || only.has(keyOf(view, previewed)))) paintPreviewActions(view, previewed);
    }
}

// the box drawn again: the same row's same buttons are only restamped, so a run's anchor and a keyboard's focus stay on them
function paintBox(parent, box, base, surface) {
    const shown = shownFor(base, surface);
    const same = box && box.dataset.resultKey === base.key && box.dataset.resultProvider === base.providerId;
    const buttons = same ? [...box.querySelectorAll('button[data-result-action]')] : [];
    if (shown.length && buttons.length === shown.length && shown.every(({ a }, i) => buttons[i].dataset.resultAction === a.key)) {
        shown.forEach(({ pressed }, i) => {
            buttons[i].classList.toggle('is-pressed', !!pressed);
            if (pressed === null) buttons[i].removeAttribute('aria-pressed');
            else buttons[i].setAttribute('aria-pressed', String(pressed));
        });
        return;
    }
    const focused = box?.contains(document.activeElement) ? document.activeElement.dataset.resultAction : null;
    box?.remove();
    const html = boxHtml(base, surface, shown);
    if (!html || !parent) return;
    parent.insertAdjacentHTML('beforeend', html);
    if (focused) [...parent.querySelectorAll(`.${ACTION_BOX} button[data-result-action]`)].find(b => b.dataset.resultAction === focused)?.focus({ preventScroll: true });
}

// ========================================
// LISTS (browse.list)
// ========================================

const LIST_SECTION = 'browse-ext-lists';
/** The Features button's mark while a list shows, which setFilterCount counts. */
export const LIST_SHOWN_ATTR = 'data-list-shown';

// view -> the key of the list it shows
const showing = new Map();
// view -> a generation bumped by each show and leave, so a list answering late never draws over what followed
const gens = new Map();
// view -> its Features menu as last built, so a list coming or going repaints its rows
const menus = new Map();

const bump = (view) => { const g = (gens.get(view) || 0) + 1; gens.set(view, g); return g; };
const menuOf = (view) => (menus.get(view)?.isConnected ? menus.get(view) : null);

function offered(view) {
    return host && typeof view.showResults === 'function' ? host.listsFor(pid(view)) : [];
}

const listEntry = (view, key) => offered(view).find(l => l.key === key);

// a view whose menu left the page was torn down (another site shows): its list ends quietly, no reload of a hidden site
function forgetView(view) {
    showing.delete(view);
    menus.delete(view);
    bump(view);
}

function sectionHtml(lists, shownKey) {
    const rows = lists.map(l => `<label class="filter-checkbox" title="${esc(l.extName)}"><input type="checkbox" data-ext-list="${esc(l.key)}"${l.key === shownKey ? ' checked' : ''}> <i class="fa-solid ${esc(l.icon)}"></i> ${esc(l.label)}</label>`).join('');
    return `<div class="${LIST_SECTION}"><hr class="browse-filter-divider"><div class="dropdown-section-title">From your extensions:</div>${rows}</div>`;
}

function setRows(view, checkedKey) {
    menuOf(view)?.querySelectorAll(`.${LIST_SECTION} input[data-ext-list]`).forEach(i => { i.checked = i.dataset.extList === checkedKey; });
}

function markButton(view, on) {
    const btn = document.getElementById(view.mobileFilterIds?.filters);
    if (!btn) return;
    btn.toggleAttribute(LIST_SHOWN_ATTR, on);
    view.refreshFeatureBadge();
}

/** The list rows at the end of a view's Features menu, built once its filters are wired; none while no list names the site. */
export function paintListRows(view, menu) {
    if (!menu) return;
    // a menu built anew is a view rebuilt (another site was shown), its grid drawn without the list
    if (menus.has(view) && menus.get(view) !== menu) leaveList(view);
    menus.set(view, menu);
    menu.querySelector(`.${LIST_SECTION}`)?.remove();
    const lists = offered(view);
    if (!lists.length) return;
    menu.insertAdjacentHTML('beforeend', sectionHtml(lists, showing.get(view)));
    menu.querySelector(`.${LIST_SECTION}`).addEventListener('change', (e) => onRowChange(view, e.target));
}

/** Whether a view shows an extension's list: the base's dispatch asks before it loads the site. */
export function listShowing(view) {
    return showing.has(view);
}

/** Stop showing a view's list, its row unchecked; with reload, the site's results come back. */
export function leaveList(view, { reload = false } = {}) {
    if (!showing.has(view)) return;
    showing.delete(view);
    bump(view);
    setRows(view, null);
    markButton(view, false);
    if (reload) view.reload();
}

function onRowChange(view, input) {
    const key = input?.dataset?.extList;
    if (!key) return;
    if (!input.checked) return leaveList(view, { reload: true });
    showList(view, key);
}

async function showList(view, key) {
    // a list its when() withdrew since the menu was built is not shown, the one showing kept
    if (!listEntry(view, key)) return setRows(view, showing.get(view) ?? null);
    const gen = bump(view);
    showing.set(view, key);
    setRows(view, key);
    view.enterListScope();
    markButton(view, true);
    const grid = document.getElementById(view.listGridId);
    if (grid) CoreAPI.renderSkeletonGrid(grid);
    const rows = await host.runList(key, { providerId: pid(view) });
    if (gens.get(view) !== gen) return;
    if (!menuOf(view)) return forgetView(view);
    if (!rows) return leaveList(view, { reload: true });
    try {
        await view.probeHits(rows);
        if (gens.get(view) !== gen) return;
        if (!menuOf(view)) return forgetView(view);
        view.showResults(rows);
    } catch (err) {
        // rows the site's own renderer cannot draw: never a grid left on its loading cards
        if (gens.get(view) !== gen) return;
        if (!menuOf(view)) return forgetView(view);
        console.error(`[Online] list ${key} could not be drawn on ${pid(view)}:`, err);
        const entry = listEntry(view, key);
        CoreAPI.showToast(`${entry?.extName ?? 'An extension'}: "${entry?.label ?? key}" could not be shown on this site; see the console`, 'error');
        return leaveList(view, { reload: true });
    }
    if (!rows.length) paintEmpty(view, key);
}

// a list with no rows says so, never a site's own "try another search"
function paintEmpty(view, key) {
    const grid = document.getElementById(view.listGridId);
    const entry = listEntry(view, key);
    if (!grid || !entry) return;
    grid.innerHTML = `<div class="browse-empty-state"><i class="fa-solid ${esc(entry.icon)} browse-empty-icon"></i><p class="browse-empty-title">${esc(entry.label)} is empty</p><p class="browse-empty-text">Nothing has been added to it on this site yet.</p></div>`;
}

// a registration change repaints the menus and ends a list taken away; a refresh asks the extension's showing list again, the menu left as built
function onListsChanged(e) {
    for (const [view, menu] of [...menus]) {
        if (!menu.isConnected) { forgetView(view); continue; }
        const key = showing.get(view);
        if (e.detail?.refresh) {
            if (!key || !key.startsWith(`${e.detail.extId}/`)) continue;
            // a list its when() now withdraws ends as a removal does
            if (!listEntry(view, key)) leaveList(view, { reload: true });
            else showList(view, key);
            continue;
        }
        const gone = key && !listEntry(view, key);
        paintListRows(view, menu);
        if (gone) leaveList(view, { reload: true });
    }
}
