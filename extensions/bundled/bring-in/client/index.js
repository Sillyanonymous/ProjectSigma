// SPDX-License-Identifier: MIT

// Bring In a Character, the page half: the card where the reader confirms who the Assistant named
// and where their book goes.

/** @param {unknown} e */
const why = (e) => (e instanceof Error ? e.message : String(e));

// the fixed lines a button sends as the reader: nothing of a card rides them
const WRITE_LINE = 'Write the lorebook for the character I brought in.';
const FIT_LINE = 'Fit the character I brought in to this chat.';
// each setting's values, the first one what an unset or unknown value reads as
const CHOICES = { how: ['written', 'rewritten'], books: ['each', 'shared'] };

// what the model wrote: the reader's words for who they mean, on one line or more; or JSON carrying them
const unquote = (line) => String(line || '').replace(/^["'`]+|["'`]+$/g, '').trim();
const termIn = (text) => {
    const raw = String(text || '').trim();
    if (raw.startsWith('{')) {
        try {
            const v = JSON.parse(raw);
            if (typeof v?.name === 'string') return [v.name, typeof v.hint === 'string' ? v.hint : ''].join(' ').trim();
        } catch { /* read as lines */ }
    }
    return raw.split('\n').map(unquote).filter(Boolean).join(' ');
};

export default {
    init(ctx) {
        const CoreAPI = ctx.CoreAPI;
        const call = ctx.server.call;
        // a block is drawn again on every transcript draw: one lookup a chat and name until something changes it
        const looked = new Map();
        // two cards for one name in one transcript: each keeps radio groups of its own
        let drawn = 0;
        const lookup = (chatId, term) => {
            const key = `${chatId}\n${term.toLowerCase()}`;
            if (!looked.has(key)) {
                const asked = call(`/find/${encodeURIComponent(chatId)}?term=${encodeURIComponent(term)}`);
                looked.set(key, asked);
                asked.catch(() => looked.delete(key));
            }
            return looked.get(key);
        };

        // ---- the card's parts, built as elements: a name or a creator is never markup
        const node = (tag, cls, text) => {
            const el = document.createElement(tag);
            if (cls) el.className = cls;
            if (text !== undefined) el.textContent = text;
            return el;
        };
        const group = (cls, ...kids) => { const el = node('div', cls); el.append(...kids.filter(Boolean)); return el; };
        // the card's parts laid out anew
        const fill = (el, ...kids) => { el.textContent = ''; el.append(...kids.filter(Boolean)); };
        const button = (label, cls, run) => {
            const btn = node('button', cls, label);
            btn.type = 'button';
            btn.addEventListener('click', async () => {
                btn.disabled = true;
                try { await run(); } catch (e) { CoreAPI.showToast(`Bring in: ${why(e)}`, 'error'); } finally { btn.disabled = false; }
            });
            return btn;
        };
        const head = (icon, title, status) => {
            const mark = node('i', `fa-solid ${icon}`);
            mark.setAttribute('aria-hidden', 'true');
            return group('bri-head', mark, node('span', 'bri-title', title), status ? node('span', 'bri-status', status) : null);
        };
        const face = (id) => {
            const img = node('img', 'bri-face');
            img.alt = '';
            img.loading = 'lazy';
            img.src = CoreAPI.getCharacterAvatarSmallThumbUrl(id);
            return img;
        };
        // a name opens that character's details, and never ticks the row it sits in
        const nameOf = (id, name) => {
            const btn = node('button', 'bri-name', name);
            btn.type = 'button';
            btn.dataset.bri = 'details';
            btn.title = `Open ${name}'s details`;
            btn.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                void ctx.commands.run('character.open', { id });
            });
            return btn;
        };
        // a radio that tells its group's choice as it is ticked, so the card never asks the page which one is
        const radio = (name, value, checked, chosen) => {
            const input = node('input', 'bri-radio');
            input.type = 'radio';
            input.name = name;
            input.value = value;
            input.checked = checked;
            input.addEventListener('change', () => { if (input.checked) chosen(value); });
            return input;
        };

        // the two writes: the pick made (its book with it), and the pick forgotten
        async function bringIn(chatId, charId, bind, again = false) {
            return call(`/pick/${encodeURIComponent(chatId)}`, 'POST', { charId, bind, ...(again ? { again: true } : {}) });
        }
        async function forget(chatId, charId) {
            await call(`/pick/${encodeURIComponent(chatId)}`, 'DELETE', { charId });
        }

        // a button's line goes through the Assistant's own Send; held, it waits in the box
        const ask = async (line) => {
            // who and which book reach the Assistant fenced, from the server half
            if (await ctx.commands.run('assistant.send', { surface: 'assistant', text: line })) return;
            const waiting = await ctx.commands.run('assistant.compose', { surface: 'assistant', text: line });
            CoreAPI.showToast(waiting ? 'The line is in the Assistant\'s box: send it when you are ready' : 'The Assistant is busy: ask it again in a moment', 'info');
        };

        // the Assistant proposes lorebook edits only with its own switch on: off, a button asking for them gets prose back
        const needsEdits = (what) => (CoreAPI.getSetting('assistantLoreEdits') === true ? null
            : node('span', 'bri-note is-warn', `${what} needs "Let it propose lorebook edits" switched on, in the Assistant's settings.`));

        const say = (el, text, error = false) => {
            el.dataset.state = error ? 'error' : 'note';
            fill(el, head(error ? 'fa-triangle-exclamation' : 'fa-user-plus', 'Bring in a character'), node('span', `bri-note${error ? ' is-error' : ''}`, text));
        };

        const draw = async (el, chatId, term) => {
            say(el, `Looking for "${term}" in your library...`);
            let found;
            try { found = await lookup(chatId, term); } catch (e) { say(el, `Could not look for "${term}": ${why(e)}`, true); return; }
            const again = () => { looked.clear(); void draw(el, chatId, term); };
            const { matches, pick, host, preselect, words, ignored, searched, how, books } = found;
            const fields = searched.length ? `your search fields (${searched.join(', ')})` : 'your search fields: none is switched on';
            const everyChat = host ? `Every chat with ${host}` : 'Every chat with this character';

            // the chat holds one pick: only the card that found that character says so
            const held = pick && matches.some(m => m.id === pick.charId);
            if (held) {
                el.dataset.state = 'brought';
                const written = pick.how === 'written';
                const keys = (Array.isArray(pick.entry?.keys) ? pick.entry.keys : []).map(k => `"${k}"`).join(' or ');
                const also = pick.others ? ` The book also holds ${pick.others} other ${pick.others === 1 ? 'entry' : 'entries'}.` : '';
                const about = !written ? `The Assistant reads their whole definition and writes into "${pick.book}".`
                    : !pick.entry ? `Their entry is no longer in "${pick.book}". Write Their Card Again puts it back.`
                    : `Their card's own text is in "${pick.book}", as written.${pick.bare ? ' Their card has no description, personality, scenario or example dialogue, so the entry holds little.' : ''} ${keys ? `It comes up when ${keys} is said.` : 'It has no key, so nothing brings it up yet.'}${also}`;
                const open = button('Open the Book', 'bri-btn', () => ctx.commands.run('lorebook.open', { name: pick.book }));
                const done = button('Done', 'bri-btn', async () => { await forget(chatId, pick.charId); again(); });
                // the line names nobody, so a card drawn before someone else was brought in looks again before it sends
                const fit = button('Fit to This Chat', 'bri-btn bri-go', async () => {
                    looked.clear();
                    const now = await lookup(chatId, term);
                    if (now.pick?.charId !== pick.charId) {
                        CoreAPI.showToast(`${pick.name} is no longer the one brought in`, 'info');
                        void draw(el, chatId, term);
                        return;
                    }
                    await ask(FIT_LINE);
                });
                // their entry's text is replaced, so a reader who changed it is asked first
                const rewrite = button('Write Their Card Again', 'bri-btn', async () => {
                    if (pick.entry && !await CoreAPI.showConfirm({ title: 'Write their card again?', message: `${pick.name}'s entry in "${pick.book}" gets their card's own text again. Changes made to that entry's text since are lost.`, confirmLabel: 'Write It Again', danger: true, icon: 'fa-solid fa-rotate' })) return;
                    // refused when someone else was brought in meanwhile: the card is drawn anew either way
                    try { await bringIn(chatId, pick.charId, pick.bind, true); } finally { again(); }
                });
                fill(el,
                    head('fa-circle-check', 'Brought in', pick.bind === 'char' ? everyChat : 'This chat only'),
                    group('bri-pick is-static', face(pick.charId), group('bri-text', nameOf(pick.charId, pick.name), node('span', 'bri-note', about))),
                    needsEdits(written ? 'Fit to This Chat' : 'Writing their entry'),
                    group('bri-acts', ...(written
                        ? [fit, open, rewrite, done]
                        : [button('Ask for the Book Again', 'bri-btn bri-go', () => ask(WRITE_LINE)), open, done])),
                );
                return;
            }
            if (!matches.length) { say(el, `Nothing in your library answers to "${term}" in ${fields}.`); return; }

            el.dataset.state = 'pick';
            const card = ++drawn;
            const who = group('bri-who');
            let charId = preselect;
            let bind = 'chat';
            for (const m of matches) {
                const row = node('label', 'bri-pick');
                const tags = m.tags.length ? group('bri-tags', ...m.tags.map(t => node('span', 'bri-tag', t)), m.moreTags ? node('span', 'bri-tag is-more', `+${m.moreTags}`) : null) : null;
                // which of the reader's words this one holds, and in which of the search's fields; one word needs no telling
                const all = m.matched.length === words.length && !ignored.length;
                const matched = words.length > 1 && m.matched.length ? node('span', `bri-hit${all ? '' : ' is-part'}`, `${all ? 'Holds every word' : `Holds ${m.matched.join(', ')}`} (${m.where.join(', ')})`) : null;
                row.append(radio(`bri-who-${card}`, m.id, m.id === preselect, (id) => { charId = id; }), face(m.id),
                    group('bri-text', group('bri-line', nameOf(m.id, m.name), m.creator ? node('span', 'bri-by', `by ${m.creator}`) : null), m.about ? node('span', 'bri-about', m.about) : null, tags, matched));
                who.appendChild(row);
            }
            // nobody stands clear of the rest: the reader is told why, and chooses
            const best = matches[0].matched.length === words.length;
            const reason = ignored.length ? `Nothing in your library holds ${ignored.map(w => `"${w}"`).join(', ')}, so nobody is picked for you`
                : best ? `Several answer to "${term}"` : `None of them holds every word of "${term}" in ${fields}`;
            const unmatched = !preselect && (matches.length > 1 || ignored.length) ? node('span', 'bri-note', `${reason}. Choose the one you mean.`) : null;
            // someone else is at the Assistant's side: said, since bringing another in takes their place there
            const other = pick ? node('span', 'bri-note', `${pick.name} is brought in right now. Bringing someone else in takes their place with the Assistant; their lorebook stays.`) : null;
            const seg = group('bri-seg');
            for (const [value, label] of [['chat', 'This chat only'], ['char', everyChat]]) {
                const opt = node('label', 'bri-seg-opt');
                opt.append(radio(`bri-where-${card}`, value, value === 'chat', (where) => { bind = where; }), node('span', '', label));
                seg.appendChild(opt);
            }
            const go = button('Bring In', 'bri-btn bri-go', async () => {
                if (!charId) { CoreAPI.showToast('Pick the character to bring in first', 'info'); return; }
                const made = await bringIn(chatId, charId, bind);
                again();
                if (made.kept) CoreAPI.showToast(`${made.pick.name} is in "${made.pick.book}" already: their entry was left as it is`, 'info');
                // as written the book holds them already; rewritten, the Assistant is asked to write them
                if (made.pick.how !== 'written') await ask(WRITE_LINE);
            });
            const way = node('span', 'bri-note', how === 'written'
                ? 'Their card\'s own text goes into the book as written. Afterwards the Assistant can fit them to this chat.'
                : 'The Assistant reads their whole definition and writes a shorter entry.');
            fill(el,
                head('fa-user-plus', matches.length === 1 ? `Bring in ${matches[0].name}?` : 'Who do you want to bring in?', matches.length > 1 ? `${matches.length} found` : ''),
                unmatched,
                other,
                who,
                group('bri-where', node('span', 'bri-label', books === 'shared' ? 'The guests\' lorebook goes to' : 'Their lorebook goes to'), seg),
                way,
                how === 'written' ? null : needsEdits('Writing their entry'),
                group('bri-acts', go),
            );
        };

        ctx.ui.contribute('assistant.block', {
            id: 'pick',
            render: (el, { surface, chatId, text }) => {
                el.classList.add('bri-block');
                const term = termIn(text);
                // the Studio has no chat to bring anyone into
                if (surface !== 'assistant' || !chatId) { say(el, 'Open a chat and ask its Assistant to bring a character in.'); return; }
                if (!term) { say(el, 'The Assistant named no character to bring in.'); return; }
                void draw(el, chatId, term);
            },
        });

        ctx.ui.addSettingsSection((el) => {
            el.innerHTML = `
                <div class="settings-row">
                    <label>A character is brought in</label>
                    <select class="cl-select-fluid" data-bri-set="how">
                        <option value="written">As Written</option>
                        <option value="rewritten">Rewritten by the Assistant</option>
                    </select>
                    <span class="settings-hint">As written puts their card's own text in the book, word for word, with no reply needed from the model; the Assistant can fit them to the chat afterwards. Rewritten has the Assistant write a shorter entry in its own words.</span>
                </div>
                <div class="settings-row">
                    <label>Their lorebook</label>
                    <select class="cl-select-fluid" data-bri-set="books">
                        <option value="each">One for Each Character</option>
                        <option value="shared">One for All Guests of a Chat</option>
                    </select>
                    <span class="settings-hint">Books made before a change here stay as they are.</span>
                </div>`;
            for (const select of el.querySelectorAll('[data-bri-set]')) {
                const key = select.dataset.briSet;
                const stored = ctx.settings.get(key);
                select.value = CHOICES[key].includes(stored) ? stored : CHOICES[key][0];
                select.addEventListener('change', () => {
                    ctx.settings.set(key, select.value);
                    // a card drawn before the change says the old way
                    looked.clear();
                });
                CoreAPI.initCustomSelect(select);
            }
        });
    },
};
