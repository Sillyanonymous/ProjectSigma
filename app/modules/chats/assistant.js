// The assistant: an out-of-character writing partner beside the conversation; the server assembles, parses, judges and applies.

import CoreAPI from '../core-api.js';
import { effortFieldHtml, EFFORT_HINT_TAIL } from '../connection-editor.js';
import { CHAT_PURIFY_CONFIG } from '../providers/provider-utils.js';
import { mountChatWindow, syncRangeFill, syncFieldAvailability, openChatWindow, closeChatWindow, registerChatWindow, STORED_TEXT } from './window.js';
import { registerFeedPatcher } from '../feed.js';
import { propKey, stripBlocks, createPromptStore, promptChipsHtml, promptsEditorHtml, settingSelectHtml, personalityFieldHtml, paintPersonality, personalityContextHtml, choosePersonality, paintPanelStatus, LIVE_FORMATTING_FIELD, paintPanelReply, closePanelStream, carryPanelReply, scrollPin, redrawTranscript, markKnownEmpty, createReviewState, createPressGuard, fieldProposalCardHtml, fieldEditKey, fieldCardLabel, canRetry, retryAskText, retryChoice, reviewActsHtml, reviewEditBoxHtml, reviewCardHtml, reviewEditedFlagHtml, reviewApproximateFlagHtml, reviewFailedHtml, reviewNudgeHtml, reviewBlockHtml, syncReviewChrome, repaintReviewCard, placeProposals, createLivePainter, createPictureTray, picturesHtml, openPictures, connectionSight, paintAttach, SIGHT_HINT, wirePanelComposer, composePanelText, attachToChat, followPictureRemovals, followConnectionWrites, drawExtBlocks, followBlocks } from '../ai-panel.js';

const esc = (s) => CoreAPI.escapeHtml(s);

// one ceiling for the turn count, shared by the context slider and the settings field (they drifted once)
const TURNS_MAX = 200;

let injected = false;
let open = false;

let _chatId = null;
let _char = null;
// the chat's resolved persona name for {{user}} in a saved prompt; null leaves the macro literal
let _personaName = null;
// and its forms for the five pronoun macros: null (not read) leaves them literal, no persona answers the they/them words
let _personaPronouns = null;
let _sessionId = null;
let _sessions = [];
let _messages = [];
let _profiles = [];
let _profileId = null;      // which connection answers; the settings view is its one control
let _sees = null;           // its sight: only true offers attaching
// pictures for the next ask, uploaded to the chat's gallery or the character's portrait by reference
const _tray = createPictureTray({ strip: () => document.getElementById('casPics'), removeTitle: 'Not with this message', onChange: () => syncPickMarks() });
let _profilesNote = '';     // why the list is empty, when it is
let _busy = false;
let _openStream = null;     // the reply whose stream is still open: { painting }, decided when it was sent
let _posting = false;       // the reader's turn on its way to the session its reply will be asked in
let _abort = null;
let _livePainter = null;    // the running reply's painter: back in sight, it lands what streamed meanwhile
// every gate a running reply holds, a turn on its way holds too
const busy = () => _busy || _posting;
// The settings live IN the panel rather than in a second window.
let _view = 'chat';
let _defaultPrompt = '';
// what the assistant can see, as the server computes it; null until read, rendered as reading, never as nothing
let _context = null;
let _contextAsk = 0;
// per-card state is keyed by seq + id (an id is unique only within its message); the two below are this panel's own
const review = createReviewState();
const { openDiffs: _openDiffs, rejected: _rejected, openEdits: _openEdits, edits: _edits } = review;
const _redirects = new Map();   // propKey -> destination book for a create, sent as an apply override
const _namedBooks = new Set();  // books the reviewer named via "New book"; offered in every create's select
let _editing = null;     // transcript seq being edited in place
// per reply seq: the proposals and the server's last verdict on them
let _proposals = new Map();

const STATUS_TEXT = {
    ready: 'Ready to apply',
    applied: 'Applied',
    superseded: 'Already handled by an applied change',
    blind: 'The assistant never read this in full',
    off: 'Edits of this kind were off',
    gone: 'The target no longer exists',
    ambiguous: 'Cannot be placed as written',
    invalid: 'Malformed proposal',
    failed: 'The write failed',
};

const OP_LABEL = {
    create: 'New lore entry', update: 'Edit lore entry', delete: 'Delete',
    edit: 'Rewrite message', replace: 'Replace text', hide: 'Hide message',
};

// what an update's non-content field is called on the card; the wire keeps the set's names
const FIELD_LABEL = {
    comment: 'Title', keys: 'Keys', secondaryKeys: 'Secondary keys', order: 'Order',
    position: 'Position', depth: 'Depth', disable: 'Disabled', constant: 'Always on',
};
const keyPillsHtml = (list, cap = list.length) => list.slice(0, cap).map(k => `<span>${esc(k)}</span>`).join('');
function fieldValueHtml(v) {
    if (Array.isArray(v)) return v.length ? keyPillsHtml(v) : '<em>none</em>';
    if (typeof v === 'boolean') return v ? 'on' : 'off';
    if (v == null || v === '') return '<em>none</em>';
    return esc(v);
}

// ========================================
// MARKUP
// ========================================

function buildHTML() {
    return `
    <div class="cl-cwin cas-panel" id="chatAssistantPanel" aria-hidden="true">
        <div class="cl-cwin-sheet cas-sheet" role="dialog" aria-label="Assistant">
            ${CoreAPI.windowGripsHtml('the assistant')}
            <div class="cl-cwin-header">
                <div class="cl-cwin-title">
                    <i class="fa-solid fa-robot"></i>
                    <span class="cl-cwin-name">Assistant</span>
                    <span class="cl-cwin-sep">·</span>
                    <span class="cl-cwin-meta" id="casMeta"></span>
                </div>
                <button type="button" class="cl-cwin-btn" data-cas-act="settings" title="Assistant settings" aria-label="Assistant settings">
                    <i class="fa-solid fa-gear"></i>
                </button>
                <button type="button" class="cl-cwin-btn is-close" data-cas-act="close" title="Close" aria-label="Close">
                    <i class="fa-solid fa-xmark"></i>
                </button>
            </div>
            <div class="cas-toolbar cl-cwin-fieldrow" id="casTabs"></div>
            <div class="cas-body" id="casBody"></div>
            <div class="cas-composer">
                <div class="cas-status hidden" id="casStatus"></div>
                <div class="cas-qp-row hidden" id="casQpRow"></div>
                <div class="cas-pick" id="casPick" role="group" aria-label="The character's gallery" hidden></div>
                <div class="cas-pics cl-pic-tray" id="casPics" role="list" aria-label="Pictures for your next message" hidden></div>
                <div class="cl-cwin-input-row cas-input-row has-end-tool">
                    <button type="button" class="cas-qp-toggle" id="casQpToggle" data-cas-act="toggle-prompts"
                        title="Saved prompts" aria-label="Saved prompts" aria-pressed="false">
                        <i class="fa-solid fa-bookmark"></i>
                    </button>
                    <textarea id="casInput" class="cas-input" rows="1" placeholder="Ask about the story..."
                        autocomplete="off" autocorrect="off" spellcheck="true"></textarea>
                    <button type="button" class="cas-attach cl-cwin-tool-end" id="casAttach" data-cas-act="attach"
                        title="Show the assistant pictures (or paste or drop them here)" aria-label="Attach pictures" aria-haspopup="menu">
                        <i class="fa-solid fa-paperclip"></i>
                    </button>
                    <input type="file" id="casAttachInput" multiple accept="image/*" hidden>
                    <button type="button" class="cl-cwin-send cas-send" id="casSend" data-cas-act="send" title="Send" aria-label="Send">
                        <i class="fa-solid fa-arrow-up"></i>
                    </button>
                    <button type="button" class="cl-cwin-send cas-send is-stop hidden" id="casStop" data-cas-act="stop" title="Stop" aria-label="Stop">
                        <i class="fa-solid fa-stop"></i>
                    </button>
                </div>
            </div>
        </div>
    </div>`;
}

// ========================================
// SESSION TABS
// ========================================

/**
 * One toolbar row: a session selector (custom-select, so mobile gets the canonical sheet for
 * free), the session verbs as slim buttons, and the context-view toggle.
 */
function toolbarHtml() {
    if (!_chatId) return '';
    return `
        <select id="casSessionSel" class="cl-select-fluid" aria-label="Session" title="Session">
            ${_sessions.map(s => `<option value="${esc(s.id)}"${s.id === _sessionId ? ' selected' : ''}>${esc(s.name)}${s.messageCount ? ` (${s.messageCount})` : ''}</option>`).join('')}
        </select>
        <button type="button" class="cas-tab-add" data-cas-act="new-session" title="New session" aria-label="New session">
            <i class="fa-solid fa-plus"></i>
        </button>
        <button type="button" class="cas-tab-add" data-cas-act="rename-session" title="Rename this session" aria-label="Rename this session">
            <i class="fa-solid fa-i-cursor"></i>
        </button>
        <button type="button" class="cas-tab-add is-danger" data-cas-act="delete-session" title="Delete this session" aria-label="Delete this session">
            <i class="fa-solid fa-trash"></i>
        </button>
        <button type="button" class="cas-tab-menu${_view === 'context' ? ' is-on' : ''}" data-cas-act="context-view"
            title="What it can see: the card, sources, story range, lorebooks, edit engines" aria-label="Context">
            <i class="fa-solid fa-layer-group"></i>
        </button>`;
}

// ========================================
// CONTEXT STRIP
// ========================================

const nf = (n) => Number(n || 0).toLocaleString();

// each edit engine's switch, and the block a nudge asks for when it is on
const ENGINES = [
    { engine: 'lore', key: 'assistantLoreEdits', block: 'the lorebook block' },
    { engine: 'chat', key: 'assistantChatEdits', block: 'the chat-edits block' },
    { engine: 'card', key: 'assistantCardEdits', block: 'the card block' },
    { engine: 'notes', key: 'assistantNotesEdits', block: 'the notes block' },
    { engine: 'persona', key: 'assistantPersonaEdits', block: 'the persona block' },
];
const ENGINE_SETTINGS = ENGINES.map(e => e.key);
/** Is any edit engine live? Read from the setting, which is what the request will use. */
const enginesOn = () => ENGINE_SETTINGS.some(k => CoreAPI.getSetting(k) === true);
/** Is this engine live: the model is taught its block only then, so a Try again needs it. */
const engineOn = (engine) => CoreAPI.getSetting(ENGINES.find(e => e.engine === engine)?.key) === true;
// the engines that write a field (card, notes, persona) draw the shared field card
const FIELD_ENGINES = new Set(['card', 'notes', 'persona']);
// the key a touch-up overrides: a field change's own, else the content
const editKeyOf = (p) => (p && FIELD_ENGINES.has(p.engine) ? fieldEditKey(p) : 'content');

// a field engine reads what a source shared: switched off, the engine has nothing it may change
const ENGINE_NEEDS = {
    assistantNotesEdits: { source: 'authorsNote', why: "Author's Note is off in Sources (the context view), so its note can't be changed; this chat's own texts still can." },
    assistantPersonaEdits: { source: 'persona', why: 'Persona is off in Sources (the context view), so there is no persona to change.', empty: 'This chat has no persona, so there is none to change.' },
};
const engineNeedHtml = (key) => {
    const need = ENGINE_NEEDS[key];
    const row = need && Array.isArray(_context?.sources) ? _context.sources.find(r => r.id === need.source) : null;
    if (!row || CoreAPI.getSetting(key) !== true) return '';
    if (!row.on) return `<p class="cl-cwin-hint cas-over">${esc(need.why)}</p>`;
    return row.empty && need.empty ? `<p class="cl-cwin-hint cas-over">${esc(need.empty)}</p>` : '';
};

// what each built-in source is, said under its switch; an extension's says whose it is
const SOURCE_HINT = {
    persona: 'Who you play here: the persona\'s name, pronouns and description, so the assistant knows which character is yours.',
    authorsNote: 'The note this chat sends with the story, with where it is placed and how often.',
    chatFacts: 'This chat\'s name, how many messages it holds, and which chat it branches from.',
    preset: 'The text blocks your preset sends the story\'s model, as written. A long preset makes every question cost more.',
};
// where to fill a source that is on but has nothing to share
const SOURCE_FIX = {
    persona: 'Pick one in the Personas window.',
    authorsNote: 'Write one in This chat\'s card, under Author\'s Note.',
};

/** One source's row: its switch, what it carried, and a hint for its state; the state is the server's, never recomputed. */
function sourceRowHtml(row) {
    const ext = !!row.owner;
    const readout = !row.on ? '' : row.failed ? 'failed' : row.empty ? 'none'
        : row.id === 'persona' && !row.chars ? 'name only' : Number.isFinite(row.chars) ? nf(row.chars) : '';
    const owner = row.ownerName || row.owner;
    let hint = ext ? `Shared by the extension ${owner}.` : (SOURCE_HINT[row.id] || '');
    let warn = '';
    if (row.on && row.failed) warn = `The extension ${owner} could not share this just now; the assistant is asked without it.`;
    else if (row.on && row.empty) hint = `${row.empty}.${SOURCE_FIX[row.id] ? ` ${SOURCE_FIX[row.id]}` : ext ? ` Shared by the extension ${owner}.` : ''}`;
    else if (row.on && row.id === 'persona' && !row.chars) hint = `${row.detail || 'This persona'} has no description; the assistant gets only its name and any pronouns set.`;
    return `
        <div class="cl-cwin-block cas-source${row.on ? '' : ' is-quiet'}">
            <label class="cl-cwin-field cl-cwin-toggle">
                <span class="cl-cwin-field-label cas-source-label" title="${esc(row.label)}">${esc(row.label)}${row.on && row.detail && !row.empty ? `<small>${esc(row.detail)}</small>` : ''}</span>
                ${readout ? `<span class="cl-cwin-readout">${esc(readout)}</span>` : ''}
                <input type="checkbox" class="cl-switch-input" data-source="${esc(row.id)}" ${row.on ? 'checked' : ''}>
                <span class="cl-switch" aria-hidden="true"></span>
            </label>
            <p class="cl-cwin-hint">${esc(hint)}</p>
            ${warn ? `<p class="cl-cwin-hint cas-over">${esc(warn)}</p>` : ''}
        </div>`;
}

/** The Sources group; an older server that sends no list says so instead of drawing every source off. */
function sourcesGroupHtml() {
    const rows = Array.isArray(_context?.sources) ? _context.sources : null;
    const body = rows === null
        ? `<p class="cl-cwin-group-note">This server has not said which sources it sends. Reload the page;
            if it stays, the server is running an older build than this panel.</p>`
        : `<p class="cl-cwin-group-note">What else the assistant is given besides the card, the lorebooks and the recent
                messages. A source you switch off is not read at all.</p>
            <div class="cl-cwin-fields">${rows.map(sourceRowHtml).join('')}</div>`;
    return `
        <section class="cl-cwin-group">
            <h4 class="cl-cwin-group-title"><i class="fa-solid fa-sliders"></i>Sources</h4>
            ${body}
        </section>`;
}

/** The engine switches, each with what it needs said when that is off. */
const engineBlocksHtml = () => ENGINE_SETTINGS.map(k => togBlock(k, engineNeedHtml(k))).join('');
// a context re-read under the Settings view repaints these in place, so the form and its focus stay
function syncEngineNeeds(root) {
    for (const key of Object.keys(ENGINE_NEEDS)) {
        const block = root?.querySelector(`[data-set="${key}"]`)?.closest('.cl-cwin-block');
        if (!block) continue;
        block.querySelectorAll('.cas-over').forEach(n => n.remove());
        block.insertAdjacentHTML('beforeend', engineNeedHtml(key));
    }
}

/** The context view: what the assistant can see, as controls; every figure is the server's own assembly. */
function contextViewHtml() {
    if (!_context) return '<div class="cl-cwin-empty"><i class="fa-solid fa-circle-notch fa-spin"></i><p>Reading the story</p></div>';
    const turns = Number(CoreAPI.getSetting('assistantChatTurns')) || 20;
    const books = _context.books || [];
    const tok = _context.budget?.tokens;
    // three states: a list, a card with none written, and NOT KNOWN (an older server); never coerce unknown to empty
    const card = Array.isArray(_context.card) ? _context.card : null;
    const cardBody = card === null
        ? `<p class="cl-cwin-group-note">This server has not said what it sends of the card. Reload the page;
            if it stays, the server is running an older build than this panel.</p>`
        : card.length ? `
            <div class="cl-cwin-fields">
                <div class="cas-book-entries">
                    ${card.map(f => `
                        <div class="cl-cwin-row cas-entry is-open" title="Sent in full">
                            <i class="fa-solid fa-circle-dot"></i>
                            <span class="cas-entry-title">${esc(f.label)}</span>
                            <span class="cas-entry-size">${nf(f.chars)}</span>
                        </div>`).join('')}
                </div>
            </div>
            <p class="cl-cwin-hint">Every field the card fills is sent whole, the same way the roleplay itself
                gets them. A field the card leaves empty is not listed.</p>`
        : `<p class="cl-cwin-group-note">This character's card has no written fields yet.</p>`;
    // the texts this chat holds of its own, listed only where there are some
    const own = Array.isArray(_context.chatCard) ? _context.chatCard : [];
    const ownGroup = own.length ? `
        <section class="cl-cwin-group">
            <h4 class="cl-cwin-group-title"><i class="fa-solid fa-comment-dots"></i>This chat's own</h4>
            <div class="cl-cwin-fields">
                <div class="cas-book-entries">
                    ${own.map(f => `
                        <div class="cl-cwin-row cas-entry is-open" title="Sent in full, in place of the card's">
                            <i class="fa-solid fa-circle-dot"></i>
                            <span class="cas-entry-title">${esc(f.label)}</span>
                            <span class="cas-entry-size">${nf(f.chars)}</span>
                        </div>`).join('')}
                </div>
            </div>
            <p class="cl-cwin-hint">This chat's story reads these instead of the card's; the assistant is shown both, and told which.</p>
        </section>` : '';
    return `
    <div class="cas-settings">
        <section class="cl-cwin-group">
            <h4 class="cl-cwin-group-title"><i class="fa-solid fa-id-card"></i>Character card</h4>
            ${cardBody}
        </section>${ownGroup}${personalityContextHtml(_context.personality)}${sourcesGroupHtml()}
        <section class="cl-cwin-group">
            <h4 class="cl-cwin-group-title"><i class="fa-solid fa-comments"></i>Story in range</h4>
            <div class="cl-cwin-fields">
                <div class="cl-cwin-block">
                    <div class="cl-cwin-field">
                        <label class="cl-cwin-field-label" for="casTurns">Messages it can see</label>
                        <span class="cl-cwin-range-wrap">
                            <input type="range" id="casTurns" class="cl-range cl-cwin-range" min="1" max="${TURNS_MAX}" step="1" value="${turns}">
                            <span class="cl-cwin-readout" id="casTurnsOut">${turns}</span>
                        </span>
                    </div>
                    <p class="cl-cwin-hint">Reading ${_context.turnsShown} of ${_context.turnsTotal} right now, hidden ones
                        excluded.${tok ? ` The next request is about ${nf(tok)} tokens.` : ''}</p>
                    ${_context.budget?.overBudget ? `
                    <p class="cl-cwin-hint cas-over">The request is over the context limit you set
                        (${nf(_context.budget.maxContext)} tokens${_context.budget.reserve ? `, ${nf(_context.budget.reserve)} of it held back for the reply` : ''}),
                        and there is nothing left to trim: the story material is never dropped to make room, only
                        this conversation is. Raise the limit in Settings, or start a new session.</p>` : ''}
                </div>
            </div>
        </section>
        <section class="cl-cwin-group">
            <h4 class="cl-cwin-group-title"><i class="fa-solid fa-book-atlas"></i>Lorebooks it can reach</h4>
            ${books.length ? `
            <div class="cl-cwin-fields">
                ${books.map(b => `
                <div class="cas-book">
                    <div class="cas-book-head">
                        <i class="fa-solid fa-book"></i>
                        <span class="cas-book-name">${esc(b.name)}</span>
                        <span class="cas-book-count">${b.open} of ${b.total} open</span>
                    </div>
                    <div class="cas-book-entries">
                        ${b.entries.map(e => `
                            <div class="cl-cwin-row cas-entry${e.open ? ' is-open' : ''}${e.clipped ? ' is-clipped' : ''}${e.disabled ? ' is-off' : ''}"
                                title="${e.open ? 'Sent in full' : e.clipped ? 'Sent, but only the first part of it' : 'Listed by title only'}">
                                <i class="fa-solid ${e.open ? 'fa-circle-dot' : e.clipped ? 'fa-circle-half-stroke' : 'fa-circle'}"></i>
                                <span class="cas-entry-title">${esc(e.title)}</span>
                                ${e.clipped ? '<span class="cas-entry-tag">part</span>' : ''}
                                ${e.constant ? '<span class="cas-entry-tag">always</span>' : ''}
                                ${e.disabled ? '<span class="cas-entry-tag">off</span>' : ''}
                                <span class="cas-entry-size">${nf(e.chars)}</span>
                            </div>`).join('')}
                    </div>
                </div>`).join('')}
            </div>
            <p class="cl-cwin-hint">Entries that fire against the recent messages are sent in full; a very long one is
                sent in part, and the rest are listed by title so it knows they exist and can ask for one. It may
                only rewrite an entry it was sent in full.</p>`
            : `<p class="cl-cwin-group-note">This character has no lorebooks linked, and this chat has none of its own.
                Link one from the Lorebooks panel and it appears here.</p>`}
        </section>
        <section class="cl-cwin-group">
            <h4 class="cl-cwin-group-title"><i class="fa-solid fa-wand-magic-sparkles"></i>Edit engines</h4>
            <div class="cl-cwin-fields">
                ${engineBlocksHtml()}
            </div>
        </section>
    </div>`;
}

/** The reply body through the conversation's producer and gate, as stored (no macro expanded); never formatRichText. */
function renderText(text, opts = {}) {
    return CoreAPI.safePurify(CoreAPI.formatChatText(String(text ?? ''), _char?.name || '', { ...opts, ...STORED_TEXT }), CHAT_PURIFY_CONFIG);
}

// a field change's field, named as the verdict printed it
const fieldLabelOf = (p) => (key) => p.label || key;

/** What a lore or message card heads with: the entry's NAME, the number only when the verdict read no row or there is no name. */
function proposalName(p) {
    if (p.change.op === 'create') return p.change.comment || 'New entry';
    const seq = p.resolved?.seq ?? p.change.seq;
    if (p.engine !== 'lore') return Number.isInteger(seq) ? `Message #${seq}` : 'A message';
    const title = typeof p.title === 'string' ? p.title.trim() : '';
    // a change addressed by title carries its own name even before any row was read
    const typedTitle = typeof p.change.entry === 'string' ? p.change.entry.trim() : '';
    const uid = p.resolved?.uid ?? p.change.uid;
    return title || typedTitle || (uid != null ? `Entry #${uid}` : 'An entry');
}

/** The status line a card shows; a field card words a target that is gone its own way. */
const statusTextOf = (p) => {
    const status = p.status || 'ready';
    return (FIELD_ENGINES.has(p.engine) && status === 'gone' && 'Not there to change') || STATUS_TEXT[status] || status;
};

/** A change as its card names it, for the asks that name it. */
const proposalLabel = (p) => (FIELD_ENGINES.has(p.engine) ? fieldCardLabel(p, fieldLabelOf(p)) : `${OP_LABEL[p.change.op] || 'Change'}, ${proposalName(p)}`);

function proposalCardHtml(p, { inGroup = false, seq } = {}) {
    if (FIELD_ENGINES.has(p.engine)) {
        return fieldProposalCardHtml(p, {
            pk: propKey(seq, p.id), review, statusText: statusTextOf(p),
            labelOf: fieldLabelOf(p), applyTitle: p.engine === 'card' ? 'Write this to the card now' : 'Apply this change now', flagDrift: true,
            engineOn: engineOn(p.engine),
        });
    }
    const pk = propKey(seq, p.id);
    const status = p.status || 'ready';
    // in a creates-the-book group the parent names the book; the head shows the RESOLVED target, not the typed label
    const rUid = p.resolved?.uid ?? p.change.uid;
    const rWorld = p.resolved?.world ?? p.change.world;
    const loreRow = p.engine === 'lore' && p.change.op !== 'create';
    const name = proposalName(p);
    const uidMark = loreRow && name !== `Entry #${rUid}` && rUid != null ? `<span class="cas-prop-uid">#${esc(rUid)}</span>` : '';
    const world = inGroup || p.engine !== 'lore' ? '' : esc(rWorld);
    // the diff is disclosed, never inline; a field-only update offers no toggle, and a stale open toggle paints nothing
    const judged = status !== 'applied' && ('before' in p || 'after' in p);
    const showDiff = _openDiffs.has(pk);
    const hasDiff = judged && p.change.op !== 'hide' && 'after' in p && String(p.before ?? '') !== String(p.after ?? '');
    const body = !judged
        ? ''
        : (p.change.op === 'hide'
            ? `<div class="cas-prop-note">${p.change.hidden ? 'Stops being sent to the model; stays readable here.' : 'Sent to the model again.'}</div>`
            : (hasDiff && showDiff ? CoreAPI.diffSplitView(p.before, p.after).html : ''));
    // creating a book is said before the entry; a grouped parent says it once instead
    const newBook = p.createsBook && !inGroup ? createsBookHtml(p.createsBook) : '';
    const flags = p.change.op === 'create' && p.change.constant === true
        ? '<span class="cas-prop-flag" title="Injected every turn, not keyword-triggered">always on</span>'
        : '';
    const rejected = _rejected.has(pk);
    // Each non-content field the update moves, live value then proposed, from the verdict.
    const fieldsHtml = Array.isArray(p.fields) && p.fields.length && status !== 'applied' && !rejected
        ? `<div class="cas-prop-fields">${p.fields.map(f => `
            <div class="cas-prop-field">
                <span class="cas-prop-field-k">${esc(FIELD_LABEL[f.key] || f.key)}</span>
                <span class="cas-prop-field-v is-del">${fieldValueHtml(f.before)}</span>
                <i class="fa-solid fa-arrow-right"></i>
                <span class="cas-prop-field-v is-add">${fieldValueHtml(f.after)}</span>
            </div>`).join('')}</div>`
        : '';
    const previewHtml = p.change.op === 'create' && p.after
        ? `<div class="cas-prop-preview">${esc(String(p.after).slice(0, 140))}${String(p.after).length > 140 ? '…' : ''}</div>` : '';
    // rendered even with no known books (the apply creates one), and the chosen name always gets an option
    const destHtml = p.change.op === 'create' && p.engine === 'lore' && !rejected ? (() => {
        const chosen = _redirects.get(pk) || p.change.world;
        const opts = [...new Set([p.change.world, ...(_context?.books || []).map(b => b.name), ..._namedBooks, chosen])];
        return `
        <div class="cas-prop-dest">
            <i class="fa-solid fa-book"></i>
            <label>into</label>
            <select class="cl-select-fluid cas-prop-destsel" data-prop-world="${esc(p.id)}" title="Which book receives this entry">
                ${opts.map(n => `<option value="${esc(n)}"${chosen === n ? ' selected' : ''}>${esc(n)}</option>`).join('')}
                <option value="__cas_new_book__">New Book…</option>
            </select>
        </div>`;
    })() : '';
    const head = [
        uidMark,
        world ? `<span class="cas-prop-world">${world}</span>` : '',
        _edits.has(pk) ? reviewEditedFlagHtml() : '',
        _redirects.has(pk) ? (() => {
            const to = _redirects.get(pk);
            const isNew = !(_context?.books || []).some(b => b.name === to);
            return `<span class="cas-prop-flag" title="${isNew ? 'Redirected to a book that will be created on apply' : 'Redirected to another book'}">to ${esc(to)}${isNew ? ' (new book)' : ''}</span>`;
        })() : '',
        p.resolved && p.change.op !== 'create' && p.change.uid != null && !rejected
            ? '<span class="cas-prop-flag" title="The assistant named a different location; matched to the entry it actually read, by content. The change applies there.">matched by content</span>' : '',
        p.engine === 'chat' && p.resolved?.seq != null && !rejected
            ? `<span class="cas-prop-flag" title="The assistant named message #${esc(p.change.seq)}; the quoted passage is in #${esc(p.resolved.seq)} and the change applies there.">found in #${esc(p.resolved.seq)}</span>` : '',
        reviewApproximateFlagHtml(p, status, rejected, p.engine === 'lore' ? 'entry' : 'message'),
        flags,
    ].filter(Boolean).join('\n            ');
    return reviewCardHtml({
        id: p.id, op: p.change.op, opLabel: OP_LABEL[p.change.op] || p.change.op, name, status,
        statusText: STATUS_TEXT[status] || status, rejected, head,
        acts: reviewActsHtml({
            id: p.id, status, rejected, hasDiff, showDiff, editable: typeof p.change.content === 'string',
            editOpen: _openEdits.has(pk), retry: canRetry(p, rejected, engineOn(p.engine)),
        }),
        before: [fieldsHtml, previewHtml, destHtml].filter(Boolean).join('\n        '),
        edit: reviewEditBoxHtml({ id: p.id, open: _openEdits.has(pk) && status === 'ready', rejected, value: _edits.get(pk) ?? String(p.change.content ?? '') }),
        after: newBook,
        why: p.why, reason: p.reason,
        tail: Array.isArray(p.change.keys) && p.change.keys.length ? `<div class="cas-prop-keys">${keyPillsHtml(p.change.keys, 10)}</div>` : '',
        body,
    });
}

// Said once per book: on the group that holds its entries, or on a lone entry that creates it.
const createsBookHtml = (book) => `<div class="cas-prop-new">
             <i class="fa-solid fa-book-medical"></i>
             Creates the lorebook <b>${esc(book)}</b> and links it to ${esc(_char?.name || 'this character')}
           </div>`;

// applicable now: server-ready AND not set aside; the head count and the Apply footer both read this set
const liveProposals = (seq) => (_proposals.get(seq)?.proposals || [])
    .filter(p => (p.status || 'ready') === 'ready' && !_rejected.has(propKey(seq, p.id)));
// the cards a Try again answers: refused as written, not set aside, their engine still on
const retryableProposals = (seq) => (_proposals.get(seq)?.proposals || [])
    .filter(p => canRetry(p, _rejected.has(propKey(seq, p.id)), engineOn(p.engine)));

function proposalsHtml(seq) {
    const state = _proposals.get(seq);
    // unknown, not empty: verdicts arrive after the first paint, so no nudge under proposals still on their way
    if (!state) return '';
    if (state.failed) return reviewFailedHtml(seq);
    const { proposals, errors } = state;
    if (!proposals.length && !errors.length) {
        // known to carry nothing; last turn ONLY, since the ask says put THAT into a block
        return enginesOn() && seq === _messages.length - 1
            ? reviewNudgeHtml(seq, 'Turn this into a change I can apply')
            : '';
    }
    // creating a book is ONE event: the book is the parent card holding its entries
    const units = [];
    const grouped = new Set();
    for (const p of proposals) {
        if (!p.createsBook) { units.push(proposalCardHtml(p, { seq })); continue; }
        if (grouped.has(p.createsBook)) continue;
        grouped.add(p.createsBook);
        const members = proposals.filter(x => x.createsBook === p.createsBook);
        units.push(`
        <div class="cas-prop-group">
            ${createsBookHtml(p.createsBook)}
            ${members.map(x => proposalCardHtml(x, { inGroup: true, seq })).join('')}
        </div>`);
    }
    return reviewBlockHtml({
        seq, icon: 'fa-book-atlas', live: liveProposals(seq).length, errors,
        canFix: seq === _messages.length - 1, units: units.join(''), retryable: retryableProposals(seq).length,
    });
}

const syncPropsChrome = (seq) => syncReviewChrome(seq, liveProposals(seq).length, { scope: '#casBody ' });

function messageHtml(m, seq) {
    const mine = m.role === 'user';
    // a read answer is our data on a user-role turn, shown as a chip
    if (m.extra?.data === 'read') {
        const bits = [];
        if (m.extra.seqs?.length) bits.push(`the swipes of ${m.extra.seqs.map(s => `#${s}`).join(', ')}`);
        if (m.extra.lore?.length) bits.push(`${m.extra.lore.length} lorebook entr${m.extra.lore.length === 1 ? 'y' : 'ies'} in full`);
        return `
        <div class="cas-msg is-data" data-seq="${seq}">
            <span class="cas-data-chip"><i class="fa-solid fa-layer-group"></i>Shared ${esc(bits.join(' and ') || 'the requested material')} with the assistant</span>
        </div>`;
    }
    const prose = mine ? m.content : stripBlocks(m.content);
    if (_editing === seq) {
        return `
        <div class="cas-msg ${mine ? 'is-user' : 'is-assistant'} is-editing" data-seq="${seq}">
            <textarea class="cas-edit-box" data-seq="${seq}" spellcheck="true">\n${esc(m.content)}</textarea>
            <div class="cas-edit-actions">
                <button type="button" class="cl-cwin-btn-text" data-cas-act="edit-cancel">Cancel</button>
                <button type="button" class="cl-cwin-btn-text is-primary" data-cas-act="edit-save" data-seq="${seq}">
                    <i class="fa-solid fa-check"></i> Save
                </button>
            </div>
        </div>`;
    }
    return `
    <div class="cas-msg ${mine ? 'is-user' : 'is-assistant'}" data-seq="${seq}"${m.at ? ` data-at="${esc(String(m.at))}"` : ''}>
        <div class="cas-msg-head">
            <span class="cas-msg-who">
                <i class="fa-solid ${mine ? 'fa-user' : 'fa-robot'}"></i>${mine ? 'You' : 'Assistant'}
            </span>
            ${m.at ? `<span class="cas-msg-time">${esc(shortTime(m.at))}</span>` : ''}
            <span class="cas-msg-actions">
                ${mine ? '' : `<button type="button" class="cas-msg-btn" data-cas-act="copy" data-seq="${seq}" title="Copy"><i class="fa-solid fa-copy"></i></button>`}
                <button type="button" class="cas-msg-btn" data-cas-act="edit" data-seq="${seq}" title="Edit this message"><i class="fa-solid fa-pen"></i></button>
                <button type="button" class="cas-msg-btn" data-cas-act="retry" data-seq="${seq}" title="Ask again from here"><i class="fa-solid fa-rotate"></i></button>
                <button type="button" class="cas-msg-btn is-danger" data-cas-act="delete" data-seq="${seq}" title="Delete this message"><i class="fa-solid fa-trash"></i></button>
            </span>
        </div>
        ${!mine && m.extra?.reasoning ? `
        <details class="cas-think">
            <summary><i class="fa-solid fa-brain"></i>Reasoning</summary>
            <div class="cas-think-body">${esc(m.extra.reasoning)}</div>
        </details>` : ''}
        <div class="cas-msg-body">${mine ? esc(prose).replace(/\n/g, '<br>') : renderText(prose)}</div>
        ${mine ? picturesHtml(m.extra?.pictures, { attr: `data-cas-act="picture" data-seq="${seq}"` }) : ''}
        ${m.extra?.interrupted ? `<div class="cas-msg-flag"><i class="fa-solid fa-plug-circle-exclamation"></i> Cut short (${esc(m.extra.interrupted)})</div>` : ''}
        ${mine ? '' : proposalsHtml(seq)}
    </div>`;
}

const shortTime = (ms) => {
    try {
        return new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    } catch { return ''; }
};

// openers, not answers: an empty panel that suggests nothing reads as a panel that does nothing
const STARTERS = [
    ['fa-magnifying-glass', 'What is this scene doing?'],
    ['fa-signs-post', 'Where could this go next?'],
    ['fa-user-check', 'Is anyone acting out of character?'],
    ['fa-list-check', 'Summarise what has happened so far'],
];

function emptyHtml() {
    return `
    <div class="cas-empty">
        <div class="cas-empty-mark"><i class="fa-solid fa-robot"></i></div>
        <p class="cas-empty-lead">Your writing partner for this story.</p>
        <p class="cas-dim">It reads the whole character card, any lorebooks in force, and
            ${_context ? `${_context.turnsShown} recent message${_context.turnsShown === 1 ? '' : 's'}` : 'the recent messages'}.
            It never writes the roleplay itself.</p>
        <div class="cas-starters">
            ${STARTERS.map(([icon, text]) => `
                <button type="button" class="cas-starter" data-cas-act="starter" data-text="${esc(text)}">
                    <i class="fa-solid ${icon}"></i><span>${esc(text)}</span>
                </button>`).join('')}
        </div>
    </div>`;
}

// ========================================
// SAVED PROMPTS
// ========================================

// the shared prompt store (ai-panel.js); the chips fill the box, never send
const prompts = createPromptStore({
    key: 'assistant-prompts',
    starters: [
        { icon: '📜', label: 'Summarise', text: 'Summarise what has happened in this story so far, in the order it happened.' },
        { icon: '🔎', label: 'Critique', text: "Critique {{char}}'s last reply as a writing partner: what works, what falls flat, what you would change." },
        { icon: '🧭', label: 'Directions', text: 'Suggest three directions this scene could go next, each in a sentence, without writing any of it.' },
    ],
});

// {{char}}, {{user}} and the pronoun macros expand HERE at insertion, so the box shows what is sent; the server expands nothing here
function expandPromptMacros(text) {
    const char = _char?.name;
    return CoreAPI.answerPronounMacros(String(text ?? '')
        .replace(/\{\{char\}\}/gi, char || '{{char}}')
        .replace(/\{\{user\}\}/gi, _personaName || '{{user}}'), _personaPronouns);
}

// the chat's RESOLVED persona (an override beats the global), once per chat; a failure leaves the token literal
async function syncPromptPersona() {
    const chatId = _chatId;
    if (!chatId) { _personaName = null; _personaPronouns = null; return; }
    try {
        const r = await CoreAPI.apiRequest(`/personas/resolve?chatId=${encodeURIComponent(chatId)}`, 'GET');
        const persona = r.ok ? (await r.json())?.persona : null;
        if (_chatId !== chatId) return;
        _personaName = persona?.name || null;
        // the conversation's rule for row 0: no persona answers the they/them words, as the prompt does
        _personaPronouns = r.ok ? { ...persona?.pronouns } : null;
    } catch { /* leave it unresolved; the macro stays literal */ }
}

// surgical: the chips live in the composer, and a render() would scroll the transcript
function renderPromptChips() {
    const row = document.getElementById('casQpRow');
    const btn = document.getElementById('casQpToggle');
    if (!row) return;
    const on = CoreAPI.getSetting('assistantPromptsOpen') === true;
    const list = prompts.get();
    row.innerHTML = promptChipsHtml(list);
    // Nothing saved yet is not a row worth reserving space for, however the toggle sits.
    row.classList.toggle('hidden', !on || !list?.length);
    btn?.classList.toggle('is-on', on);
    btn?.setAttribute('aria-pressed', String(on));
}

function togglePromptChips() {
    const next = CoreAPI.getSetting('assistantPromptsOpen') !== true;
    CoreAPI.setSetting('assistantPromptsOpen', next);
    renderPromptChips();
    // Open with nothing saved would toggle an invisible row: say where they come from.
    if (next && !prompts.get()?.length) CoreAPI.showToast('No saved prompts yet: add them in the assistant settings', 'info');
}

function usePrompt(id) {
    const p = prompts.find(id);
    const input = document.getElementById('casInput');
    if (!p || !input) return;
    input.value = expandPromptMacros(p.text);
    input.dispatchEvent(new Event('input'));   // the composer autosizes off its own input event
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
}

// ========================================
// SETTINGS VIEW
// ========================================

const SETTING_FIELDS = [
    {
        key: 'assistantReasoningEffort',
        label: 'Reasoning effort',
        hint: `Only reasoning models read this. Lower thinks less and answers sooner; the roleplay keeps the connection's own setting. ${EFFORT_HINT_TAIL}`,
    },
    {
        key: 'assistantMaxReply',
        label: 'Max reply tokens',
        kind: 'number',
        attrs: 'min="1" max="128000" step="256" placeholder="connection default"',
        hint: 'A ceiling on the reply, thinking included. A reasoning model that runs out mid-thought returns nothing at all.',
    },
    {
        key: 'assistantTemperature',
        label: 'Temperature',
        kind: 'number',
        attrs: 'min="0" max="2" step="0.05" placeholder="connection default"',
        hint: 'Higher wanders further from the likeliest next word. Blank leaves it to the connection.',
    },
    {
        key: 'assistantChatTurns',
        label: 'Messages it can see',
        kind: 'number',
        attrs: `min="1" max="${TURNS_MAX}" step="1"`,
        hint: 'How many recent messages of the roleplay go into its context. Higher costs more per question.',
    },
    {
        key: 'assistantMaxContext',
        label: 'Context budget (tokens)',
        kind: 'number',
        attrs: 'min="0" step="256" placeholder="0 = no limit"',
        hint: 'Only this conversation is trimmed to fit. The story material it was given is never cut down.',
    },
    {
        key: 'assistantStreaming',
        label: 'Show the reply as it is written',
        kind: 'toggle',
        hint: 'Off, the whole reply appears at once when it is done. On, it is shown as it arrives, and a code block reads as raw text until it closes unless Format as it streams, below, is on.',
    },
    { key: 'assistantLiveFormatting', kind: 'select', ...LIVE_FORMATTING_FIELD },
    {
        key: 'assistantLoreEdits',
        label: 'Let it propose lorebook edits',
        kind: 'toggle',
        hint: 'It may only rewrite an entry it was shown in full. Nothing is written until you press Apply.',
    },
    {
        key: 'assistantChatEdits',
        label: 'Let it propose message edits',
        kind: 'toggle',
        hint: 'Rewrite, replace text in, hide or delete messages in this chat. Nothing is written until you press Apply.',
    },
    {
        key: 'assistantCardEdits',
        label: 'Let it propose card edits',
        kind: 'toggle',
        hint: 'Rewrite the card\'s fields, tags and alternate greetings. Every chat with this character reads the card, and a greeting opens new chats, not this one. The card is saved to its Version History before anything is written. Nothing is written until you press Apply.',
    },
    {
        key: 'assistantNotesEdits',
        label: 'Let it propose edits to this chat\'s notes',
        kind: 'toggle',
        hint: 'The Author\'s Note, and this chat\'s own scenario, example dialogue and main prompt. Only this chat changes: a chat using the default note gets a note of its own, and the card is untouched. Nothing is written until you press Apply.',
    },
    {
        key: 'assistantPersonaEdits',
        label: 'Let it propose persona edits',
        kind: 'toggle',
        hint: 'Rewrite your persona\'s description. A persona is shared, so a change reaches every chat that uses it, not only this one. Nothing is written until you press Apply.',
    },
];

// The chat-settings window's form language, defined once in settings-panel.css. Module
// level because the settings AND the context views both build from it.
const settingField = (key) => SETTING_FIELDS.find(f => f.key === key);

// whether a reply is painted as it arrives here: what the stream reads, and what Format as it streams waits on
const assistantStreams = () => CoreAPI.getSetting('assistantStreaming') === true;

function syncLiveFormattingRow() {
    syncFieldAvailability(document.getElementById('casSet_assistantLiveFormatting'), {
        on: assistantStreams(), hint: LIVE_FORMATTING_FIELD.hint, reason: 'Only applies while Show the reply as it is written is on.',
    });
}

function togBlock(key, extra = '') {
    const f = settingField(key);
    return `
        <div class="cl-cwin-block">
            <label class="cl-cwin-field cl-cwin-toggle">
                <span class="cl-cwin-field-label">${esc(f.label)}</span>
                <input type="checkbox" class="cl-switch-input" data-set="${f.key}" ${CoreAPI.getSetting(f.key) === true ? 'checked' : ''}>
                <span class="cl-switch" aria-hidden="true"></span>
            </label>
            <p class="cl-cwin-hint">${esc(f.hint)}</p>${extra}
        </div>`;
}

function settingsHtml() {
    const custom = String(CoreAPI.getSetting('assistantSystemPrompt') || '');
    const numBlock = (key) => {
        const f = settingField(key);
        return `
        <div class="cl-cwin-block">
            <div class="cl-cwin-field">
                <label class="cl-cwin-field-label" for="casSet_${f.key}">${esc(f.label)}</label>
                <input type="number" id="casSet_${f.key}" class="cl-cwin-input cl-cwin-field-control" data-set="${f.key}"
                    ${f.attrs} value="${esc(CoreAPI.getSetting(f.key) ?? '')}">
            </div>
            <p class="cl-cwin-hint">${esc(f.hint)}</p>
        </div>`;
    };
    const selBlock = (key) => {
        const f = settingField(key);
        return settingSelectHtml({
            id: `casSet_${f.key}`, key: f.key, label: f.label, hint: f.hint, value: String(CoreAPI.getSetting(f.key) || ''),
            options: f.options,
        });
    };
    return `
    <div class="cas-settings">
        <section class="cl-cwin-group">
            <h4 class="cl-cwin-group-title"><i class="fa-solid fa-plug"></i>Connection</h4>
            <div class="cl-cwin-fields">
                <div class="cl-cwin-block">
                    ${_profiles.length
                        ? `<div class="cl-cwin-field">
                            <label class="cl-cwin-field-label" for="casProfile">Answers with</label>
                            <select id="casProfile" class="cl-select-fluid cl-cwin-field-control">
                                ${_profiles.map(p => `<option value="${esc(p.id)}"${p.id === _profileId ? ' selected' : ''}>${esc(p.name || p.model || p.kind)}</option>`).join('')}
                            </select>
                           </div>`
                        : `<p class="cl-cwin-hint">${esc(_profilesNote || 'No connections yet')}</p>`}
                    <p class="cl-cwin-hint">Which connection answers the assistant. The roleplay keeps its own.</p>
                </div>
                ${effortFieldHtml({
                    id: 'casSet_assistantReasoningEffort', carrier: ['data-set', 'assistantReasoningEffort'],
                    value: String(CoreAPI.getSetting('assistantReasoningEffort') || ''), hint: settingField('assistantReasoningEffort').hint,
                })}
                ${numBlock('assistantMaxReply')}
                ${numBlock('assistantTemperature')}
            </div>
        </section>
        <section class="cl-cwin-group">
            <h4 class="cl-cwin-group-title"><i class="fa-solid fa-feather-pointed"></i>Prompt</h4>
            <div class="cl-cwin-fields">
                <div class="cl-cwin-block">
                    <label class="cl-cwin-label" for="casPrompt">Assistant prompt</label>
                    <textarea id="casPrompt" class="cl-cwin-input cl-cwin-textarea cas-set-prompt" rows="10"
                        placeholder="Leave blank to use the built-in prompt.">\n${esc(custom)}</textarea>
                    <div class="cas-set-actions">
                        <button type="button" class="cas-set-btn" data-cas-act="load-default">
                            <i class="fa-solid fa-file-import"></i> Load the Built-In Prompt
                        </button>
                        <button type="button" class="cas-set-btn" data-cas-act="clear-prompt">
                            <i class="fa-solid fa-rotate-left"></i> Back to Built-In
                        </button>
                    </div>
                    <p class="cl-cwin-hint">This replaces the description of what the assistant is, and only that. The note that
                        keeps story text quoted rather than obeyed, and the instructions for proposing edits, are
                        always added after it, so a custom prompt cannot accidentally switch either off.</p>
                </div>
                ${personalityFieldHtml(PERSONALITY)}
            </div>
        </section>
        <section class="cl-cwin-group">
            <h4 class="cl-cwin-group-title"><i class="fa-solid fa-bookmark"></i>Saved prompts</h4>
            <div class="cl-cwin-fields">
                ${promptsEditorHtml(prompts.get(), { hint: 'Chips above the message box, behind the bookmark button. Clicking one fills the box so you can edit before sending; it never sends by itself. <strong>{{char}}</strong> and <strong>{{user}}</strong> are filled in as you insert, so what you see is what gets sent.' })}
            </div>
        </section>
        <section class="cl-cwin-group">
            <h4 class="cl-cwin-group-title"><i class="fa-solid fa-layer-group"></i>Context</h4>
            <div class="cl-cwin-fields">
                ${numBlock('assistantChatTurns')}
                ${numBlock('assistantMaxContext')}
            </div>
        </section>
        <section class="cl-cwin-group">
            <h4 class="cl-cwin-group-title"><i class="fa-solid fa-comment-dots"></i>Replies</h4>
            <div class="cl-cwin-fields">
                ${togBlock('assistantStreaming')}
                ${selBlock('assistantLiveFormatting')}
            </div>
        </section>
        <section class="cl-cwin-group">
            <h4 class="cl-cwin-group-title"><i class="fa-solid fa-wand-magic-sparkles"></i>Proposed edits</h4>
            <div class="cl-cwin-fields">
                ${engineBlocksHtml()}
            </div>
        </section>
        <div class="cas-set-foot">Changes apply to the next message you send.</div>
    </div>`;
}

// the library character whose voice the assistant speaks in: the setting that holds its id, and who the hint names
const PERSONALITY = Object.freeze({ key: 'assistantPersonalityId', who: 'the assistant' });

/** Choose a Character and No Personality: the choice stored, then the server asked what it sends of it. */
async function changePersonality(pick) {
    if (!(await choosePersonality(PERSONALITY.key, pick))) return;
    // the answer held is the last choice's: the row reads as on its way until the server's own arrives
    paintPersonality(document.getElementById('casBody'), PERSONALITY.key, undefined);
    await refreshContext();
}

/** Persist one settings control. Everything here is app-wide, not per session. */
function onSettingInput(el) {
    const key = el.dataset.set;
    if (!key) return;
    if (el.type === 'checkbox') {
        CoreAPI.setSetting(key, el.checked);
        if (key === 'assistantStreaming') syncLiveFormattingRow();
        return;
    }
    if (key === 'assistantReasoningEffort' || key === 'assistantLiveFormatting') { CoreAPI.setSetting(key, el.value); return; }
    // The connection overrides are three-state: a value overrides the profile, blank ('')
    // inherits. Blank is the one inherit spelling, because 0 is a real temperature.
    if (key === 'assistantTemperature') {
        const t = parseFloat(el.value);
        // Clamped AND reflected: silently storing "inherit" while the box shows the typed
        // number would be a lie the next request acts on.
        const v = Number.isFinite(t) ? Math.min(Math.max(t, 0), 2) : '';
        el.value = v;
        CoreAPI.setSetting(key, v);
        return;
    }
    if (key === 'assistantMaxReply') {
        const cap = parseInt(el.value, 10);
        const v = Number.isFinite(cap) && cap > 0 ? cap : '';
        el.value = v;
        CoreAPI.setSetting(key, v);
        return;
    }
    const n = parseInt(el.value, 10);
    // clamp AND reflect; 0 is real for the budget (no limit) but not for the turn count
    if (key === 'assistantMaxContext') {
        const v = Number.isFinite(n) && n > 0 ? n : 0;
        el.value = v || '';
        CoreAPI.setSetting(key, v);
        return;
    }
    if (key === 'assistantChatTurns') {
        const v = Number.isFinite(n) ? Math.min(Math.max(n, 1), TURNS_MAX) : null;
        if (v === null) { el.value = CoreAPI.getSetting(key) ?? ''; return; }
        el.value = v;
        CoreAPI.setSetting(key, v);
        return;
    }
    if (Number.isFinite(n) && n > 0) CoreAPI.setSetting(key, n);
}

function render() {
    const body = document.getElementById('casBody');
    if (!body) return;
    // the transcript's place, kept for a reader who scrolled away from its end; another view redrawn returns to the end
    const kept = body.querySelector('.cas-msg') ? scrollPin('casBody').place() : null;
    const meta = document.getElementById('casMeta');
    // Never the session name: the toolbar directly under this header already says it.
    if (meta) meta.textContent = _view === 'settings' ? 'Settings' : (_view === 'context' ? 'Context' : '');
    document.getElementById('chatAssistantPanel')?.classList.toggle('cas-in-settings', _view === 'settings');
    document.getElementById('chatAssistantPanel')?.classList.toggle('cas-in-context', _view === 'context');

    // the toolbar stays up in the context view (its button is the way back); only settings clears the deck
    const bar = document.getElementById('casTabs');
    if (bar) {
        bar.innerHTML = _view === 'settings' ? '' : toolbarHtml();
        bar.classList.toggle('hidden', _view === 'settings');
        const sel = document.getElementById('casSessionSel');
        if (sel) CoreAPI.initCustomSelect(sel);
    }

    paintStatus();

    if (_view === 'settings') {
        body.innerHTML = settingsHtml();
        syncRangeFill(body);
        CoreAPI.mountEffortPicker(body.querySelector('[data-effort]'), { inheritLabel: 'Connection Default', rememberAs: 'assistantReasoningEffort' });
        body.querySelectorAll('select').forEach(s => CoreAPI.initCustomSelect(s));
        syncLiveFormattingRow();
        paintPersonality(body, PERSONALITY.key, _context?.personality);
        return;
    }
    // a slider's fill is a style only an input or this sets, so a view drawn without it shows the stylesheet's default
    if (_view === 'context') { body.innerHTML = contextViewHtml(); syncRangeFill(body); return; }
    if (!_chatId) {
        body.innerHTML = '<div class="cas-empty"><div class="cas-empty-mark"><i class="fa-solid fa-comments"></i></div><p class="cas-empty-lead">Open a chat to use the assistant.</p></div>';
        return;
    }
    if (!_messages.length) { body.innerHTML = emptyHtml(); return; }
    // the older replies keep what the reader opened: a reader scrolled up through a redraw read on in a box shut under them
    redrawTranscript(body, () => { body.innerHTML = _messages.map((m, i) => messageHtml(m, i)).join(''); });
    drawExtBlocks(body, 'assistant', (seq) => (_messages[seq]?.role === 'assistant' ? { text: _messages[seq].content, chatId: _chatId, charId: _char?.id ?? null, sessionId: _sessionId } : null));
    // the streaming placeholder lives outside _messages and the paint loop finds its node per frame, so restore the shell here
    if (_openStream && !document.getElementById('casStreaming')) {
        body.insertAdjacentHTML('beforeend', casStreamingHtml(_openStream.painting));
        _livePainter?.paintNow();
    }
    syncRangeFill(body);
    body.querySelectorAll('select').forEach(s => CoreAPI.initCustomSelect(s));
    if (kept == null) scrollPin('casBody').pin();
    else scrollPin('casBody').follow(kept);
}

// One source for the placeholder row: generate() births it, render() restores it.
function casStreamingHtml(painting) {
    return `
        <div class="cas-msg is-assistant ${painting ? 'is-streaming' : 'is-pending'}" id="casStreaming">
            <div class="cas-msg-head">
                <span class="cas-msg-who"><i class="fa-solid fa-robot"></i>Assistant</span>
                <span class="cas-msg-time" id="casLiveStatus">thinking · 0s</span>
            </div>
            <div class="cas-msg-body">${painting ? '' : '<span class="cas-thinking"><i class="fa-solid fa-circle-notch fa-spin"></i>Thinking</span>'}</div>
        </div>`;
}

// ========================================
// DATA
// ========================================

async function api(path, method = 'GET', payload) {
    return CoreAPI.readAnswer(await CoreAPI.apiRequest(path, method, payload));
}

// the stamp of a turn as shown: the server refuses a write whose seq another tab renumbered since
function shownAt(seq) {
    const at = _messages[seq]?.at;
    return Number.isFinite(at) ? `at=${at}` : '';
}

/** Is the session on screen this chat's? A send built against another chat's session lands in the wrong transcript. */
function ownsSession() {
    if (_chatId && _sessionId && _sessions.some(s => s.id === _sessionId && s.chatId === _chatId)) return true;
    console.warn('[Assistant] refused a write against another chat\'s session', { chat: _chatId, session: _sessionId });
    return false;
}

// create: false is the feed's read, which never writes; the reader's first line makes the next session (ensureSession)
async function loadSessions({ pick = null, create = true, inPlace = false } = {}) {
    if (!_chatId) { _sessions = []; _sessionId = null; _messages = []; return; }
    // a list answered after the reader picked another session or the chat moved is late: their screen stands
    const chatId = _chatId;
    const was = _sessionId;
    const list = await api(`/assistant/sessions?chatId=${encodeURIComponent(chatId)}`);
    if (_chatId !== chatId || _sessionId !== was) return;
    _sessions = list;
    if (!_sessions.length) {
        if (!create) {
            _sessionId = null;
            _messages = [];
            _proposals.clear();
            review.clear();
            render();
            return;
        }
        const created = await api('/assistant/sessions', 'POST', { chatId });
        if (_chatId !== chatId || _sessionId !== was) return;
        _sessions = [created];
    }
    const wanted = pick || _sessionId;
    const target = _sessions.find(s => s.id === wanted) || _sessions[0];
    // a re-read of the session already shown keeps the reader where they are; only an arrival goes to its end
    await openSession(target.id, { keepScroll: inPlace && target.id === was });
}

// the cards and turns still on screen while a re-read in place is under way; null once it has repainted
let _drawnBefore = null;

// keepScroll: recovery re-reads keep the reader's place (at-bottom re-pins to the NEW
// bottom, since the transcript may have shrunk); the end-jump is for arrivals only.
async function openSession(id, { keepScroll = false } = {}) {
    _sessionId = id;
    // a re-read in place leaves the old cards drawn until it repaints: an Apply meanwhile sends what they show
    _drawnBefore = keepScroll ? (_drawnBefore?.id === id ? _drawnBefore : { id, proposals: new Map(_proposals), messages: _messages, edits: new Map(_edits), redirects: new Map(_redirects), rejected: new Set(_rejected) }) : null;
    _proposals.clear();
    review.clear();
    _redirects.clear();
    _namedBooks.clear();
    let full;
    try {
        full = await api(`/assistant/sessions/${encodeURIComponent(id)}`);
    } catch (e) {
        // a failed switch must not leave the write address on the new session under the old transcript
        if (_sessionId !== id) return;
        _drawnBefore = null;
        _messages = [];
        render();
        const body = document.getElementById('casBody');
        if (body) {
            body.innerHTML = `<div class="cas-empty"><i class="fa-solid fa-triangle-exclamation"></i>
                <p>Could not open this session.</p><p class="cas-dim">${esc(e.message)}</p></div>`;
        }
        return;
    }
    // Switched again while this was loading: the later pick owns the screen.
    if (_sessionId !== id) return;
    _messages = full.messages || [];
    // the session remembers who answered it; an id missing from the list keeps the current one
    if (full.profileId && _profiles.some(p => p.id === full.profileId)) { _profileId = full.profileId; void syncSight(); } // its sight too
    // recovery re-reads skip this paint: it flashes every proposal card as a skeleton
    if (!keepScroll) {
        // a session opened is an arrival: its end, followed, once it is read; a re-read in place keeps the reader where they are
        scrollPin('casBody').pin();
        render();
    }
    // verdicts judge the world as it is NOW, so fetched per open; a reply with none is marked known-empty; patch: false
    const refreshes = [];
    for (let i = 0; i < _messages.length; i++) {
        const m = _messages[i];
        if (m.role !== 'assistant') continue;
        if (m.extra?.proposals?.length) refreshes.push(refreshProposals(i, { patch: false }));
        else markKnownEmpty(_proposals, i, m);
    }
    // verdicts settle before the paint, so nothing shifts under the restored scroll
    if (refreshes.length) await Promise.allSettled(refreshes);
    if (_sessionId !== id) return;
    _drawnBefore = null;
    // a re-read in place leaves a Settings or Context view alone; the chat draws it on return
    if (keepScroll && _view !== 'chat') return;
    // the pin's own account, not the body's: a stream's live row, removed before this re-read, clamped the body
    render();
}

// another tab wrote this chat's sessions: re-read in place, unless a stream, review work or Settings holds it (then owed)
let _staleFromFeed = false;

async function patchSessionsFromFeed(records) {
    if (!open || !_chatId) return;
    const ours = (r) => r.chatId === _chatId || (r.ids || []).some(id => _sessions.some(s => s.id === id));
    if (records && !records.some(ours)) return;
    if (busy() || _editing !== null || _rejected.size || _openEdits.size || _edits.size || _redirects.size || _namedBooks.size || _view === 'settings') {
        _staleFromFeed = true;
        return;
    }
    _staleFromFeed = false;
    try {
        if (!records || records.some(r => r.op !== 'updated')) await loadSessions({ create: false, inPlace: true });
        else if (records.some(r => (r.ids || []).includes(_sessionId))) await openSession(_sessionId, { keepScroll: true });
    } catch (e) {
        console.warn('[Assistant] could not follow a change made elsewhere:', e.message);
    }
}

// a hold ended: run the owed re-read, checking every other hold first, before the next seq-addressed write
function followOwed() {
    if (_staleFromFeed) void patchSessionsFromFeed(null);
}

async function refreshProposals(seq, { patch = true } = {}) {
    // Captured: a slow response must not paint verdicts across a session switch (the
    // new transcript can legitimately hold the same seq).
    const sid = _sessionId;
    if (!sid) return;
    try {
        const data = await api(`/assistant/sessions/${encodeURIComponent(sid)}/proposals/${seq}`);
        if (_sessionId !== sid) return;
        _proposals.set(seq, { proposals: data.proposals || [], errors: data.errors || [] });
    } catch (e) {
        console.error('[Assistant] Could not read the proposals:', e.message);
        if (_sessionId !== sid) return;
        _proposals.set(seq, { failed: true });
    }
    if (!patch) return;
    const host = document.querySelector(`#casBody .cas-msg[data-seq="${seq}"]`);
    if (!host) return;
    placeProposals(host, proposalsHtml(seq));
    host.parentElement?.querySelectorAll(`.cas-props[data-seq="${seq}"] select`).forEach(s => CoreAPI.initCustomSelect(s));
}

function findProposal(seq, id) {
    return (_proposals.get(seq)?.proposals || []).find(x => x.id === id) || null;
}


// a creates-the-book member re-renders as one (or the per-entry banner returns); the selects get their chrome back
function repaintProp(seq, id, { carryPick = true } = {}) {
    const p = findProposal(seq, id);
    if (!p) return;
    repaintReviewCard(seq, id, (card) => proposalCardHtml(p, { inGroup: !!card.closest('.cas-prop-group'), seq }), {
        carryPick, scope: '#casBody ', after: (fresh) => fresh.querySelectorAll('select').forEach(s => CoreAPI.initCustomSelect(s)),
    });
}

function toggleDiff(seq, id) {
    if (!id) return;
    const pk = propKey(seq, id);
    if (_openDiffs.has(pk)) _openDiffs.delete(pk);
    else _openDiffs.add(pk);
    repaintProp(seq, id);
}

async function loadProfiles() {
    const s = await CoreAPI.getLlmSettings();
    _profiles = s.profiles || [];
    _profilesNote = s.error ? 'Could not read the connections'
        : (!_profiles.length ? 'No connections yet: add one in Settings > AI' : '');
    const saved = CoreAPI.getSetting('assistantProfileId');
    _profileId = (saved && _profiles.some(p => p.id === saved)) ? saved : (_profiles[0]?.id || null);
}

// ========================================
// SENDING
// ========================================

function setBusy(on) {
    _busy = on;
    document.getElementById('casSend')?.classList.toggle('hidden', on);
    document.getElementById('casStop')?.classList.toggle('hidden', !on);
    const input = document.getElementById('casInput');
    if (input) input.disabled = on;
    // the opener says a reply is on its way while the panel is closed
    document.getElementById('chatConvAssistant')?.classList.toggle('is-working', on);
    if (!on) followOwed();
}

/** Mint the session on the reader's first line when the chat has none, never on a read: the feed's empty state leaves no litter. */
async function ensureSession() {
    if (_sessionId) return _sessionId;
    const chatId = _chatId;
    const created = await api('/assistant/sessions', 'POST', { chatId });
    // the subject moved on, or a session arrived meanwhile: this one isnt the screen's
    if (_chatId !== chatId || _sessionId) return _sessionId;
    _sessions = [created, ..._sessions];
    _sessionId = created.id;
    _messages = [];
    return created.id;
}

async function send() {
    const input = document.getElementById('casInput');
    const text = String(input?.value || '').trim();
    if ((!text && !_tray.items.length) || busy()) return;
    if (!_sessionId && !_sessions.length && _chatId) {
        _posting = true;
        try {
            await ensureSession();
        } catch (e) {
            CoreAPI.showToast(`Could not start a session: ${e.message}`, 'error');
            return;
        } finally {
            _posting = false;
        }
    }
    // The refusal gets a voice: a silent return here is indistinguishable from a broken
    // send button, and the guard's console.warn is not a user surface.
    if (!ownsSession()) {
        CoreAPI.showToast('The assistant is not ready for this chat yet. Close and reopen the panel.', 'error');
        return;
    }
    return askAndGenerate(text, { fromInput: true, pictures: _tray.items });
}

/** assistant.compose: text into the panel's box; false when held: shut, no chat, an edit open, or a reply on its way. */
function composeText(text, mode = 'replace') {
    const input = document.getElementById('casInput');
    if (!open || !_chatId || _view !== 'chat' || _editing !== null || !input || busy()) return false;
    composePanelText(input, text, mode, _fitInput);
    return true;
}

/** assistant.send: the text sent through Send's own path; false when the box is held, the text is blank, or the line was not stored. */
async function sendText(text) {
    if (!text.trim() || !composeText(text, 'replace')) return false;
    return (await send()) === true;
}

// the reader's turn and its reply land in the session captured before the POST; _posting holds every busy gate meanwhile
async function askAndGenerate(ask, { fromInput = false, pictures = [], retry = null } = {}) {
    if (busy() || !ownsSession()) return;
    const sid = _sessionId;
    let stored;
    _posting = true;
    const shown = pictures.length ? _tray.take() : [];
    try {
        stored = await api(`/assistant/sessions/${encodeURIComponent(sid)}/messages`, 'POST', {
            role: 'user', content: ask, ...(shown.length ? { pictures: shown.map(p => ({ kind: p.kind, id: p.id })) } : {}), ...(retry ? { retry } : {}),
        });
    } catch (e) {
        if (_sessionId === sid) _tray.giveBack(shown);
        _posting = false;
        // a reply changed since it was shown: re-read by the feed's rule, owed while review work is in hand
        if (retry && (e.status === 404 || e.status === 409) && _sessionId === sid) _staleFromFeed = true;
        CoreAPI.showToast(`Could not ${fromInput ? 'send' : 'ask'}: ${e.message}`, 'error');
        followOwed();
        return;
    }
    _posting = false;
    // stored either way: a session switched meanwhile asks for no reply
    if (_sessionId !== sid) { followOwed(); return true; }
    _messages.push(stored.message);
    if (fromInput) {
        const input = document.getElementById('casInput');
        if (input) { input.value = ''; _fitInput(); }
    }
    render();
    await generate(sid);
    return true;
}

// ========================================
// PICTURES
// ========================================

// the answering connection's sight, as the conversation's paperclip reads it
async function syncSight() {
    const profileId = _profileId;
    const sees = await connectionSight(_profiles.find(p => p.id === profileId) || null);
    if (_profileId !== profileId) return;
    _sees = sees;
    paintAttach(document.getElementById('casAttach'), _sees);
    if (_sees !== true && _pick) closeGalleryPick();
}

// a connection written anywhere reads again while the panel is open; a session's own connection stays the one that answers
async function followConnections() {
    if (!open) return;
    const answering = _profileId;
    await loadProfiles();
    if (answering && _profiles.some(p => p.id === answering)) _profileId = answering;
    await syncSight();
}

/** Pictures from the reader's device into the chat's gallery, held for the next ask; a chat left mid-upload holds nothing over. */
async function attachFiles(files) {
    const chatId = _chatId;
    if (!chatId || _sees !== true) return;
    await attachToChat(_tray, chatId, files, () => _chatId === chatId);
}

function openAttachMenu(e) {
    if (_sees !== true) return void CoreAPI.showToast(SIGHT_HINT, 'info', undefined, { group: 'attach-sight' });
    const btn = e.target.closest('[data-cas-act]');
    const r = btn.getBoundingClientRect();
    const name = _char?.name || 'The character';
    CoreAPI.getModule('context-menu')?.showItems?.(e, [
        { icon: 'fa-solid fa-upload', label: 'Pictures from this device', action: () => document.getElementById('casAttachInput')?.click() },
        { icon: 'fa-solid fa-user', label: `${name}'s portrait`, disabled: !_char?.id, action: () => _tray.add({ kind: 'avatar', id: _char.id, name: `${name}.png` }) },
        { icon: 'fa-solid fa-images', label: `${name}'s gallery`, disabled: !_char?.id, action: () => void openGalleryPick() },
    ], { x: r.left, y: r.top });
}

// the character's gallery as a shelf over the composer: each tile a tap into or out of the tray, by reference
let _pick = null; // { charId, items (null while read), error } while the shelf is open

async function openGalleryPick() {
    const char = _char;
    if (!char?.id || _sees !== true) return;
    const pick = { charId: char.id, items: null, error: null };
    _pick = pick;
    renderGalleryPick();
    try {
        const info = await CoreAPI.getCharacterGalleryInfo(char);
        pick.items = (info?.items || []).filter(i => i.mediaId != null && CoreAPI.galleryKindOf(i) === 'image');
    } catch (e) {
        pick.error = e.message;
    }
    // closed, or another character's shelf opened, while the gallery was read
    if (_pick === pick) renderGalleryPick();
}

function closeGalleryPick() {
    _pick = null;
    renderGalleryPick();
}

const pickedMedia = () => new Set(_tray.items.filter(p => p.kind === 'media').map(p => String(p.id)));
const pickedText = (n) => (n ? `${n} picked` : '');

function renderGalleryPick() {
    const shelf = document.getElementById('casPick');
    if (!shelf) return;
    shelf.hidden = !_pick;
    if (!_pick) { shelf.innerHTML = ''; return; }
    const name = esc(_char?.name || 'The character');
    const picked = pickedMedia();
    const body = _pick.error
        ? `<div class="cl-cwin-empty is-error"><i class="fa-solid fa-triangle-exclamation"></i><p>Could not read ${name}'s gallery.</p><p class="cl-cwin-dim">${esc(_pick.error)}</p></div>`
        : _pick.items === null
            ? `<div class="cl-cwin-empty"><i class="fa-solid fa-spinner fa-spin"></i><p>Reading ${name}'s gallery...</p></div>`
            : !_pick.items.length
                ? `<div class="cl-cwin-empty"><i class="fa-solid fa-images"></i><p>No pictures in ${name}'s gallery.</p></div>`
                : `<div class="cl-cwin-tiles cas-pick-grid">${_pick.items.map((i) => {
                    const on = picked.has(String(i.mediaId));
                    return `<button type="button" class="cl-cwin-tile cas-pick-tile${on ? ' is-active' : ''}" data-cas-act="pick-toggle" data-media-id="${esc(i.mediaId)}" aria-pressed="${on}" title="${esc(i.name)}">
                        <img src="${esc(CoreAPI.thumbUrl('media', i.mediaId, 192))}" alt="${esc(i.name)}" loading="lazy" decoding="async">
                        <i class="fa-solid fa-check cas-pick-check" aria-hidden="true"></i>
                    </button>`;
                }).join('')}</div>`;
    shelf.innerHTML = `<div class="cas-pick-head">
            <span class="cas-pick-title"><i class="fa-solid fa-images"></i>${name}'s gallery</span>
            <span class="cas-pick-count" id="casPickCount">${pickedText(picked.size)}</span>
            <button type="button" class="cl-cwin-btn-text is-primary" data-cas-act="pick-done">Done</button>
        </div>
        <div class="cas-pick-body">${body}</div>`;
}

// the tray moved (a tap, a remove, a send): the tiles mark what waits, in place, so the shelf keeps its scroll
function syncPickMarks() {
    const shelf = document.getElementById('casPick');
    if (!_pick || !shelf) return;
    const picked = pickedMedia();
    shelf.querySelectorAll('[data-media-id]').forEach((t) => {
        const on = picked.has(t.dataset.mediaId);
        t.classList.toggle('is-active', on);
        t.setAttribute('aria-pressed', String(on));
    });
    const count = document.getElementById('casPickCount');
    if (count) count.textContent = pickedText(picked.size);
}

function togglePick(mediaId) {
    const item = _pick?.items?.find(i => String(i.mediaId) === String(mediaId));
    if (!item || _sees !== true) return;
    const at = _tray.items.findIndex(p => p.kind === 'media' && String(p.id) === String(item.mediaId));
    if (at !== -1) _tray.removeAt(at);
    else _tray.add({ kind: 'media', id: item.mediaId, name: item.name });
}

/** The assistant's own generation overrides, folded over the profile's params server-side; only set values are named. */
function genOverrides() {
    const p = {};
    const effort = String(CoreAPI.getSetting('assistantReasoningEffort') || '');
    if (effort) p.reasoning = { effort };
    const cap = Number(CoreAPI.getSetting('assistantMaxReply'));
    if (Number.isFinite(cap) && cap > 0) p.maxTokens = cap;
    const t = CoreAPI.getSetting('assistantTemperature');
    if (t !== '' && t != null && Number.isFinite(Number(t))) p.temperature = Number(t);
    return Object.keys(p).length ? p : undefined;
}

async function generate(sid = _sessionId) {
    // captured once (or handed in): every completion path checks the LIVE _sessionId, so a switch makes the rest a no-op
    if (!sid || _sessionId !== sid || !ownsSession()) return;
    // the server reads the engine switches and turn count to build the request, and those writes are debounced
    await CoreAPI.flushSettings();
    if (_sessionId !== sid) return;
    setBusy(true);
    _abort = new AbortController();

    // the placeholder is NOT in _messages (the stored row arrives on done); token painting is opt-in here
    const live_ = assistantStreams();
    _openStream = { painting: live_ };
    const body = document.getElementById('casBody');
    body?.insertAdjacentHTML('beforeend', casStreamingHtml(live_));
    scrollPin('casBody').pin();

    const t0 = Date.now();
    const liveTimer = setInterval(() => {
        const el = document.getElementById('casLiveStatus');
        if (el) el.textContent = `${acc ? 'writing' : 'thinking'} · ${Math.round((Date.now() - t0) / 1000)}s`;
    }, 500);

    let acc = '';
    let sawDone = false;
    const paint = () => {
        // Resolved per paint, never captured: a mid-stream render() replaces the
        // placeholder node, and painting into the detached one showed nothing.
        const live = document.querySelector('#casStreaming .cas-msg-body');
        if (!live) return;
        paintPanelReply(live, 'assistant', (opts) => renderText(stripBlocks(acc), opts));
        // the reader's own scroll toward older text lets go; a finger on the body holds it
        scrollPin('casBody').follow();
    };
    // the conversation's cadence, nothing painted out of sight; no painter at all when painting is off
    const painter = live_ ? createLivePainter({
        paint,
        held: () => !open || document.hidden || !document.documentElement.classList.contains('cl-chat-open'),
    }) : null;
    _livePainter = painter;

    try {
        const profileId = _profileId || null;
        await CoreAPI.streamAssistantGeneration(sid, { profileId, params: genOverrides(), signal: _abort.signal }, (ev) => {
            if (_sessionId !== sid) return;
            if (typeof ev.text === 'string') {
                acc += ev.text;
                painter?.mark();
            }
            // an intermediate stored turn (a cl-read and its answer): the placeholder paints the follow-up from a clean slate
            if (ev.row?.message) {
                _messages.push(ev.row.message);
                acc = '';
            }
            if (ev.done?.message) {
                sawDone = true;
                _messages.push(ev.done.message);
            }
        });
        // closed before the settle's render, or it restores the placeholder for the whole proposal judging
        _openStream = null;
        // the live row goes, and the body clamps: a reader away keeps their place for the redraw
        scrollPin('casBody').keep();
        const reader = closePanelStream('casStreaming', painter);
        if (_sessionId !== sid) return;
        // a stream that just STOPS (no done, no error: a proxy idle-cut) is a failure; re-read, only the server knows what was stored
        if (acc && !sawDone) {
            CoreAPI.showToast('The connection dropped before the reply finished.', 'error');
            await openSession(sid, { keepScroll: true });
            return;
        }
        const last = _messages.length - 1;
        markKnownEmpty(_proposals, last, _messages[last]);
        // a Settings or Context view the reader is in stays as it is (an open sheet, their typing); the chat draws it on return
        if (_view === 'chat') render();
        carryPanelReply('casBody', last, reader);
        if (_messages[last]?.extra?.proposals?.length) await refreshProposals(last);
    } catch (e) {
        _openStream = null;
        scrollPin('casBody').keep();
        document.getElementById('casStreaming')?.remove();
        // the subject moved on: re-reading or toasting about this session is noise about a chat not shown
        if (_sessionId !== sid) return;
        if (!e.isCancelled) CoreAPI.showToast(`The assistant could not answer: ${e.message}`, 'error');
        // A stop or a failure may still have stored a partial server-side, so the
        // transcript is re-read rather than guessed at.
        await openSession(sid, { keepScroll: true });
    } finally {
        clearInterval(liveTimer);
        painter?.stop();
        if (_livePainter === painter) _livePainter = null;
        setBusy(false);
        _abort = null;
    }
}

/** Ask again from a turn: an assistant turn drops itself and what follows, a user turn what follows (nothing, if last). */
async function retryFrom(seq) {
    if (busy() || !ownsSession()) return;
    const from = _messages[seq]?.role === 'assistant' ? seq : seq + 1;
    const dropping = Math.max(0, _messages.length - from);
    // read now: the transcript may be re-read while the confirm is open
    const seen = shownAt(from);
    if (dropping > 0) {
        const ok = await CoreAPI.showConfirm({
            title: 'Ask again',
            message: dropping === 1
                ? 'This drops that reply and asks again.'
                : `This drops ${dropping} messages from here on, then asks again.`,
            confirmLabel: 'Ask Again',
        });
        if (!ok) return;
    }
    // the drop and the reply belong to one session, held from a switch or a re-read between them
    const sid = _sessionId;
    try {
        if (dropping > 0) {
            _posting = true;
            try {
                await api(`/assistant/sessions/${encodeURIComponent(sid)}/messages/${from}?${seen}`, 'DELETE');
                // the chat moved on while the drop was out: the session it left is not reopened
                if (_sessionId !== sid) return;
                await openSession(sid);
            } finally {
                _posting = false;
            }
        }
        await generate(sid);
    } catch (e) {
        // the transcript changed under the reader: shown as it is now
        if ((e.status === 404 || e.status === 409) && _sessionId === sid) await openSession(sid, { keepScroll: true }).catch(() => { /* the toast below says what failed */ });
        CoreAPI.showToast(`Could not retry: ${e.message}`, 'error');
        followOwed();
    }
}

// ========================================
// APPLYING
// ========================================

async function applySelected(seq) {
    if (!ownsSession() || refuseWhileBusy()) return;
    const host = document.querySelector(`#casBody .cas-props[data-seq="${seq}"]`);
    const ids = [...(host?.querySelectorAll('.cas-prop-pick:checked') || [])]
        .map(cb => cb.closest('.cas-prop')?.dataset.propId).filter(Boolean);
    if (!ids.length) { CoreAPI.showToast('Nothing selected', 'info'); return; }
    // what the reader is looking at now: the screen may read again while the confirm is open
    const asShown = shownForApply(seq, ids);

    const picked = asShown.picked;
    const reach = [
        picked.some(p => p.reach?.kind === 'card') ? 'the character\'s card, which every chat with them reads (saved to Version History first)' : '',
        picked.some(p => p.reach?.kind === 'persona') ? 'the persona, in every chat that uses it' : '',
    ].filter(Boolean);
    const ok = await CoreAPI.showConfirm({
        title: 'Apply changes',
        message: `${ids.length} change${ids.length === 1 ? '' : 's'} will be written.`,
        ...(reach.length ? { content: [{ type: 'note', text: `This reaches beyond this chat: ${reach.join('; and ')}.` }] } : {}),
        confirmLabel: 'Apply',
    });
    if (!ok) return;
    await runApply(seq, ids, asShown);
}

// One item, one click, no confirm. The confirm guards the
// BULK verb, where a stray click writes everything; here the click names exactly one thing.
async function applyOne(seq, id) {
    if (!ownsSession() || !id || refuseWhileBusy()) return;
    await runApply(seq, [id]);
}

// "New book": the apply creates and links it, so no server surface; _namedBooks offers it to every other create
async function pickNewBook(seq, id) {
    const name = await CoreAPI.showConfirm({
        title: 'New lorebook',
        message: 'Name the book this entry should be created in. It is created and linked to the character when you apply.',
        confirmLabel: 'Use This Book',
        input: { placeholder: 'Book name' },
    });
    const pk = propKey(seq, id);
    const trimmed = typeof name === 'string' ? name.trim() : '';
    if (!trimmed) {
        // A cancel repaints too: the select is sitting on the sentinel and has to snap back.
        repaintProp(seq, id);
        return;
    }
    _namedBooks.add(trimmed);
    if (trimmed === findProposal(seq, id)?.change?.world) _redirects.delete(pk);
    else _redirects.set(pk, trimmed);

    // The rest of this reply's pending creates: ready, not set aside, not this one.
    const others = (_proposals.get(seq)?.proposals || []).filter(p =>
        p.id !== id && p.engine === 'lore' && p.change?.op === 'create'
        && p.status === 'ready' && !_rejected.has(propKey(seq, p.id)));
    if (others.length) {
        const all = await CoreAPI.showConfirm({
            title: 'Same book for the rest?',
            message: `This reply proposes ${others.length} more new ${others.length === 1 ? 'entry' : 'entries'}. Send ${others.length === 1 ? 'it' : 'them'} to "${trimmed}" too?`,
            confirmLabel: 'All of Them',
            cancelLabel: 'Just This One',
        });
        if (all === true) {
            for (const p of others) {
                if (trimmed === p.change?.world) _redirects.delete(propKey(seq, p.id));
                else _redirects.set(propKey(seq, p.id), trimmed);
                repaintProp(seq, p.id);
            }
        }
    }
    repaintProp(seq, id);
}

// what the cards on screen hold: the panel's own state, or what was drawn before a re-read in place that has not repainted
function drawnNow() {
    return _drawnBefore?.id === _sessionId ? _drawnBefore : { proposals: _proposals, messages: _messages, edits: _edits, redirects: _redirects, rejected: _rejected };
}

// what the cards show at the press: the reply's stamp, each change, and the touch-ups and books chosen on them
function shownForApply(seq, ids) {
    const drawn = drawnNow();
    const cards = drawn.proposals.get(seq)?.proposals || [];
    const picked = ids.map(id => cards.find(x => x.id === id) || null);
    // The reviewer's touch-ups ride the call and never touch the stored proposal.
    const overrides = {};
    ids.forEach((id, i) => {
        // The stores key by seq + id; the wire keys by the raw id, unique within this seq.
        const o = {};
        if (drawn.edits.has(propKey(seq, id))) o[editKeyOf(picked[i])] = drawn.edits.get(propKey(seq, id));
        if (drawn.redirects.has(propKey(seq, id))) o.world = drawn.redirects.get(propKey(seq, id));
        if (Object.keys(o).length) overrides[id] = o;
    });
    return { at: drawn.messages[seq]?.at, shown: picked.map(p => p?.change ?? null), overrides, picked: picked.filter(Boolean) };
}

async function runApply(seq, ids, { at, shown, overrides } = shownForApply(seq, ids)) {
    try {
        const out = await api(`/assistant/sessions/${encodeURIComponent(_sessionId)}/apply`, 'POST',
            { seq, ids, ...(Number.isInteger(at) ? { at } : {}), shown, ...(Object.keys(overrides).length ? { overrides } : {}) });
        const applied = out.results.filter(r => r.status === 'applied').length;
        const refused = out.results.length - applied;
        // an applied card's touch-up and destination are spent; kept, they would hold every re-read as work in hand
        for (const r of out.results) if (r.status === 'applied') for (const store of [_edits, _openEdits, _redirects]) store.delete(propKey(seq, r.id));
        if (applied) CoreAPI.showToast(`Applied ${applied} change${applied === 1 ? '' : 's'}${refused ? `, refused ${refused}` : ''}`, refused ? 'warning' : 'success');
        else CoreAPI.showToast('Nothing was applied', 'warning');

        // the write was the server's, so tell every open surface: lore edits reach the panels, a message edit the conversation
        for (const world of out.touched.worlds || []) CoreAPI.notifyWorldsChanged(world, 'assistant');
        if (out.touched.chat || out.touched.chatNotes) {
            document.dispatchEvent(new CustomEvent('cl-assistant-edited-chat', { detail: { chatId: _chatId, messages: !!out.touched.chat, notes: !!out.touched.chatNotes } }));
        }
        if (out.touched.card) CoreAPI.notifyCharacterChanged(out.touched.card);
        // a new book is also a new LINK on the character, so the character's lore surfaces are stale too
        if (out.results.some(r => r.result?.createdBook) && _char?.id) {
            CoreAPI.notifyCharacterChanged(_char.id);
        }

        await rejudgeProposals(seq);
        // The strip counts entries and messages that an apply just changed.
        void refreshContext();
    } catch (e) {
        // the reply went or changed since it was shown: read it again by the feed's rule, owed while review work is in hand
        if (e.status === 404 || e.status === 409) { _staleFromFeed = true; followOwed(); }
        CoreAPI.showToast(`Could not apply: ${e.message}`, 'error');
    }
}

// an apply moves what EVERY block judged: re-judge each block with a live card; the acted one always refreshes
async function rejudgeProposals(actedSeq) {
    const jobs = [];
    for (let i = 0; i < _messages.length; i++) {
        const m = _messages[i];
        if (m.role !== 'assistant' || !m.extra?.proposals?.length) continue;
        const st = _proposals.get(i);
        const terminal = st && !st.failed && st.proposals.length && st.proposals.every(p => p.status === 'applied');
        if (i !== actedSeq && terminal) continue;
        jobs.push(refreshProposals(i, { patch: true }));
    }
    await Promise.allSettled(jobs);
}

// ========================================
// SESSIONS MENU
// ========================================

// The same gate the send family carries: mid-stream, a session verb or an apply moves the
// ground the running commit is about to land on.
function refuseWhileBusy() {
    if (!busy()) return false;
    CoreAPI.showToast('Wait for the reply to finish, or stop it first', 'info');
    return true;
}

async function renameSession() {
    if (refuseWhileBusy() || !_sessionId) return;
    const current = _sessions.find(s => s.id === _sessionId);
    // showConfirm's input mode IS the prompt in this codebase; it answers with the string.
    const name = await CoreAPI.showConfirm({
        title: 'Rename session',
        confirmLabel: 'Rename',
        input: { value: current?.name || '', placeholder: 'Session name' },
    });
    if (typeof name !== 'string' || !name.trim() || name === current?.name) return;
    try {
        await api(`/assistant/sessions/${encodeURIComponent(_sessionId)}`, 'PATCH', { name: name.trim() });
        await loadSessions({ pick: _sessionId, inPlace: true });
    } catch (e) { CoreAPI.showToast(`Could not rename: ${e.message}`, 'error'); }
}

async function deleteSession() {
    if (refuseWhileBusy() || !_sessionId) return;
    const ok = await CoreAPI.showConfirm({
        title: 'Delete session',
        message: 'This removes the conversation with the assistant. Your chat and lorebooks are untouched.',
        confirmLabel: 'Delete',
        danger: true,
    });
    if (!ok) return;
    try {
        await api(`/assistant/sessions/${encodeURIComponent(_sessionId)}`, 'DELETE');
        _sessionId = null;
        await loadSessions();
    } catch (e) { CoreAPI.showToast(`Could not delete: ${e.message}`, 'error'); }
}

async function newSession() {
    if (!_chatId || refuseWhileBusy()) return;
    try {
        const created = await api('/assistant/sessions', 'POST', { chatId: _chatId });
        await loadSessions({ pick: created.id });
    } catch (e) { CoreAPI.showToast(`Could not start a session: ${e.message}`, 'error'); }
}

// ========================================
// LIFECYCLE
// ========================================

function injectPanel() {
    if (injected) return;
    const host = document.getElementById('chatsConversation');
    if (!host) return;
    injected = true;
    host.insertAdjacentHTML('beforeend', buildHTML());

    const sheet = document.querySelector('.cas-sheet');
    mountChatWindow(sheet, {
        key: 'chatAssistPanel',
        close: closePanel,
        min: { w: 22, h: 30 },
    });

    document.getElementById('chatAssistantPanel')?.addEventListener('click', (e) => {
        const off = e.target.closest('[data-tray-remove]');
        if (off) return _tray.removeAt(Number(off.dataset.trayRemove));
        const btn = e.target.closest('[data-cas-act]');
        if (!btn) return;
        switch (btn.dataset.casAct) {
            case 'close': return closePanel();
            case 'send': return void send();
            case 'attach': return openAttachMenu(e);
            case 'pick-toggle': return togglePick(btn.dataset.mediaId);
            case 'pick-done': return closeGalleryPick();
            case 'picture': return openPictures(_messages[Number(btn.dataset.seq)]?.extra?.pictures, btn.dataset.index, 'Pictures');
            case 'stop': return _abort?.abort();
            case 'new-session': return void newSession();
            case 'rename-session': return void renameSession();
            case 'delete-session': return void deleteSession();
            case 'context-view': _view = _view === 'context' ? 'chat' : 'context'; return render();
            case 'settings': return toggleSettings();
            case 'load-default': return void loadDefaultPrompt();
            case 'clear-prompt': return clearPrompt();
            case 'pick-personality': return void changePersonality(true);
            case 'clear-personality': return void changePersonality(false);
            case 'retry-proposals': return void refreshProposals(Number(btn.dataset.seq));
            case 'fix-block': return void fixBlock(Number(btn.dataset.seq));
            case 'retry-one': return void retryProposals(Number(btn.closest('.cas-props')?.dataset.seq), [btn.dataset.propId]);
            case 'retry-all': return void retryProposals(Number(btn.dataset.seq), null);
            case 'apply': return void applySelected(Number(btn.dataset.seq));
            case 'apply-one': return void applyOne(Number(btn.closest('.cas-props')?.dataset.seq), btn.dataset.propId);
            case 'reject-one': {
                const seq = Number(btn.closest('.cas-props')?.dataset.seq);
                _rejected.add(propKey(seq, btn.dataset.propId));
                repaintProp(seq, btn.dataset.propId, { carryPick: false });
                return syncPropsChrome(seq);
            }
            case 'restore-one': {
                const seq = Number(btn.closest('.cas-props')?.dataset.seq);
                _rejected.delete(propKey(seq, btn.dataset.propId));
                repaintProp(seq, btn.dataset.propId, { carryPick: false });
                syncPropsChrome(seq);
                return followOwed();
            }
            case 'edit-prop': {
                const seq = Number(btn.closest('.cas-props')?.dataset.seq);
                const pk = propKey(seq, btn.dataset.propId);
                if (_openEdits.has(pk)) _openEdits.delete(pk); else _openEdits.add(pk);
                repaintProp(seq, btn.dataset.propId);
                return followOwed();
            }
            case 'retry': return void retryFrom(Number(btn.dataset.seq));
            case 'copy': return void copyReply(Number(btn.dataset.seq));
            case 'edit': return beginEdit(Number(btn.dataset.seq));
            case 'edit-cancel': return cancelEdit();
            case 'edit-save': return void saveEdit(Number(btn.dataset.seq));
            case 'delete': return void deleteOne(Number(btn.dataset.seq));
            case 'starter': return useStarter(btn.dataset.text);
            case 'toggle-prompts': return togglePromptChips();
            case 'use-prompt': return usePrompt(btn.dataset.promptId);
            // add, delete and reorder re-render the settings view (no transcript on screen there)
            case 'prompt-add': if (prompts.add()) { render(); renderPromptChips(); } return undefined;
            case 'prompt-delete': if (prompts.remove(btn.dataset.promptId)) { render(); renderPromptChips(); } return undefined;
            case 'prompt-up': if (prompts.move(btn.dataset.promptId, -1)) { render(); renderPromptChips(); } return undefined;
            case 'prompt-down': if (prompts.move(btn.dataset.promptId, 1)) { render(); renderPromptChips(); } return undefined;
            case 'retry-prompts': return void prompts.load().then(() => { render(); renderPromptChips(); });
            case 'nudge': return void nudgeForProposal(Number(btn.dataset.seq));
            case 'toggle-diff': return toggleDiff(Number(btn.closest('.cas-props')?.dataset.seq), btn.dataset.propId);
            default: return undefined;
        }
    });

    // delegated: the turns slider's view is rebuilt every render
    document.getElementById('chatAssistantPanel')?.addEventListener('input', (e) => {
        if (e.target.id !== 'casTurns') return;
        const out = document.getElementById('casTurnsOut');
        if (out) out.textContent = e.target.value;
    });
    document.getElementById('chatAssistantPanel')?.addEventListener('change', async (e) => {
        if (e.target.id !== 'casTurns') return;
        const n = parseInt(e.target.value, 10);
        if (!Number.isFinite(n) || n < 1) return;
        CoreAPI.setSetting('assistantChatTurns', n);
        // flush first: the server recomputes the range from the number (the engine switches' debounce trap)
        await CoreAPI.flushSettings();
        await refreshContext();
    });

    // one delegated listener for every settings control; change, not input, or the prompt box PATCHes per keystroke
    const panelEl = document.getElementById('chatAssistantPanel');
    panelEl?.addEventListener('change', async (e) => {
        const el = e.target.closest('[data-set]');
        if (!el) return;
        onSettingInput(el);
        // These are the same values the strip and the next request read from the server, so
        // the write goes out before anything asks about it.
        await CoreAPI.flushSettings();
        void refreshContext();
    });
    // a source's switch writes the one object every source shares, then reads the context back: the size is the server's
    panelEl?.addEventListener('change', async (e) => {
        const id = e.target.dataset?.source;
        if (!id) return;
        const stored = CoreAPI.getSetting('assistantContextSources');
        CoreAPI.setSetting('assistantContextSources', { ...(stored && typeof stored === 'object' ? stored : {}), [id]: e.target.checked });
        await CoreAPI.flushSettings();
        void refreshContext();
    });
    panelEl?.addEventListener('change', (e) => {
        if (e.target.id !== 'casPrompt') return;
        CoreAPI.setSetting('assistantSystemPrompt', e.target.value.trim());
    });
    // saved-prompt fields, delegated (the editor re-renders on add, delete, reorder); change, or every key queues a write
    panelEl?.addEventListener('change', (e) => {
        const field = e.target.dataset?.promptField;
        if (!field) return;
        const id = e.target.closest('.cas-qp-edit')?.dataset.promptId;
        // field edits repaint the chips only: the reader is typing in one of these boxes
        if (id && prompts.setField(id, field, e.target.value)) renderPromptChips();
    });

    const input = document.getElementById('casInput');
    _fitInput = wirePanelComposer({ box: input, send, picker: document.getElementById('casAttachInput'), drops: [panelEl], attach: attachFiles, blocked: () => _sees !== true });
    // delegated: the toolbar repaints wholesale, so a bound listener dies on the first repaint
    panelEl?.addEventListener('change', (e) => {
        if (e.target.id !== 'casSessionSel') return;
        // Mid-stream the selector snaps back rather than silently holding a value the
        // panel refused: the box must show the session actually on screen.
        if (busy()) {
            e.target.value = _sessionId || '';
            e.target._customSelect?.update?.();
            refuseWhileBusy();
            return;
        }
        if (e.target.value && e.target.value !== _sessionId) void openSession(e.target.value);
    });
    // The reviewer's touch-ups: matching the original clears the override, so "I put it
    // back" and "I never touched it" are the same state.
    const afterPress = createPressGuard(panelEl);
    panelEl?.addEventListener('change', (e) => {
        const seq = Number(e.target.closest?.('.cas-props')?.dataset.seq);
        const editId = e.target.dataset?.propEdit;
        if (editId) {
            const p = findProposal(seq, editId);
            const original = String(p?.change?.[editKeyOf(p)] ?? '');
            if (e.target.value === original) _edits.delete(propKey(seq, editId));
            else _edits.set(propKey(seq, editId), e.target.value);
            afterPress(() => repaintProp(seq, editId));
            return followOwed();
        }
        const destId = e.target.dataset?.propWorld;
        if (destId) {
            if (e.target.value === '__cas_new_book__') return void pickNewBook(seq, destId);
            const original = findProposal(seq, destId)?.change?.world;
            if (e.target.value === original) _redirects.delete(propKey(seq, destId));
            else _redirects.set(propKey(seq, destId), e.target.value);
            repaintProp(seq, destId);
            return followOwed();
        }
        return undefined;
    });
    // delegated: the select is re-created on every settings render
    panelEl?.addEventListener('change', (e) => {
        if (e.target.id !== 'casProfile') return;
        _profileId = e.target.value || null;
        void syncSight();
        CoreAPI.setSetting('assistantProfileId', e.target.value);
        if (_sessionId) void api(`/assistant/sessions/${encodeURIComponent(_sessionId)}`, 'PATCH', { profileId: e.target.value })
            .catch(() => { /* the setting still holds for the next send */ });
    });

    registerChatWindow('chatAssistantPanel', { close: closePanel, follow: followCharacter });
}

let _fitInput = () => {};

async function openPanel(ctx) {
    if (ctx?.chatId !== undefined) _chatId = ctx.chatId;
    if (ctx?.char !== undefined) _char = ctx.char;
    injectPanel();
    const panel = document.getElementById('chatAssistantPanel');
    if (!panel) return;
    openChatWindow(panel, { button: 'chatConvAssistant' });
    open = true;
    // after the panel shows, so the width is real: a wrapped placeholder would shear mid-line
    requestAnimationFrame(_fitInput);
    render();
    _livePainter?.flush();
    await loadProfiles();
    // a panel reopened on its Settings view draws the connections it just read
    if (_view === 'settings') render();
    void syncSight();
    // not awaited: context, prompts and persona are independent of the transcript
    void refreshContext();
    void prompts.load().then(renderPromptChips);
    void syncPromptPersona();
    try {
        // A run still streaming owns the transcript on screen: re-reading the session now
        // would paint the stored rows over the placeholder the run is filling.
        if (!busy()) await loadSessions();
    } catch (e) {
        const body = document.getElementById('casBody');
        if (body) {
            body.innerHTML = `<div class="cas-empty"><i class="fa-solid fa-triangle-exclamation"></i>
                <p>Could not load the assistant.</p><p class="cas-dim">${esc(e.message)}</p></div>`;
        }
    }
}

// closing isnt stopping: a reply keeps streaming hidden, the opener breathing; only Stop and a subject change abort
function closePanel() {
    const panel = document.getElementById('chatAssistantPanel');
    open = false;
    closeGalleryPick();
    closeChatWindow(panel, { button: 'chatConvAssistant' });
}

/** Whether a reply is streaming, panel open or not; the phone's Windows tile reads it. */
function isBusy() { return _busy; }

function togglePanel(ctx) {
    if (open) closePanel();
    else void openPanel(ctx);
}

// ========================================
// CONTEXT STRIP BEHAVIOUR
// ========================================

// Ambient, above the composer: never a claim, just what the session holds and what the next ask roughly costs
function paintStatus() {
    paintPanelStatus(document.getElementById('casStatus'), _messages.length, _context?.budget?.tokens);
}

/** Re-read what the assistant can see: on the chat, the turn count, an engine toggle, or an applied lore edit. */
async function refreshContext() {
    const ask = ++_contextAsk;
    if (!_chatId) { _context = null; return; }
    let next = null;
    try {
        next = await api(`/assistant/context?chatId=${encodeURIComponent(_chatId)}`);
    } catch (e) {
        // An honest unknown, not a fabricated empty: a strip claiming "no lorebooks"
        // because a fetch failed would be a lie the reader acts on.
        console.error('[Assistant] Could not read the context:', e.message);
    }
    // two quick switches race their reads; only the newest answer describes the settings now
    if (ask !== _contextAsk) return;
    _context = next;
    // under Settings only what reads the context repaints: the form's redraw took the focus and a phone's keyboard from the next field
    if (_view === 'settings') { paintStatus(); syncEngineNeeds(document.getElementById('casBody')); paintPersonality(document.getElementById('casBody'), PERSONALITY.key, _context?.personality); return; }
    render();
}

/** Ask for the same change again as an applicable block; a normal turn, so the model re-formats its own answer. */
async function nudgeForProposal(seq) {
    if (busy() || !ownsSession()) return;
    const engines = ENGINES.filter(e => CoreAPI.getSetting(e.key) === true).map(e => e.block).join(' or ');
    const ask = `Put that into ${engines} so I can apply it. Same change, no rewording, just the block.`;
    await askAndGenerate(ask);
}

// send the 'malformed block' ask for the reader and regenerate; the parser error already rides the app note
async function fixBlock(seq) {
    if (busy() || !ownsSession()) return;
    const state = _proposals.get(seq);
    const n = state?.errors?.length || 0;
    if (!n) return;
    const s = n > 1 ? 's' : '';
    const ask = `That edit block${s} did not parse and reached nothing. Re-issue the SAME change${s} as one valid block: keep every change flat, close each object before the next, no rewording.`;
    await askAndGenerate(ask);
}

// a Try again names the reply by its stamp; the server hands the model each change as written and judged now
async function retryProposals(seq, ids) {
    if (busy() || !ownsSession()) return;
    // the cards as drawn: a re-read in place empties the panel's own copy before it repaints
    const pick = retryChoice(drawnNow(), seq, ids, engineOn);
    if (!pick) return;
    await askAndGenerate(retryAskText(pick.chosen.map(p => ({ label: proposalLabel(p), status: statusTextOf(p) }))), { retry: pick.retry });
}

function useStarter(text) {
    const input = document.getElementById('casInput');
    if (!input) return;
    input.value = text;
    input.focus();
    void send();
}

// ========================================
// EDITING THE TRANSCRIPT
// ========================================

function beginEdit(seq) {
    // Same guard as retry and the nudge: transcript surgery mid-stream renumbers the seqs
    // the running generation is about to commit against.
    if (busy()) return;
    _editing = seq;
    render();
    const box = document.querySelector(`#casBody .cas-edit-box[data-seq="${seq}"]`);
    if (!box) return;
    // the conversation editor's contract: grows while typing, freeze keeps the measure from clamping the scroll
    const fitOpts = { freeze: box.closest('.cas-msg') };
    CoreAPI.fitTextarea(box, fitOpts);
    box.addEventListener('input', () => CoreAPI.fitTextarea(box, fitOpts));
    box.focus();
    box.setSelectionRange(box.value.length, box.value.length);
}

function cancelEdit() {
    _editing = null;
    // the redraw keeps the reader's place through the pin, or the end for one who follows
    render();
    followOwed();
}

async function saveEdit(seq) {
    if (busy() || !ownsSession()) return;
    const box = document.querySelector(`#casBody .cas-edit-box[data-seq="${seq}"]`);
    const text = String(box?.value ?? '');
    if (!text.trim()) { CoreAPI.showToast('A message cannot be empty', 'warning'); return; }
    try {
        await api(`/assistant/sessions/${encodeURIComponent(_sessionId)}/messages/${seq}?${shownAt(seq)}`, 'PATCH', { content: text });
        _editing = null;
        await openSession(_sessionId, { keepScroll: true });
        followOwed();
    } catch (e) {
        // a refused edit keeps its typing; leaving the editor reads the transcript as it is now
        if (e.status === 404 || e.status === 409) _staleFromFeed = true;
        CoreAPI.showToast(`Could not save the edit: ${e.message}`, 'error');
    }
}

/** Delete ONE turn; distinct from Ask again's truncate, so tidying a stray message keeps the rest. */
async function deleteOne(seq) {
    if (busy() || !ownsSession()) return;
    const preview = String(_messages[seq]?.content || '').slice(0, 140);
    // the turn the confirm shows: the transcript may be re-read while it is open
    const seen = shownAt(seq);
    const ok = await CoreAPI.showConfirm({
        title: 'Delete message',
        message: 'This removes just this message from the assistant conversation.',
        confirmLabel: 'Delete',
        danger: true,
        content: [{ type: 'note', text: preview }],
    });
    if (!ok) return;
    try {
        await api(`/assistant/sessions/${encodeURIComponent(_sessionId)}/messages/${seq}?mode=one&${seen}`, 'DELETE');
        await openSession(_sessionId, { keepScroll: true });
    } catch (e) {
        if (e.status === 404 || e.status === 409) await openSession(_sessionId, { keepScroll: true }).catch(() => { /* the toast below says what failed */ });
        CoreAPI.showToast(`Could not delete: ${e.message}`, 'error');
    }
}

function toggleSettings() {
    // leaving settings saves an edited prompt box (clicking straight back means keep it); an untouched one may hold what another tab replaced
    if (_view === 'settings') {
        const box = document.getElementById('casPrompt');
        if (box && box.value !== box.defaultValue) CoreAPI.setSetting('assistantSystemPrompt', box.value.trim());
    }
    _view = _view === 'settings' ? 'chat' : 'settings';
    render();
    // what other tabs wrote while the Settings view held the panel is read now
    if (_view === 'chat') followOwed();
}

/** Fill the box with the built-in prompt, fetched from the server rather than kept as a drifting copy. */
async function loadDefaultPrompt() {
    const box = document.getElementById('casPrompt');
    if (!box) return;
    try {
        if (!_defaultPrompt) _defaultPrompt = (await api('/assistant/defaults')).systemPrompt || '';
        box.value = _defaultPrompt;
        CoreAPI.setSetting('assistantSystemPrompt', _defaultPrompt);
        CoreAPI.showToast('Loaded the built-in prompt; edit it as you like', 'success');
    } catch (e) {
        CoreAPI.showToast(`Could not load the built-in prompt: ${e.message}`, 'error');
    }
}

function clearPrompt() {
    const box = document.getElementById('casPrompt');
    if (box) box.value = '';
    CoreAPI.setSetting('assistantSystemPrompt', '');
    CoreAPI.showToast('Back to the built-in prompt', 'info');
}

async function copyReply(seq) {
    const copied = await CoreAPI.copyTextToClipboard(_messages[seq]?.content || '');
    CoreAPI.showToast(copied ? 'Copied' : 'Could not copy', copied ? 'success' : 'error');
}

/** Point at another chat: sessions belong to ONE chat, so everything on screen is dropped. */
function setSubject(detail) {
    // a stream still running belongs to the chat being left: abort it, the run's session guard drops the rest
    _abort?.abort();
    _chatId = detail?.chatId || null;
    _char = detail?.char || null;
    _pick = null;
    renderGalleryPick();
    _tray.clear();
    _sessionId = null;
    _sessions = [];
    _messages = [];
    _proposals.clear();
    _openDiffs.clear();
    _rejected.clear();
    _openEdits.clear();
    _edits.clear();
    _redirects.clear();
    _namedBooks.clear();
    _context = null;
    _editing = null;
    // the persona is the left chat's (it would expand {{user}} wrongly); the prompts are per USER and stay
    _personaName = null;
    _personaPronouns = null;
    if (!open) return;
    render();
    if (_chatId) {
        // the honest failure state: an empty state over a failed load hides that every send no-ops (ownsSession)
        loadSessions().catch((e) => {
            const body = document.getElementById('casBody');
            if (body) {
                body.innerHTML = `<div class="cas-empty"><i class="fa-solid fa-triangle-exclamation"></i>
                    <p>Could not load the assistant.</p><p class="cas-dim">${esc(e.message)}</p></div>`;
            }
        });
        void refreshContext();
        void syncPromptPersona();
    }
}

// a character renamed elsewhere: the event names which, never what to, so re-read it from the cache
function followCharacter(detail) {
    if (!_char || detail?.charId !== _char.id) return;
    const fresh = CoreAPI.getCharacterById(_char.id);
    if (fresh) _char = fresh;
}

function init() {
    // The conversation moved to another chat, or left one. Listening rather than being
    // called keeps this right for every route into a conversation.
    document.addEventListener('cl-chat-changed', (e) => setSubject(e.detail?.chatId ? e.detail : null));
    document.addEventListener('visibilitychange', () => { if (!document.hidden) _livePainter?.flush(); });
    registerFeedPatcher('assistantSession', patchSessionsFromFeed);
    followPictureRemovals(_tray);
    followConnectionWrites(followConnections);
    // a redraw rebuilds an edit box and the Settings sheet from stored state, so it waits for the chat view at rest
    followBlocks(() => { if (open && _view === 'chat' && _editing === null && !busy()) render(); });
}

export { openPanel, closePanel, togglePanel, isBusy, composeText, sendText };
export default { init, openPanel, closePanel, togglePanel, isBusy, composeText, sendText };
