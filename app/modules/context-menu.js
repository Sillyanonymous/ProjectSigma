import * as CoreAPI from './core-api.js';
import { actionsFor as extActionsFor, runAction as extRunAction } from './extension-host.js';
import { defineCommand, runCommand } from './ext-registry.js';

async function copyLinks(urls) {
    if (!(await CoreAPI.copyTextToClipboard(urls.join('\n')))) throw new Error('The clipboard refused the links');
}

let isInitialized = false;
let menuElement = null;
let openedFrom = null; // what held focus when the menu opened, given it back when the menu closes
let opener = null; // the control whose click opened the menu: a click on it again closes the menu
let dismissedBy = null; // the click that closed the menu on its opener, whose own handler then asks for it again
const isOpen = () => menuElement.classList.contains('visible');

export function init() {
    if (isInitialized) {
        console.warn('[ContextMenu] Already initialized');
        return;
    }
    
    createMenu();
    setupGlobalListeners();
    defineCommand('character.export', exportCharactersFrom, { title: 'Export characters' });

    window.registerOverlay?.({
        id: 'clContextMenu',
        tier: 8,
        close: () => hide(),
        visible: isOpen,
    });
    // the icon picker is on the page only while it is open, over the dialog it was opened from
    window.registerOverlay?.({ id: 'clIconPicker', tier: 1, close: () => closeIconPicker({ focusAnchor: true }), visible: (el) => !!el });
    // a layout switched live moves what it hung from
    document.addEventListener('cl-mobile-mode-change', () => closeIconPicker());

    isInitialized = true;
    CoreAPI.debugLog('[ContextMenu] Module initialized');
}

function createMenu() {
    menuElement = document.createElement('div');
    menuElement.id = 'clContextMenu';
    menuElement.className = 'cl-context-menu';
    menuElement.setAttribute('role', 'menu');
    menuElement.addEventListener('keydown', onMenuKey);
    document.body.appendChild(menuElement);
}

function setupGlobalListeners() {
    // capture, so a control that stops its own click (a select's trigger) still closes the menu
    document.addEventListener('click', (e) => {
        if (menuElement.contains(e.target)) return;
        dismissedBy = isOpen() && opener?.contains(e.target) ? e : null;
        hide();
    }, true);
    
    // a tall menu scrolls itself to reach its lower rows; only a scroll elsewhere closes it
    document.addEventListener('scroll', (e) => {
        if (menuElement.contains(e.target)) return;
        hide();
    }, true);

    // Delegated so cards created before the module loaded still get a menu
    document.addEventListener('contextmenu', (e) => {
        const card = e.target.closest('.char-card');
        if (card) {
            const charId = card.dataset.charId;
            if (charId) {
                const char = CoreAPI.getCharacterById(charId);
                if (char) {
                    show(e, char, card);
                }
            }
        }
    });
}

// last in the body, so it paints over and takes Escape before an equal-z popover opened earlier (a group's list)
function toFront() {
    if (document.body.lastElementChild !== menuElement) document.body.appendChild(menuElement);
}

// the one way the menu opens: its rows drawn, laid out unseen so its size can place it, then shown
function open(items, x, y) {
    // one popover at a time: a menu opened by a key leaves no picker beside it
    closeIconPicker();
    toFront();
    renderMenu(items);
    menuElement.style.visibility = 'hidden';
    menuElement.classList.add('visible');
    placeMenu(menuElement, x, y);
    menuElement.style.visibility = '';
    opened();
}

// the control a click opened the menu from: its button, else what was clicked
const openerOf = (event) => (typeof event.target?.closest === 'function' ? event.target.closest('button, [role="button"], a, summary') || event.target : null);

/** A character's menu at the pointer (a card's right-click). */
export function show(event, char, cardElement) {
    event.preventDefault();
    event.stopPropagation();
    opener = null;
    open(buildMenuItems(char, cardElement), event.clientX, event.clientY);
}

/** Where a menu asked for by this event stands: its pointer, or under what it was asked on when it has none (a keyboard's menu). */
export function menuAnchor(event, el = null) {
    if (event.clientX || event.clientY) return { x: event.clientX, y: event.clientY };
    const box = (el || event.target)?.getBoundingClientRect?.();
    return box ? { x: box.left, y: box.bottom } : { x: 0, y: 0 };
}

/**
 * A menu of the caller's own items, no character behind it; a click on the control that opened it closes it.
 * @param {Event} event the click or right-click that asks for it, itself and never a copy
 * @param {{x: number, y: number}|null} [at] a viewport point to anchor to; absent, the pointer, or under the target when the event has none
 */
export function showItems(event, items, at = null) {
    if (!menuElement) return;
    event.preventDefault();
    event.stopPropagation();
    if (event === dismissedBy) { dismissedBy = null; return; }
    opener = event.type === 'click' ? openerOf(event) : null;
    const p = at || menuAnchor(event);
    open(items, p.x, p.y);
}

/** A second menu in the first's place: asked once the click that chose it has closed the first. */
export function showAgain(at, items) {
    setTimeout(() => showItems({ preventDefault() {}, stopPropagation() {}, clientX: at.x, clientY: at.y }, items, at), 0);
}

export function hide() {
    if (!isOpen()) return;
    menuElement.classList.remove('visible');
    opener = null;
    const back = openedFrom;
    openedFrom = null;
    if (back?.isConnected && (menuElement.contains(document.activeElement) || document.activeElement === document.body)) back.focus({ preventScroll: true });
}

// the keyboard's way in: the first usable row takes focus (the phone reads the menu through its own sheet)
function opened() {
    const active = document.activeElement;
    if (!menuElement.contains(active)) openedFrom = active && active !== document.body ? active : null;
    if (document.documentElement.classList.contains('cl-mobile')) return;
    menuElement.querySelector('.cl-context-menu-item:not(.disabled)')?.focus({ preventScroll: true });
}

function onMenuKey(e) {
    menuKeys(e, [...menuElement.querySelectorAll('.cl-context-menu-item:not(.disabled)')], { press: (row) => row.click(), close: hide });
}

/**
 * A menu's keys over its rows: arrows, Home and End move focus, Enter and Space press, Escape closes, Tab leaves.
 * @param {KeyboardEvent} e
 * @param {HTMLElement[]} rows the rows a press can reach, in order
 * @param {{ press: (row: HTMLElement) => void, close: () => void, leave?: () => void }} acts leave defaults to close
 */
export function menuKeys(e, rows, { press, close, leave = close }) {
    const at = rows.indexOf(document.activeElement);
    const go = (i) => { e.preventDefault(); rows[(i + rows.length) % rows.length]?.focus({ preventScroll: true }); };
    if (e.key === 'ArrowDown') go(at + 1);
    else if (e.key === 'ArrowUp') go(at < 0 ? rows.length - 1 : at - 1);
    else if (e.key === 'Home') go(0);
    else if (e.key === 'End') go(rows.length - 1);
    else if ((e.key === 'Enter' || e.key === ' ') && at >= 0) { e.preventDefault(); press(rows[at]); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
    else if (e.key === 'Tab') leave();
}

function buildMenuItems(char, cardElement) {
    // a picked card with several picked opens the selection's menu, built from the bar's own verbs
    return CoreAPI.selectionOf('characters')?.menuFor(char.id) || buildSingleMenuItems(char, cardElement);
}

function buildSingleMenuItems(char, cardElement) {
    const isFavorite = CoreAPI.isCharacterFavorite(char);
    
    const isSelected = CoreAPI.isCharacterSelected(char.id);
    const multiSelectEnabled = CoreAPI.isMultiSelectEnabled();
    
    const providerMatch = CoreAPI.getCharacterProvider(char);
    const provider = providerMatch?.provider || null;
    const linkInfo = providerMatch?.linkInfo || null;
    
    const items = [];
    
    items.push({
        type: 'header',
        label: CoreAPI.truncate(CoreAPI.getCharacterName(char) || 'Character', 25)
    });
    
    items.push({
        icon: 'fa-solid fa-expand',
        label: 'Open Character',
        action: () => CoreAPI.openCharacterModal(char)
    });
    
    items.push({
        icon: isFavorite ? 'fa-solid fa-star' : 'fa-regular fa-star',
        label: isFavorite ? 'Remove from Favorites' : 'Add to Favorites',
        action: () => toggleFavorite(char)
    });
    
    items.push({ type: 'separator' });
    
    // Selection toggle (always show, enables quick selection)
    items.push({
        icon: isSelected ? 'fa-solid fa-square-minus' : 'fa-solid fa-square-check',
        label: isSelected ? 'Deselect' : 'Select for Batch',
        action: () => {
            if (!multiSelectEnabled) {
                CoreAPI.enableMultiSelect();
            }
            CoreAPI.toggleCharacterSelection(char);
        }
    });
    
    if (provider && linkInfo) {
        items.push({
            icon: 'fa-solid fa-link',
            label: `${provider.name} Info`,
            action: () => provider.openLinkUI(char)
        });
        
        items.push({
            icon: 'fa-solid fa-arrows-rotate',
            label: 'Check for Updates',
            action: () => {
                const cardUpdates = CoreAPI.getModule('card-updates');
                if (cardUpdates?.checkSingleCharacter) {
                    cardUpdates.checkSingleCharacter(char);
                }
            }
        });
    } else {
        // Unlinked - single entry that opens the global link modal (searches all providers)
        items.push({
            icon: 'fa-solid fa-link',
            label: 'Link to Provider',
            action: () => CoreAPI.openProviderLinkModal(char)
        });
    }
    
    // Version history (available for ALL characters - local snapshots + remote if provider-linked)
    items.push({
        icon: 'fa-solid fa-clock-rotate-left',
        label: 'Version History',
        action: () => {
            const charVersions = CoreAPI.getModule('character-versions');
            if (charVersions?.openVersionHistory) {
                charVersions.openVersionHistory(char);
            }
        }
    });
    
    items.push({
        icon: 'fa-solid fa-images',
        label: 'View Gallery',
        action: () => {
            const galleryViewer = CoreAPI.getModule('gallery-viewer');
            if (galleryViewer?.openViewer) {
                galleryViewer.openViewer(char);
            }
        }
    });

    items.push({
        icon: 'fa-solid fa-cloud-arrow-down',
        label: 'Download Media',
        action: () => CoreAPI.downloadMediaForCharacter(char),
    });
    
    items.push({ type: 'separator' });
    
    items.push({
        icon: 'fa-solid fa-list-ul',
        label: 'Add to Playlist',
        action: () => CoreAPI.openPlaylistPicker([char.id])
    });

    items.push({
        icon: 'fa-solid fa-download',
        label: 'Export Character',
        action: () => exportCharacter(char)
    });

    // extension verbs for one character, behind a separator of their own; the phone's
    // sheet clones this rendered menu, so they reach it with everything else
    const extActs = extActionsFor('character', { character: char });
    if (extActs.length) {
        items.push({ type: 'separator' });
        for (const a of extActs) items.push({ icon: `fa-solid ${a.icon}`, label: a.label, action: () => extRunAction(a.key, { character: char }) });
    }
    
    items.push({ type: 'separator' });
    
    items.push({
        icon: 'fa-solid fa-trash',
        label: 'Delete Character',
        className: 'danger',
        action: () => confirmDelete(char)
    });
    
    return items;
}

function renderMenu(items) {
    menuElement.innerHTML = items.map(item => {
        if (item.type === 'separator') {
            return '<div class="cl-context-menu-separator" role="separator"></div>';
        }

        if (item.type === 'header') {
            return `<div class="cl-context-menu-header" role="presentation">${CoreAPI.escapeHtml(item.label)}</div>`;
        }
        
        const className = `cl-context-menu-item ${item.className || ''} ${item.disabled ? 'disabled' : ''}`;
        // a picture's fallback rides an inline handler, so the phone sheet's cloned row keeps it
        const fallback = item.imgFallback ? ` onerror="this.onerror=null;this.src='${CoreAPI.escapeHtml(item.imgFallback)}'"` : '';
        const lead = item.img ? `<img class="cl-context-menu-img" src="${CoreAPI.escapeHtml(item.img)}" alt="" loading="lazy"${fallback}>` : `<i class="${item.icon}"></i>`;
        const text = item.hint
            ? `<span class="cl-context-menu-text"><span>${CoreAPI.escapeHtml(item.label)}</span><span class="cl-context-menu-hint">${CoreAPI.escapeHtml(item.hint)}</span></span>`
            : `<span>${CoreAPI.escapeHtml(item.label)}</span>`;
        return `
            <div class="${className}" role="menuitem" tabindex="-1"${item.disabled ? ' aria-disabled="true"' : ''} data-action="${CoreAPI.escapeHtml(item.label)}">
                ${lead}
                ${text}
            </div>
        `;
    }).join('');
    
    // the rows a press can reach, in the order they were drawn
    const live = items.filter(i => i.type !== 'separator' && i.type !== 'header' && !i.disabled);
    menuElement.querySelectorAll('.cl-context-menu-item:not(.disabled)').forEach((el, index) => {
        const item = live[index];
        if (item?.action) {
            el.addEventListener('click', () => {
                hide();
                item.action();
            });
        }
        // a row's own right-click (a collapsed opener behind a bar's More answers with the opener's menu)
        if (typeof item?.onContext === 'function') {
            el.addEventListener('contextmenu', (e) => {
                e.preventDefault();
                e.stopPropagation();
                item.onContext(e);
            });
        }
    });
}

/** Place a popover at a viewport point, kept on screen, upward when above has more room; above: where an upward one ends (an anchor's top). */
export function placeMenu(el, x, y, above = y) {
    const zoom = CoreAPI.uiZoom();
    x /= zoom;
    y /= zoom;
    above /= zoom;

    el.style.left = '0';
    el.style.top = '0';

    // layout size, not the painted box: the open animation starts scaled down, so a mid-scale box is short
    const menuWidth = el.offsetWidth;
    const menuHeight = el.offsetHeight;
    const vw = window.innerWidth / zoom;
    const vh = window.innerHeight / zoom;
    const pad = 10;
    
    let finalX = x;
    if (x + menuWidth + pad > vw) finalX = x - menuWidth;
    if (finalX < pad) finalX = pad;
    
    const spaceBelow = vh - y;
    const spaceAbove = y;
    const openUpward = menuHeight + pad > spaceBelow && spaceAbove > spaceBelow;
    
    let finalY;
    if (openUpward) {
        finalY = Math.max(pad, above - menuHeight);
        el.style.transformOrigin = 'bottom left';
    } else {
        finalY = y;
        if (finalY + menuHeight + pad > vh) finalY = vh - menuHeight - pad;
        if (finalY < pad) finalY = pad;
        el.style.transformOrigin = 'top left';
    }

    el.style.left = `${finalX}px`;
    el.style.top = `${finalY}px`;
}

// ========================================
// THE ICON PICKER
// ========================================
// one picker wherever a reader chooses an icon: a grid in the menu's look, a search over it when asked, a colour row when given

// the colours a picker offers beside its icons; '' is no colour
export const ICON_COLORS = Object.freeze(['', '#ef4444', '#f97316', '#eab308', '#22c55e', '#06b6d4', '#3b82f6', '#8b5cf6', '#ec4899']);
const ICON_NAME_RE = /^fa-[a-z0-9-]+$/;
const ICON_COLOR_RE = /^#[0-9a-f]{3,8}$/i;
let _iconPick = null;    // the open picker: { el, anchor, onClose, toggle, place, watch }
let _sheetIcons = null;  // every icon of the bundled sheet, read once
const _iconAlso = new Map(); // an icon's every name on the sheet, where it has more than one: the search reads them

/** An icon's bare name as the picker stores it ("fa-book"), or '' when the value is no icon name. */
export function iconName(value) {
    const name = String(value || '').split(/\s+/).filter(c => c && !/^fa-(solid|regular|brands)$|^fa[srb]?$/.test(c)).pop() || '';
    return ICON_NAME_RE.test(name) ? name : '';
}

/** A colour as the picker stores it (a hex), or '' when the value is none. */
export function iconColor(value) {
    return ICON_COLOR_RE.test(String(value || '')) ? String(value) : '';
}

/** Every icon the bundled icon sheet draws, one bare name per glyph, in name order. */
function sheetIcons() {
    if (_sheetIcons) return _sheetIcons;
    const names = new Set();
    for (const sheet of document.styleSheets) {
        if (!/fontawesome(\.min)?\.css/i.test(sheet.href || '')) continue;
        let rules = [];
        try { rules = sheet.cssRules; } catch { /* a sheet the page may not read */ }
        for (const rule of rules) {
            // a glyph's rule lists its aliases after its own name
            const own = /^\.(fa-[a-z0-9-]+)::?before/.exec(rule.selectorText || '');
            if (!own || !rule.style?.content) continue;
            names.add(own[1]);
            const all = rule.selectorText.match(/fa-[a-z0-9-]+(?=::?before)/g);
            if (all.length > 1) _iconAlso.set(own[1], all.join(' '));
        }
    }
    const list = [...names].sort();
    // an unread sheet is not remembered: the next open reads again
    if (list.length) _sheetIcons = list;
    return list;
}

const iconWords = (name) => name.slice(3).replace(/-/g, ' ');

/**
 * Open the icon picker under an anchor; a pick of an icon closes it, a pick of a colour leaves it open.
 * @param {{ anchor: HTMLElement, icons?: string[]|null, icon?: string, none?: string, colors?: string[]|null, color?: string, search?: boolean, label?: string, onIcon?: (name: string) => void, onColor?: (hex: string) => void, onClose?: () => void, toggle?: boolean }} opts icons: bare names, or none given for every icon of the sheet; none: the label of a "no icon" cell; colors: hexes, '' among them for no colour; toggle: false when the anchor is not the control that opens it
 * @returns {HTMLElement|null} the picker, or null when there is nothing to pick from
 */
export function pickIcon({ anchor, icons = null, icon = '', none = '', colors = null, color = '', search = false, label = 'Icon', onIcon = null, onColor = null, onClose = null, toggle = true }) {
    // a press on the control that opened it closes it
    if (_iconPick?.toggle && _iconPick.anchor === anchor) { closeIconPicker({ focusAnchor: true }); return null; }
    closeIconPicker();
    const names = (icons || sheetIcons()).map(iconName).filter(Boolean);
    if (!anchor || !names.length) return null;
    const esc = CoreAPI.escapeHtml;
    const current = iconName(icon);
    let tint = iconColor(color);
    const el = document.createElement('div');
    el.className = 'cl-icon-picker';
    el.id = 'clIconPicker';
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-label', label);
    // what the search reads beside the name: the sheet's other names for the icon, the label of the cell for none
    const also = (name, words) => (name ? _iconAlso.get(name) : words.toLowerCase().replace(/\s+/g, '-')) || '';
    // the current icon by any name the sheet gives it: a doc from elsewhere may hold another of them
    const lit = (name) => name === current || (!!name && !!current && (_iconAlso.get(name) || '').split(' ').includes(current));
    const cell = (name, words, glyph) => `<button type="button" role="option" tabindex="-1" aria-selected="${lit(name)}" class="cl-icon-picker-cell${lit(name) ? ' is-current' : ''}" data-icon="${name}"${also(name, words) ? ` data-also="${esc(also(name, words))}"` : ''} title="${esc(words)}" aria-label="${esc(words)}">${glyph}</button>`;
    el.innerHTML = `${search ? '<input type="search" class="cl-input cl-icon-picker-search" placeholder="Search icons..." aria-label="Search icons" autocomplete="off" data-escape-own>' : ''}
        <div class="cl-icon-picker-grid" role="listbox" aria-label="${esc(label)}">${none ? cell('', none, '<i class="fa-solid fa-xmark u-dim-30"></i>') : ''}${names.map(n => cell(n, iconWords(n), `<i class="fa-solid ${n}"></i>`)).join('')}</div>
        <div class="cl-icon-picker-empty" hidden>No icon by that name</div>
        ${colors ? `<div class="cl-icon-picker-colors" role="listbox" aria-label="Colour">${colors.map(c => { const hex = iconColor(c); const words = hex || 'No colour'; return `<button type="button" role="option" tabindex="-1" aria-selected="${hex === tint}" class="cl-icon-picker-swatch${hex ? '' : ' is-none'}${hex === tint ? ' is-current' : ''}" data-color="${hex}" title="${words}" aria-label="${words}"${hex ? ` style="--swatch: ${hex}"` : ''}></button>`; }).join('')}</div>` : ''}`;
    document.body.appendChild(el);
    const grid = el.querySelector('.cl-icon-picker-grid');
    const hues = el.querySelector('.cl-icon-picker-colors');
    const field = el.querySelector('.cl-icon-picker-search');
    const paint = () => { if (tint) grid.style.setProperty('color', tint); else grid.style.removeProperty('color'); };
    paint();
    // one Tab stop a part (the search, the icons, the colours): the arrows walk inside a part and cross between them
    const stops = new Map();
    const stopAt = (cell) => {
        if (!cell) return null;
        const was = stops.get(cell.parentElement);
        if (was && was !== cell) was.tabIndex = -1;
        cell.tabIndex = 0;
        stops.set(cell.parentElement, cell);
        return cell;
    };
    const firstShown = (list) => [...list.children].find(c => !c.hidden) || null;
    const stopOf = (list) => (stops.get(list) && !stops.get(list).hidden ? stops.get(list) : stopAt(firstShown(list)));
    stopAt(grid.querySelector('.is-current') || grid.children[0]);
    if (hues) stopAt(hues.querySelector('.is-current') || hues.children[0]);
    // under its anchor or, with no room there, above it, never over it; placed again when the window changes size
    const place = () => { const r = anchor.getBoundingClientRect(); placeMenu(el, r.left, r.bottom + 2, r.top - 2); };
    // it lives while its anchor has a box: one folded away or drawn again leaves nothing to hang from
    const watch = new ResizeObserver(() => { if (!anchor.getClientRects().length) closeIconPicker(); });
    watch.observe(anchor);
    _iconPick = { el, anchor, onClose, toggle, place, watch };
    place();
    window.addEventListener('resize', place);

    el.addEventListener('click', (e) => {
        const picked = e.target.closest('[data-icon]');
        if (picked) {
            closeIconPicker({ focusAnchor: true });
            onIcon?.(picked.dataset.icon);
            return;
        }
        const swatch = e.target.closest('[data-color]');
        if (!swatch) return;
        tint = swatch.dataset.color;
        stopAt(swatch);
        for (const s of el.querySelectorAll('[data-color]')) {
            s.classList.toggle('is-current', s === swatch);
            s.setAttribute('aria-selected', String(s === swatch));
        }
        paint();
        onColor?.(tint);
    });
    field?.addEventListener('input', (e) => {
        const q = e.target.value.trim().toLowerCase().replace(/\s+/g, '-');
        let shown = 0;
        for (const c of grid.children) {
            c.hidden = !!q && !(c.dataset.also || c.dataset.icon).includes(q);
            if (!c.hidden) shown++;
        }
        el.querySelector('.cl-icon-picker-empty').hidden = shown > 0;
        // the grid's Tab stop is a cell the search still shows, and the current icon again once the search is cleared
        if (q) stopOf(grid); else stopAt(grid.querySelector('.is-current') || grid.children[0]);
    });
    el.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeIconPicker({ focusAnchor: true }); return; }
        const list = e.target.closest('[role="listbox"]');
        // an arrow the picker takes is its own: the page under it walks lists on the same keys
        const own = () => { e.preventDefault(); e.stopPropagation(); };
        // the search's Down steps into the grid
        if (!list) { if (e.key === 'ArrowDown') { own(); stopOf(grid)?.focus(); } return; }
        // a page key scrolls the picker's own list, not the page under it
        if (e.key === 'PageUp' || e.key === 'PageDown') { e.stopPropagation(); return; }
        const cells = [...list.children].filter(c => !c.hidden);
        const at = cells.indexOf(document.activeElement);
        if (at < 0) return;
        const go = (cell) => { own(); stopAt(cell)?.focus(); };
        if (e.key === 'Home') return go(cells[0]);
        if (e.key === 'End') return go(cells[cells.length - 1]);
        // a row is the cells that share the first one's top
        const perRow = Math.max(1, cells.filter(c => c.offsetTop === cells[0].offsetTop).length);
        const step = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: perRow, ArrowUp: -perRow }[e.key];
        if (!step) return;
        // up from the first row and down from the last leave for the part above or below; with none there, the focus stays
        const above = list === hues ? (stopOf(grid) || field) : field;
        const below = list === grid && hues ? stopOf(hues) : null;
        if (e.key === 'ArrowUp' && at + step < 0) { own(); above?.focus(); return; }
        if (e.key === 'ArrowDown' && cells[at].offsetTop === cells[cells.length - 1].offsetTop) { own(); below?.focus(); return; }
        go(cells[Math.min(cells.length - 1, Math.max(0, at + step))]);
    });
    document.addEventListener('pointerdown', onOutsideIconPicker, true);
    // a phone opens on the grid: a focused field would raise the keyboard over the icons
    ((CoreAPI.isMobileMode() ? null : field) || stops.get(grid))?.focus({ preventScroll: true });
    grid.querySelector('.is-current')?.scrollIntoView({ block: 'nearest' });
    return el;
}

/** Close the icon picker if one is open; focusAnchor gives the focus back to what opened it. */
export function closeIconPicker({ focusAnchor = false } = {}) {
    if (!_iconPick) return;
    const { el, anchor, onClose, place, watch } = _iconPick;
    _iconPick = null;
    document.removeEventListener('pointerdown', onOutsideIconPicker, true);
    window.removeEventListener('resize', place);
    watch.disconnect();
    el.remove();
    // a control drawn again since is off the page, and focusing it is nothing
    if (focusAnchor) anchor.focus({ preventScroll: true });
    onClose?.();
}

function onOutsideIconPicker(e) {
    if (!_iconPick || _iconPick.el.contains(e.target)) return;
    // a press on the control that opens it is that control's own toggle
    if (_iconPick.toggle && _iconPick.anchor.contains(e.target)) return;
    closeIconPicker();
}

async function toggleFavorite(char) {
    await CoreAPI.toggleCharacterFavorite(char);
}

// a selection as a command's args: the ids picked by hand, or a Select All's filter
const selectionArgs = (selection) => (selection.filter !== undefined ? { filter: selection.filter } : { ids: selection.ids });
const charactersOf = (n) => `${n.toLocaleString()} character${n === 1 ? '' : 's'}`;

// the selection's favorite through the one favorite path; the server writes only the characters that move
async function bulkToggleFavorites(setFavorite) {
    const selection = CoreAPI.getSelection();
    if (!selection.count) return;

    let result = null;
    try {
        result = await runCommand('character.favorite', { ...selectionArgs(selection), value: setFavorite });
    } catch (err) {
        CoreAPI.showToast(`Not saved: ${err.message}`, 'error', 8000);
        return;
    }
    if (!result) {
        CoreAPI.showToast('Bulk favorite update failed', 'error');
        return;
    }

    const byFilter = selection.filter !== undefined;
    const moved = byFilter ? (result.changed || 0) : (result.affected || []).length;
    const failCount = byFilter ? 0 : (result.skipped || []).length;
    const already = Math.max(0, selection.count - moved - failCount);
    const said = setFavorite ? `Added ${charactersOf(moved)} to favorites` : `Removed ${charactersOf(moved)} from favorites`;
    const rest = already ? (setFavorite ? `; ${already.toLocaleString()} already were` : `; ${already.toLocaleString()} were not favorites`) : '';
    if (byFilter && result.stopped) CoreAPI.showToast(`Stopped: ${said}`, 'warning');
    else if (failCount) CoreAPI.showToast(`Updated ${charactersOf(moved)}${rest}, ${failCount} not found`, 'warning');
    else CoreAPI.showToast(`${said}${rest}`, 'success');
}

// Fetch a character's card file (png or charx) and save it via the shared anchor-download; throws on a failed fetch.
async function downloadCharacterFile(char, format = 'png') {
    // server rebuilds the file with the CURRENT card + portable cl.uid embedded
    const response = await CoreAPI.apiRequest(`/characters/${encodeURIComponent(char.id)}/export${format === 'charx' ? '?format=charx' : ''}`);
    if (!response.ok) throw new Error('Failed to fetch character file');
    // download name only; a uuid filename would tell the user nothing
    CoreAPI.downloadBlobAsFile(await response.blob(), `${char.name || 'character'}.${format}`);
}

// the card file Export Character downloads, as the setting picks it
const cardFileFormat = () => (CoreAPI.getSetting('exportFormat') === 'charx' ? 'charx' : 'png');

// The provider page a linked character exports as, or null
function providerLinkUrl(char) {
    const match = CoreAPI.getCharacterProvider(char);
    return (match && match.provider.getCharacterUrl?.(match.linkInfo)) || null;
}

// a pause between files, or the browser drops some of a burst of downloads
const PNG_EXPORT_GAP_MS = 200;
const exportCancelled = () => new DOMException('Export cancelled', 'AbortError');

/** character.export: card files (png or charx), the linked ones' provider links, or one bundle; by ids answers per id, by filter answers counts. */
async function exportCharactersFrom({ ids, filter, format = 'png', worlds = true, signal, onProgress } = {}) {
    if (filter !== undefined) return exportFilterFrom({ ids, filter, format, worlds, signal, onProgress });
    const list = Array.isArray(ids) ? [...new Set(ids.map(id => (id == null ? '' : String(id))).filter(Boolean))] : [];
    if (!list.length) throw new Error('character.export: ids required');
    if (format === 'bundle') {
        const out = await CoreAPI.getModule('batch-transfer')?.exportBundleNow?.({ ids: list }, { worlds: worlds !== false, signal });
        if (!out) throw new Error('character.export: bundle export unavailable');
        return out;
    }
    if (format !== 'png' && format !== 'charx' && format !== 'links') throw new Error(`character.export: unknown format ${format}`);
    // the ids the page has not loaded, read in one request per hundred rather than one each
    const unheld = list.filter(id => !CoreAPI.getCharacterById(id));
    if (unheld.length) await CoreAPI.fetchCharactersByIds(unheld);
    const chars = list.map(id => CoreAPI.getCharacterById(id)).filter(Boolean);
    const exported = format === 'links' ? await exportLinksNow(chars) : await exportFilesNow(chars, format, { signal, onProgress });
    const done = new Set(exported);
    return { exported, skipped: list.filter(id => !done.has(id)) };
}

// character.export over a filter: the server walks the bundle, cards and links go a set page at a time, never held
async function exportFilterFrom({ ids, filter, format, worlds, signal, onProgress }) {
    if (ids !== undefined) throw new Error('character.export: ids or a filter, not both');
    if (typeof filter !== 'string') throw new Error('character.export: a filter is a GET /characters query string');
    if (format === 'bundle') {
        const out = await CoreAPI.getModule('batch-transfer')?.exportBundleNow?.({ filter }, { worlds: worlds !== false, signal });
        if (!out) throw new Error('character.export: bundle export unavailable');
        return out;
    }
    if (format !== 'png' && format !== 'charx' && format !== 'links') throw new Error(`character.export: unknown format ${format}`);
    let count = 0, skippedCount = 0, done = 0;
    const links = [];
    for await (const page of CoreAPI.walkCharacterSetWhere(filter, { fields: format === 'links' ? ['name', 'links'] : ['name'], signal })) {
        for (const char of page) {
            if (format === 'links') {
                const url = providerLinkUrl(char);
                if (url) { links.push(url); count++; } else skippedCount++;
            } else {
                if (done) await new Promise(r => setTimeout(r, PNG_EXPORT_GAP_MS));
                if (signal?.aborted) throw exportCancelled();
                try {
                    await downloadCharacterFile(char, format);
                    count++;
                } catch (err) {
                    console.error('[ContextMenu] Export failed for:', char.name, err);
                    skippedCount++;
                }
            }
            onProgress?.(++done);
        }
    }
    // the unlinked are skipped; with none linked the clipboard is left alone
    if (links.length) await copyLinks(links);
    return { count, skippedCount };
}

async function exportFilesNow(chars, format, { signal, onProgress } = {}) {
    const exported = [];
    for (const [i, char] of chars.entries()) {
        if (i) await new Promise(r => setTimeout(r, PNG_EXPORT_GAP_MS));
        if (signal?.aborted) throw exportCancelled();
        try {
            await downloadCharacterFile(char, format);
            exported.push(char.id);
        } catch (err) {
            console.error('[ContextMenu] Export failed for:', char.name, err);
        }
        onProgress?.(i + 1);
    }
    return exported;
}

// the unlinked are skipped; with none linked the clipboard is left alone
async function exportLinksNow(chars) {
    const linked = chars.map(char => [char.id, providerLinkUrl(char)]).filter(([, url]) => url);
    if (linked.length) await copyLinks(linked.map(([, url]) => url));
    return linked.map(([id]) => id);
}

async function bulkExport() {
    const selection = CoreAPI.getSelection();
    if (!selection.count) return;
    return CoreAPI.getSetting('exportAsLinks') ? bulkExportLinks(selection) : bulkExportFiles(selection);
}

// the selection's card files (or provider links) in the export window, with progress and a Cancel between files
async function bulkExportFiles(selection = CoreAPI.getSelection()) {
    if (!selection.count) return;
    await CoreAPI.getModule('batch-transfer')?.runCardsExport?.(selection, cardFileFormat());
}

async function bulkExportLinks(selection = CoreAPI.getSelection()) {
    if (!selection.count) return;
    await CoreAPI.getModule('batch-transfer')?.runCardsExport?.(selection, 'links');
}

// A Select All's count read fresh from the server, and the names of its first five in the view's order
async function filterSetPreview(filter) {
    const first = new URLSearchParams(filter);
    for (const [k, v] of [['idsOnly', 'true'], ['fields', 'name'], ['limit', '5'], ['count', 'false']]) first.set(k, v);
    const [tally, page] = await Promise.all([
        CoreAPI.apiRequest('/characters/tally', 'POST', { filter }).then(CoreAPI.readAnswer),
        CoreAPI.readListPage('/characters', first),
    ]);
    return { count: tally.total, names: page.items.map(item => item.name) };
}

async function bulkDelete() {
    const selection = CoreAPI.getSelection();
    if (!selection.count) return;

    // a Select All is counted again (the delete holds the server to the confirmed count); five names in one request
    let count = selection.count, names;
    if (selection.filter !== undefined) {
        try {
            ({ count, names } = await filterSetPreview(selection.filter));
        } catch (err) {
            CoreAPI.showToast(`Could not read the selection: ${err.message}`, 'error');
            return;
        }
        if (!count) {
            CoreAPI.showToast('The selection holds no character now', 'info');
            return;
        }
    } else {
        const held = selection.ids.slice(0, 5).map(id => CoreAPI.getCharacterById(id));
        const named = held.every(c => c?.data) ? held : await CoreAPI.fetchCharactersByIds(selection.ids.slice(0, 5));
        names = named.map(c => CoreAPI.getCharacterName(c));
    }
    const whole = selection.filter !== undefined && CoreAPI.filterNamesNothing(selection.filter);

    const ok = await CoreAPI.confirmSetDelete({
        title: `Delete ${charactersOf(count)}?`,
        everything: whole ? 'No search or filter is active: this is every character in your library.' : '',
        names,
        count,
        consequence: 'Each character is removed together with its chats, gallery files, snapshots, and provider links.',
    });
    if (!ok) return;
    await bulkDeleteCharacters(selection.filter !== undefined ? { filter: selection.filter, count } : selection);
}

/**
 * The selection's delete through the one delete path; a Select All whose set moved since the confirm is asked again.
 * @param {{ids?: string[], filter?: string, count?: number}} target
 * @returns the command's answer, or null when the write did not land
 */
async function bulkDeleteCharacters(target) {
    const byFilter = target.filter !== undefined;
    let result = null;
    try {
        result = await runCommand('character.delete', byFilter ? { filter: target.filter, expect: target.count } : { ids: target.ids });
    } catch (err) {
        if (byFilter && err.status === 409) {
            CoreAPI.showToast(`The selection changed since it was counted: it holds ${charactersOf(err.total ?? 0)} now`, 'warning', 6000);
            void bulkDelete();
            return null;
        }
        // a refusal stops the run at its chunk: the guard's words, and how many went before it, reach the reader
        CoreAPI.showToast(`Not deleted: ${err.message}`, 'error', 8000);
        return null;
    }
    if (!result) {
        CoreAPI.showToast('Bulk delete failed', 'error');
        return null;
    }

    CoreAPI.clearSelection();

    const deletedCount = byFilter ? (result.changed || 0) : (result.deleted || []).length;
    const failCount = byFilter ? (result.missing || 0) : (result.missing || []).length;
    let message = `${result.stopped ? 'Stopped: deleted' : 'Deleted'} ${deletedCount.toLocaleString()} character${deletedCount !== 1 ? 's' : ''}`;
    if (failCount > 0) {
        message += `, ${failCount.toLocaleString()} not found`;
        CoreAPI.showToast(message, 'warning');
    } else {
        CoreAPI.showToast(message, result.stopped ? 'warning' : 'success');
    }

    await CoreAPI.refreshCharacters(true);
    return result;
}

async function exportCharacter(char) {
    let format = cardFileFormat();
    if (CoreAPI.getSetting('exportAsLinks')) {
        if (providerLinkUrl(char)) format = 'links';
        else CoreAPI.showToast(`Character has no provider link - exporting ${format === 'charx' ? 'CHARX' : 'PNG'}`, 'info');
    }

    let result = null;
    try {
        result = await runCommand('character.export', { ids: [char.id], format });
    } catch (err) {
        console.error('[ContextMenu] Export failed:', err);
    }
    const done = !!result?.exported?.includes(char.id);
    if (format === 'links') CoreAPI.showToast(done ? 'Link copied to clipboard' : 'Failed to copy to clipboard', done ? 'success' : 'error');
    else CoreAPI.showToast(done ? 'Character exported' : 'Failed to export character', done ? 'success' : 'error');
}

// Delegate to the shared single-delete dialog (takes the char directly; no detail-modal detour).
function confirmDelete(char) {
    CoreAPI.showDeleteConfirmation(char);
}

export default {
    init,
    show,
    showItems,
    showAgain,
    menuAnchor,
    hide,
    placeMenu,
    menuKeys,
    pickIcon,
    closeIconPicker,
    iconName,
    iconColor,
    ICON_COLORS,
    // Bulk actions - exposed for multi-select toolbar + batch-transfer chooser
    bulkToggleFavorites,
    bulkExport,
    bulkExportFiles,
    bulkExportLinks,
    bulkDelete
};
