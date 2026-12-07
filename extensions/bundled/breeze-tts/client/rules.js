// SPDX-License-Identifier: MIT

// Who says what: a drawn message cut into pieces, each given a speaker, then into lines to read.

// quote marks that open a quotation, and the mark that closes it; single quotes double as apostrophes
const QUOTES = new Map([['"', '"'], ['“', '”'], ['«', '»'], ['「', '」'], ['『', '』']]);
const BLOCKS = new Set(['P', 'DIV', 'LI', 'UL', 'OL', 'BLOCKQUOTE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'TR', 'TABLE', 'SECTION', 'ARTICLE', 'HR', 'DETAILS', 'SUMMARY']);
const UNREAD = new Set(['SCRIPT', 'STYLE', 'PRE', 'CODE', 'BUTTON', 'SVG', 'IMG', 'VIDEO', 'AUDIO', 'SELECT', 'TEXTAREA', 'INPUT', 'TEMPLATE', 'NOSCRIPT', 'IFRAME']);
// a run that opens a block with a name and a colon, as script lines and inner-monologue labels do
const CAPITAL = "[\\p{Lu}\\p{Lt}\\p{Lo}][\\p{L}\\p{M}\\p{N}.'’-]*";
const CODE = '\\p{N}+\\p{L}[\\p{L}\\p{M}\\p{N}]*';
const WORD = "(?=[\\p{N}.'’-]*\\p{L})[\\p{L}\\p{N}][\\p{L}\\p{M}\\p{N}.'’-]*";
const PARTICLE = '(?:of|the|de|del|della|di|da|du|von|van|der|den|la|le|el|al|bin|ibn|son|daughter)';
const NAME = `(?:${CAPITAL}|${CODE})(?: (?:${CAPITAL}|${CODE}|${PARTICLE}|\\p{N}+)){1,7}|${WORD}`;
const LABEL = new RegExp(`^(\\s*)(\\{\\{\\s*(?:char|user)\\s*\\}\\}|${NAME})\\s*:(?=\\s|$)\\s*`, 'u');
// a label written as the macro itself, as a reply can show it
const CHAR_MACRO = /^\{\{\s*char\s*\}\}$/i;
const NAMED = {
    red: '#ff0000', green: '#008000', blue: '#0000ff', yellow: '#ffff00', orange: '#ffa500', purple: '#800080', pink: '#ffc0cb',
    brown: '#a52a2a', gold: '#ffd700', white: '#ffffff', black: '#000000', gray: '#808080', grey: '#808080', cyan: '#00ffff',
    magenta: '#ff00ff', violet: '#ee82ee', teal: '#008080', crimson: '#dc143c', goldenrod: '#daa520', darkgoldenrod: '#b8860b',
};

const COLOR_TOLERANCE = 40;
/** The colour a new colour condition starts at. */
export const DEFAULT_COLOR = '#b8860b';

/** A colour as #rrggbb, or null: hex, rgb() or rgba(), or a common name. */
export function colorOf(value) {
    const v = String(value || '').trim().toLowerCase();
    if (!v) return null;
    if (NAMED[v]) return NAMED[v];
    let m = v.match(/^#([0-9a-f]{3})$/);
    if (m) return `#${m[1].split('').map(c => c + c).join('')}`;
    m = v.match(/^#([0-9a-f]{6})(?:[0-9a-f]{2})?$/);
    if (m) return `#${m[1]}`;
    m = v.match(/^rgba?\(\s*(\d{1,3})[\s,]+(\d{1,3})[\s,]+(\d{1,3})/);
    if (m) return `#${[m[1], m[2], m[3]].map(n => Math.min(255, Number(n)).toString(16).padStart(2, '0')).join('')}`;
    return null;
}

const rgb = (hex) => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
const colorDistance = (a, b) => Math.hypot(...rgb(a).map((v, i) => v - rgb(b)[i]));

// the colour an element sets itself: a font colour or an inline style's
const ownColor = (el) => colorOf(el.getAttribute?.('color')) || colorOf((String(el.getAttribute?.('style') || '').match(/(?:^|;)\s*color\s*:\s*([^;]+)/i) || [])[1]);

/**
 * The message's text in reading order, each piece with what it looks like.
 * @returns {Array<{ text: string, color: string|null, italic: boolean, bold: boolean, quoted: boolean, label: string|null, isLabel: boolean, block: number, para: number }>} para: its innermost block, an index into the array's blocks (-1 outside any)
 */
function piecesOf(root) {
    const pieces = [];
    const blocks = [];
    const inside = [];
    let block = 0;
    let quote = null;
    let label = null;
    let started = false;
    let soft = false;
    let quoteN = 0;
    const newBlock = (byBreak = false) => { block++; quote = null; label = null; started = false; soft = byBreak; };
    const push = (text, look, quoted, extra = {}) => {
        if (text) pieces.push({ text, color: look.color, italic: look.italic, bold: look.bold, quoted, quoteN: quoted ? quoteN : 0, label, isLabel: false, block, soft, para: inside.length ? inside[inside.length - 1] : -1, ...extra });
    };
    const emit = (raw, look) => {
        let text = raw;
        if (!started && text.trim()) {
            started = true;
            const m = quote ? null : text.match(LABEL);
            if (m) {
                label = m[2].trim();
                push(m[0], look, false, { isLabel: true, label });
                text = text.slice(m[0].length);
            }
        }
        let buf = '';
        for (const ch of text) {
            if (quote) {
                buf += ch;
                if (ch === quote) { push(buf, look, true); buf = ''; quote = null; }
            } else if (QUOTES.has(ch)) {
                push(buf, look, false);
                buf = ch;
                quote = QUOTES.get(ch);
                quoteN++;
            } else buf += ch;
        }
        push(buf, look, !!quote);
    };
    const walk = (node, look) => {
        for (const child of node.childNodes || []) {
            if (child.nodeType === 3) { emit(child.nodeValue ?? child.textContent ?? '', look); continue; }
            if (child.nodeType !== 1) continue;
            const tag = String(child.tagName || child.nodeName || '').toUpperCase();
            if (UNREAD.has(tag) || child.getAttribute?.('aria-hidden') === 'true' || child.hidden) continue;
            if (/(?:^|\s)cl-code-head(?:\s|$)/.test(child.getAttribute?.('class') || '')) continue;
            if (tag === 'BR') { newBlock(true); continue; }
            if (tag === 'DETAILS' && !child.hasAttribute?.('open')) {
                newBlock();
                walk({ childNodes: [...(child.childNodes || [])].filter(c => String(c.tagName || '').toUpperCase() === 'SUMMARY') }, look);
                newBlock();
                continue;
            }
            const isBlock = BLOCKS.has(tag);
            if (isBlock) { newBlock(); inside.push(blocks.length); blocks.push(child); }
            walk(child, {
                color: ownColor(child) || look.color,
                italic: look.italic || tag === 'EM' || tag === 'I',
                bold: look.bold || tag === 'STRONG' || tag === 'B',
            });
            if (isBlock) { newBlock(); inside.pop(); }
        }
    };
    walk(root, { color: null, italic: false, bold: false });
    wholeBold(pieces);
    pieces.blocks = blocks;
    return pieces;
}

/** A drawn message's block elements in reading order, and the indexes of the ones holding words of their own. */
export function blocksOf(root) {
    const pieces = piecesOf(root);
    const worded = new Set(pieces.filter(pc => !pc.isLabel && pc.para >= 0 && /[\p{L}\p{N}]/u.test(pc.text)).map(pc => pc.para));
    return { blocks: pieces.blocks, worded };
}

// what may come before a sentence, and what ends one
const OPENS = /[.!?\u2026:\u3002\uff01\uff1f\uff1a]["'\u201d\u2019\u00bb\u300d\u300f)\]\uff09]*$/u;
const CLOSES = /[.!?\u2026\u3002\uff01\uff1f]["'\u201d\u2019\u00bb\u300d\u300f)\]\uff09]*$/u;

// bold is a whole sentence when it starts one (after a label, colon or stop) and ends at a stop or the paragraph
function wholeBold(pieces) {
    for (let i = 0; i < pieces.length;) {
        let end = i;
        while (end < pieces.length && pieces[end].block === pieces[i].block) end++;
        const inBlock = pieces.slice(i, end);
        let before = '';
        let last = null;
        for (let k = 0; k < inBlock.length; k++) {
            const p = inBlock[k];
            if (p.isLabel) continue;
            if (!p.bold) { before += p.text; if (p.text.trim()) last = p; continue; }
            let j = k;
            while (j + 1 < inBlock.length && !inBlock[j + 1].isLabel && (inBlock[j + 1].bold || !inBlock[j + 1].text.trim())) j++;
            while (j > k && !inBlock[j].text.trim()) j--;
            const run = inBlock.slice(k, j + 1).map(x => x.text).join('');
            const after = inBlock.slice(j + 1).filter(x => !x.isLabel).map(x => x.text).join('').trim();
            const lead = before.trim();
            // a quote or an action before it is a unit of its own, however it ends ("Wait~", *sighs*)
            const whole = (!lead || OPENS.test(lead) || !!last?.quoted || !!last?.italic) && (CLOSES.test(run.trim()) || !after);
            for (let m = k; m <= j; m++) inBlock[m].whole = whole;
            before += run;
            last = inBlock[j];
            k = j;
        }
        i = end;
    }
}

const same = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
// a label condition's name as typed, the colon that ends a label not part of it ("{{char}}:" is "{{char}}")
const labelName = (value) => String(value || '').replace(/\s*[:\uff1a]+\s*$/u, '').trim();
// a label naming the character: their whole name, or the first word of it
const isChar = (label, charName) => same(label, charName) || (!!charName && String(charName).trim().toLowerCase().startsWith(`${String(label || '').trim().toLowerCase()} `));

/** Why a condition can never match ('pattern', 'color'), or '' when it can. */
export function whyNever(c) {
    if (c?.kind === 'pattern') { if (!c.value) return 'pattern'; try { new RegExp(c.value, 'iu'); return ''; } catch { return 'pattern'; } }
    if (c?.kind === 'color') return colorOf(c.value) ? '' : 'color';
    return '';
}

// every condition of a rule holds for the piece
function holds(piece, when, env) {
    return when.every((c) => {
        switch (c.kind) {
            case 'color': { const want = colorOf(c.value); return !!(want && piece.color) && colorDistance(piece.color, want) <= COLOR_TOLERANCE; }
            case 'italic': return piece.italic;
            case 'bold': return piece.bold;
            case 'boldSentence': return piece.bold && !!piece.whole;
            case 'quoted': return piece.quoted;
            case 'label': { const want = labelName(c.value); return piece.label !== null && (!want || want === '*' || (CHAR_MACRO.test(want) ? CHAR_MACRO.test(piece.label) || isChar(piece.label, env.charName) : same(piece.label, want))); }
            case 'pattern': if (!c.value) return false; try { return new RegExp(c.value, 'iu').test(piece.text); } catch { return false; }
            default: return false;
        }
    });
}

// the pieces a set sends to the story to name: the first rule that takes them is read by whoever the story says
const storyAsks = (set, env) => (piece) => {
    if (piece.isLabel) return false;
    const rule = (set?.rules || []).find(r => holds(piece, r.when || [], env));
    return !!rule && (rule.speaker === '{{story}}' || (!!env.scenario && rule.speaker === '{{char}}'));
};

// the reply as the story pass reads it: a quote, a run sent to the story, or the narration between, each a line
function storyIndex(pieces, asks = null) {
    const lines = [];
    const index = [];
    const offsets = [];
    let prev = null;
    let prevAsk = false;
    for (const p of pieces) {
        if (!p.text.trim()) {
            offsets.push(lines.length ? lines[lines.length - 1].raw.length : 0);
            if (lines.length) lines[lines.length - 1].raw += p.text;
            index.push(lines.length - 1);
            continue;
        }
        const ask = p.quoted || (!!asks && asks(p));
        const fresh = !prev || p.block !== prev.block || p.quoted !== prev.quoted || (p.quoted && p.quoteN !== prev.quoteN) || ask !== prevAsk;
        if (fresh) lines.push({ raw: '', quoted: p.quoted, ask });
        offsets.push(lines[lines.length - 1].raw.length);
        lines[lines.length - 1].raw += p.text;
        index.push(lines.length - 1);
        prev = p;
        prevAsk = ask;
    }
    return { lines: lines.map(l => ({ text: l.raw.replace(/\s+/g, ' ').trim(), quoted: l.quoted, ask: l.ask, raw: l.raw })), index, offsets };
}

// a run of words up to and with its stop, as the reader cuts lines
const SENTENCE = /[^.!?…。！？]+(?:[.!?…。！？]+["'”’»」』)\]）]*|$)\s*/gu;
// a text's sentences, each with where it starts and ends in it
function sentencesOf(raw) {
    const out = [];
    for (const m of String(raw).matchAll(SENTENCE)) {
        const text = m[0].replace(/\s+/g, ' ').trim();
        if (text) out.push({ start: m.index, end: m.index + m[0].length, text });
    }
    return out;
}

/** The lines the story pass is asked about, in its answer's order: quotes, runs sent to the story and narration, or their sentences. */
export function storyLinesOf(root, { sentences = false, set = null, env = {} } = {}) {
    const { lines } = storyIndex(piecesOf(root), set ? storyAsks(set, env) : null);
    return sentences
        ? lines.flatMap(l => sentencesOf(l.raw).map(sn => ({ text: sn.text, quoted: l.quoted, ask: l.ask })))
        : lines.map(l => ({ text: l.text, quoted: l.quoted, ask: l.ask }));
}

/** A person's voice id under their card: the name made safe for a file name. */
export function personVoiceId(cardId, name) {
    const text = String(name || '').trim().toLowerCase();
    const slug = text.normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)
        || [...text].filter(ch => /[\p{L}\p{N}]/u.test(ch)).map(ch => ch.codePointAt(0).toString(36)).join('-').slice(0, 40);
    return slug ? `${cardId}~${slug}` : null;
}

const BUILT_IN = new Set(['{{char}}', 'narrator', 'skip', '{{label}}', '{{story}}', '{{colour}}', '{{named}}']);

/** Whether this set gives lines to people other than the character and the narrator: the ones who get voices of their own. */
export function namesSpeakers(set, env = {}) {
    return (set?.rules || []).some(r => ['{{story}}', '{{label}}', '{{colour}}'].includes(r.speaker) || !BUILT_IN.has(r.speaker) || (env.scenario && r.speaker === '{{char}}'));
}

/** Whether a reply read by this set needs the story pass's answer: a speaker only the model can name, or its tone. */
export function needsStory(set, env = {}) {
    return !!env.tone || (set?.rules || []).some(r => r.speaker === '{{story}}' || (env.scenario && r.speaker === '{{char}}'));
}

/** A name that is the person's whole name, or the first word of it. */
export const samePerson = (name, full) => {
    const a = String(name || '').trim().toLowerCase();
    const b = String(full || '').trim().toLowerCase();
    return !!a && !!b && (a === b || b.startsWith(`${a} `));
};

// a set's left-out items as one pass over the words: a /pattern/ as a pattern, anything else as it is written
function leaverOf(ignore) {
    const steps = (ignore || []).map((item) => {
        const m = /^\/(.+)\/([a-z]*)$/.exec(item);
        if (m) { try { const re = new RegExp(m[1], m[2].includes('g') ? m[2] : `${m[2]}g`); return (t) => t.replace(re, ' '); } catch { return null; } }
        return (t) => t.split(item).join(item.length === 1 ? '' : ' ');
    }).filter(Boolean);
    return (text) => steps.reduce((t, step) => step(t), text);
}

// a rule that reads labels: one naming the label's speaker, or one with a label condition
const readsLabels = (rule) => !!rule && (rule.speaker === '{{label}}' || (rule.when || []).some(c => c.kind === 'label'));

/**
 * The message as segments by first matching rule, else the fallback. Skipped pieces are dropped;
 * a label is said only for a named, unvoiced speaker.
 * @returns {Array<{ speaker: string, text: string, delivery: string, at: number[] }>} speaker: 'narrator', '{{char}}' or a name; at: each character's block, as blocksOf counts them
 */
export function segmentsOf(root, set, env = {}) {
    const out = [];
    let lastBlock = null;
    const pieces = piecesOf(root);
    const { lines: storyLines, index, offsets } = storyIndex(pieces, storyAsks(set, env));
    const bySentence = env.storyBy === 'sentence';
    const sentences = bySentence ? storyLines.map(l => sentencesOf(l.raw)) : null;
    let perLine = null;
    if (bySentence && env.story) {
        let pos = 0;
        perLine = sentences.map((ss) => { const part = env.story.slice(pos, pos + ss.length); pos += ss.length; return part; });
    }
    const told = (i) => (bySentence ? perLine?.[index[i]]?.find(e => e?.speaker) || perLine?.[index[i]]?.[0] : env.story?.[index[i]]) || null;
    // a piece's words with their deliveries: one for the piece, or one per sentence it holds
    const tonesOf = (i, piece) => {
        if (!env.tone) return [[piece.text, '']];
        if (!bySentence) return [[piece.text, told(i)?.tone || '']];
        const k = index[i];
        const ss = sentences[k] || [];
        const start = offsets[i];
        const end = start + piece.text.length;
        const cuts = ss.map(sn => sn.end).filter(e => e > start && e < end);
        const parts = [];
        let from = start;
        for (const e of [...cuts, end]) { if (e > from) parts.push([from, e]); from = e; }
        return parts.map(([a, b]) => {
            const at = ss.findIndex(sn => a < sn.end && b > sn.start);
            return [piece.text.slice(a - start, b - start), perLine?.[k]?.[at >= 0 ? at : ss.length - 1]?.tone || ''];
        });
    };
    // whose colour is whose: a person's labelled quotes in this reply teach it, then what the chat already knows
    const owners = [];
    for (const p of pieces) if (p.label && p.quoted && p.color && !owners.some(o => o.color === p.color)) owners.push({ name: p.label, color: p.color });
    for (const c of env.colours || []) { const color = colorOf(c?.color); if (color && c.name && !owners.some(o => o.color === color)) owners.push({ name: c.name, color }); }
    // the nearest colour within reach, so two people in close colours each keep their own lines
    const ownerOf = (color) => {
        let best = null;
        let near = Infinity;
        if (color) for (const o of owners) { const d = colorDistance(o.color, color); if (d <= COLOR_TOLERANCE && d < near) { best = o; near = d; } }
        return best?.name || null;
    };
    const ruleOf = (piece) => (set.rules || []).find(r => holds(piece, r.when || [], env));
    const speakerOf = (rule, piece, i) => {
        let speaker = rule ? rule.speaker : (set.fallback || 'narrator');
        // on a scenario card the character's lines are the story's people's
        if (speaker === '{{char}}' && env.scenario) speaker = '{{story}}';
        if (speaker === '{{colour}}') speaker = ownerOf(piece.color) || (told(i)?.speaker ? '{{story}}' : piece.quoted && !env.scenario ? '{{char}}' : (set.fallback || 'narrator'));
        if (speaker === '{{story}}') {
            const named = told(i)?.speaker;
            speaker = named && !samePerson(named, env.userName) ? named : named ? 'narrator' : piece.quoted && !env.scenario ? '{{char}}' : 'narrator';
        }
        if (speaker === '{{label}}') speaker = CHAR_MACRO.test(piece.label || '') ? '{{char}}' : /^(?:the )?narrator$/i.test(piece.label || '') ? 'narrator' : (piece.label || set.fallback || 'narrator');
        if (env.charName && !env.scenario && speaker !== 'narrator' && speaker !== '{{char}}' && isChar(speaker, env.charName)) speaker = '{{char}}';
        return speaker;
    };
    for (const [i, piece] of pieces.entries()) {
        let rule = null;
        if (piece.isLabel) {
            // a label goes with its words' rule: left out for a voiced speaker, said for a named one
            const at = pieces.findIndex((p, k) => k > i && p.block === piece.block && p.text.trim());
            const taker = at > 0 ? ruleOf(pieces[at]) : null;
            if (readsLabels(taker)) {
                const sp = speakerOf(taker, pieces[at], at);
                if (['narrator', '{{char}}', 'skip'].includes(sp) || env.voiced?.(sp)) continue;
                rule = taker;
            }
        } else rule = ruleOf(piece);
        // the spaces between two runs belong to the segment before, so one voice is not split by them
        if (!piece.text.trim()) { const o = out[out.length - 1]; if (o) { o.text += piece.text; o.parts[o.parts.length - 1].text += piece.text; } continue; }
        const speaker = speakerOf(rule, piece, i);
        if (speaker === 'skip') continue;
        const blockGap = lastBlock !== null && piece.block !== lastBlock ? '\n' : '';
        lastBlock = piece.block;
        const chunks = rule?.delivery ? [[piece.text, rule.delivery]] : tonesOf(i, piece);
        for (const [c, [text, delivery]] of chunks.entries()) {
            const gap = c === 0 ? blockGap : '';
            const prev = out[out.length - 1];
            if (prev && prev.speaker === speaker && prev.delivery === delivery) {
                const stop = gap && !/[.!?…:;,~。！？：；，]['"”’»」』)\]）]*\s*$/u.test(prev.text) && !(piece.soft && /^\s*\p{Ll}/u.test(text));
                prev.text = (stop ? `${prev.text.trimEnd()}.` : prev.text) + gap + text;
                const last = prev.parts[prev.parts.length - 1];
                if (stop) last.text = `${last.text.trimEnd()}.`;
                if (last.para === piece.para) last.text += gap + text;
                else prev.parts.push({ para: piece.para, text: gap + text });
            } else out.push({ speaker, text, delivery, parts: [{ para: piece.para, text }] });
        }
    }
    const leaveOut = leaverOf(set.ignore);
    return out.map(({ parts, ...seg }) => ({ ...seg, ...placed(parts.map(pt => ({ para: pt.para, text: leaveOut(pt.text) }))) })).filter(seg => /[\p{L}\p{N}]/u.test(seg.text));
}

// a segment's words with their spaces made single and its ends trimmed, and the block each character came from
function placed(parts) {
    let text = '';
    const at = [];
    let space = false;
    for (const { para, text: t } of parts) {
        for (let i = 0; i < t.length; i++) {
            if (/\s/.test(t[i])) { if (text && !space) { text += ' '; at.push(para); } space = true; continue; }
            text += t[i];
            at.push(para);
            space = false;
        }
    }
    if (text.endsWith(' ')) { text = text.slice(0, -1); at.pop(); }
    return { text, at };
}

/**
 * Segments cut into lines: the first one sentence, later ones up to max characters, never across speakers;
 * bits holds each sentence with its block.
 */
export function linesOf(segments, { first = 1, max = 220 } = {}) {
    const lines = [];
    for (const seg of segments) {
        const found = [...seg.text.matchAll(SENTENCE)];
        const sentences = (found.length ? found : [{ 0: seg.text, index: 0 }]).map(m => ({ text: m[0], para: seg.at?.[m.index + m[0].length - m[0].trimStart().length] ?? -1 }));
        let buf = '';
        let bits = [];
        const flush = () => { if (buf.trim()) lines.push({ speaker: seg.speaker, delivery: seg.delivery, text: buf.trim(), bits }); buf = ''; bits = []; };
        for (const s of sentences) {
            if (buf && (buf + s.text).length > max) flush();
            buf += s.text;
            bits.push(s);
            if (lines.length < first) flush();
        }
        flush();
    }
    return lines;
}

/** The shipped rule sets, copied into the reader's own; none is used as shipped. */
export const TEMPLATES = [
    {
        id: 'quotes',
        name: 'Quotes Are Speech',
        hint: 'Words in quotation marks are the character speaking; everything else is the narrator.',
        rules: [{ when: [{ kind: 'quoted' }], speaker: '{{char}}' }],
        fallback: 'narrator',
    },
    {
        id: 'labels',
        name: 'Name Labels, Colours and Thoughts',
        hint: 'A bold sentence after a name label is that person thinking, in their voice; quotes after a name label are theirs; a quote in a person\'s colour is theirs anywhere; everything else is the narrator.',
        rules: [
            { when: [{ kind: 'label' }, { kind: 'quoted' }], speaker: '{{label}}' },
            { when: [{ kind: 'quoted' }], speaker: '{{colour}}' },
            { when: [{ kind: 'label' }, { kind: 'boldSentence' }], speaker: '{{label}}', delivery: 'Thinking to themselves: an inner voice, close and reflective, at a normal speaking volume.' },
        ],
        fallback: 'narrator',
        ignore: ['*'],
    },
    {
        id: 'story',
        name: 'A Story With Many People',
        hint: 'Quoted speech is whoever the story says, named by your model once per reply; everything else is the narrator.',
        rules: [{ when: [{ kind: 'quoted' }], speaker: '{{story}}' }],
        fallback: 'narrator',
    },
    {
        id: 'colours',
        name: 'Colours per Person',
        hint: 'A quote in a person\'s colour is that person, and the narration is the narrator\'s. Colours come from Find the People in This Chat, or from you in Heard in this chat.',
        rules: [{ when: [{ kind: 'quoted' }], speaker: '{{colour}}' }],
        fallback: 'narrator',
        ignore: ['*'],
    },
    {
        id: 'color',
        name: 'The Character\'s Colour',
        hint: 'Text in the character\'s colour is the character; everything else is the narrator. Set your own colour.',
        rules: [{ when: [{ kind: 'color', value: DEFAULT_COLOR }], speaker: '{{char}}' }],
        fallback: 'narrator',
    },
    {
        id: 'script',
        name: 'Script Lines',
        hint: 'A paragraph that opens with Name: is that character speaking; the rest is the narrator.',
        rules: [{ when: [{ kind: 'label' }], speaker: '{{label}}' }],
        fallback: 'narrator',
    },
    {
        id: 'thoughts',
        name: 'Thoughts Skipped',
        hint: 'A bold sentence after a Name: label is inner thought and not read; quotes are the character.',
        rules: [
            { when: [{ kind: 'quoted' }], speaker: '{{char}}' },
            { when: [{ kind: 'label' }, { kind: 'boldSentence' }], speaker: 'skip' },
        ],
        fallback: 'narrator',
        ignore: ['*'],
    },
    {
        id: 'thoughts-voiced',
        name: 'Thoughts in the Character\'s Voice',
        hint: 'A bold sentence after the character\'s name label is them thinking to themselves, read in their voice; quotes are the character too.',
        rules: [
            { when: [{ kind: 'quoted' }], speaker: '{{char}}' },
            { when: [{ kind: 'label', value: '{{char}}' }, { kind: 'boldSentence' }], speaker: '{{char}}', delivery: 'Thinking to themselves: an inner voice, close and reflective, at a normal speaking volume.' },
        ],
        fallback: 'narrator',
        ignore: ['*'],
    },
];

export const CONDITIONS = [
    { kind: 'quoted', label: 'In Quotation Marks' },
    { kind: 'color', label: 'In the Colour', value: true },
    { kind: 'italic', label: 'In Italics' },
    { kind: 'bold', label: 'In Bold' },
    { kind: 'boldSentence', label: 'A Bold Sentence' },
    { kind: 'label', label: 'After a Name Label', value: true },
    { kind: 'pattern', label: 'Matching a Pattern', value: true },
];

/** A stored rule set made safe to run: unknown kinds and empty rules dropped. */
export function normalizeSet(set) {
    const kinds = new Set(CONDITIONS.map(c => c.kind));
    const rules = (Array.isArray(set?.rules) ? set.rules : []).map(r => ({
        when: (Array.isArray(r?.when) ? r.when : []).filter(c => kinds.has(c?.kind)).map((c) => {
            const value = typeof c.value === 'string' ? (c.kind === 'label' ? labelName(c.value) : c.value.trim()) : '';
            return { kind: c.kind, ...(value ? { value } : {}) };
        }),
        speaker: typeof r?.speaker === 'string' && r.speaker.trim() ? r.speaker.trim() : '{{char}}',
        ...(typeof r?.delivery === 'string' && r.delivery.trim() ? { delivery: r.delivery.trim().slice(0, 200) } : {}),
    })).filter(r => r.when.length);
    const ignore = (Array.isArray(set?.ignore) ? set.ignore : []).map(i => String(i ?? '').trim()).filter(Boolean).slice(0, 20).map(i => i.slice(0, 60));
    return { rules, fallback: set?.fallback === 'skip' ? 'skip' : 'narrator', ...(ignore.length ? { ignore } : {}) };
}

/** The rules in plain words, one line each, then what no rule claims. */
export function summaryOf(set, charName = '', { scenario = false, tone = false } = {}) {
    const upper = (t) => t.charAt(0).toUpperCase() + t.slice(1);
    const who = (s) => (s === '{{colour}}' ? 'the person with that colour' : s === '{{story}}' || (s === '{{char}}' && scenario) ? 'whoever the story says' : s === '{{char}}' ? (charName || 'the character') : s === 'narrator' ? 'the narrator' : s === 'skip' ? 'not read' : s === '{{label}}' ? 'the name in the label' : s);
    const words = { quoted: 'quoted text', italic: 'italics', bold: 'bold', boldSentence: 'a bold sentence' };
    const cond = (c) => {
        if (c.kind === 'color') return c.value && colorOf(c.value) ? `text in ${c.value}` : 'text in a colour not set yet';
        if (c.kind === 'label') return c.value && c.value !== '*' ? `after "${c.value === '{{char}}' ? (charName || 'their name') : c.value}:"` : 'after a name label';
        if (c.kind === 'pattern') return !c.value ? 'a pattern not set yet' : whyNever(c) ? 'a pattern that never matches' : `text matching ${c.value}`;
        return words[c.kind] || c.kind;
    };
    const tail = (r) => {
        const d = String(r.delivery || '').replace(/[.\s]+$/, '').trim();
        return d && r.speaker !== 'skip' ? ` (${d.replace(/^./, ch => ch.toLowerCase())})` : '';
    };
    const lines = (set?.rules || []).map(r => `${upper(r.when.map(cond).join(' and '))}: ${who(r.speaker)}${tail(r)}`);
    lines.push(`Everything else: ${set?.fallback === 'skip' ? 'not read' : 'the narrator'}`);
    if (tone) lines.push('Tone: from the story, where no rule sets one');
    if (set?.ignore?.length) lines.push(`Left out when reading: ${set.ignore.join(' ')}`);
    return lines;
}
