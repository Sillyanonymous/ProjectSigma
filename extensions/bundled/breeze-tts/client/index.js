// SPDX-License-Identifier: MIT

// Breeze TTS, the client half: its window, the Voice tab, the voice and rules dialogs, and the reader
// that plays a message line by line.
import { segmentsOf, linesOf, blocksOf, normalizeSet, summaryOf, colorOf, whyNever, DEFAULT_COLOR, TEMPLATES, CONDITIONS, storyLinesOf, needsStory, namesSpeakers, personVoiceId, samePerson } from './rules.js';

// the reader's stop, reachable from dispose
let stopAll = null;
// Breeze's own choice names (the values) with how the select shows them
const MODELS = [['bf16 (best quality)', 'bf16 (Best Quality)'], ['int8 hybrid (recommended)', 'int8 Hybrid (Smaller)'], ['int8 text encoder only', 'int8 Text Encoder Only'], ['int8 (smallest, slower)', 'int8 (Smallest, Slower)']];
const NARRATOR_PRESETS = [
    { label: 'Audiobook Narrator', text: 'A mature male narrator with a deep, warm voice and a measured storytelling delivery, like a seasoned audiobook reader.' },
    { label: 'Calm Storyteller', text: 'A calm woman in her thirties with a soft, clear voice, unhurried and gently expressive, like a bedtime storyteller.' },
    { label: 'Dry and Wry', text: 'A dry, slightly gravelly male voice in his fifties, deadpan and wry, with a quiet hint of amusement.' },
];
const SPEAKERS = [['{{char}}', 'The Character'], ['narrator', 'The Narrator'], ['{{label}}', 'The Name in the Label'], ['{{story}}', 'Whoever the Story Says'], ['{{colour}}', 'The Person With That Colour'], ['skip', 'Nobody (Not Read)']];
// how long a reading waits for the story's answer (who speaks, the tone) before it reads without it
const STORY_WAIT = 45000;
// how long a line waits for its speaker's voice while it is being made
const PERSON_WAIT = 30000;
// how many lines are made ahead of the one playing
const AHEAD = 3;
// the longest the first line waits, on a card slower than real time, for the rest to get ahead
const HEAD_MAX = 30000;
const TAKES = 4;
// a named speaker whose name is not typed yet
const NAMED_BLANK = '{{named}}';

export default {
    init(ctx) {
        const { CoreAPI } = ctx;
        const esc = (s) => CoreAPI.escapeHtml(s ?? '');
        const call = ctx.server.call;
        const toast = (m, kind = 'info') => CoreAPI.showToast(m, kind);
        const { shown } = ctx.messages;
        const nameOf = (voiceId, name) => (voiceId === 'narrator' ? 'the narrator' : name);
        const Name = (voiceId, name) => (voiceId === 'narrator' ? 'The narrator' : name);

        // ======================================== the verbs: every write to the server half

        const speakLine = (voice, text, delivery, signal) => call('/speak', 'POST', { voice, text, ...(delivery ? { delivery } : {}) }, { signal });
        const describeVoice = (charId, fields, prompt, person) => call('/describe', 'POST', { charId, fields, prompt, ...(person ? { person } : {}) });
        async function setCardKind(charId, kind) {
            const r = await call(`/cards/${encodeURIComponent(charId)}`, 'PUT', { kind });
            cardKinds.set(charId, Promise.resolve(r.kind));
            voicesChanged();
            return r.kind;
        }
        const askStory = (chatId, body) => call(`/chats/${chatId}/story`, 'POST', body);
        async function notePeople(chatId, charId, names) {
            const r = await call(`/chats/${chatId}/people`, 'POST', { names, charId });
            castRead.delete(chatId);
            peopleChanged(chatId);
            return r.people;
        }
        async function findPeople(chatId, charId, { auto = false } = {}) {
            const r = await call(`/chats/${chatId}/people/find`, 'POST', { charId, ...(auto ? { auto: true } : {}) });
            if (r.skipped) return r;
            castRead.set(chatId, Promise.resolve({ people: r.people || [], colours: r.colours || [], found: true, userName: r.userName || '' }));
            peopleChanged(chatId);
            return r;
        }
        async function describePeople(chatId, charId, names) {
            const r = await call(`/chats/${chatId}/people/describe`, 'POST', { names, charId });
            castRead.delete(chatId);
            peopleChanged(chatId);
            return r;
        }
        async function mergePeople(chatId, charId, name, into) {
            const r = await call(`/chats/${chatId}/people/merge`, 'POST', { name, into, charId });
            castRead.delete(chatId);
            if (r.carried) voicesChanged();
            peopleChanged(chatId);
            return r;
        }
        async function splitPerson(chatId, name, aka) {
            const r = await call(`/chats/${chatId}/people/split`, 'POST', { name, aka });
            castRead.delete(chatId);
            peopleChanged(chatId);
            return r;
        }
        async function setPersonColour(chatId, name, color) {
            const r = await call(`/chats/${chatId}/colours`, 'POST', { name, color });
            castRead.delete(chatId);
            peopleChanged(chatId);
            return r;
        }
        async function makePersonVoice(voiceId, person) {
            const r = await call(`/voices/${encodeURIComponent(voiceId)}/make`, 'POST', person);
            voicesChanged();
            return r;
        }
        // the takes as they are made, one line of the answer each
        const auditionVoice = (description, text, signal) => ctx.server.stream('/audition', 'POST', { description, text, count: TAKES }, { signal });
        async function keepVoice(voiceId, take, name) {
            const { voice } = await call(`/voices/${encodeURIComponent(voiceId)}`, 'PUT', { take, name });
            voicesChanged();
            return voice;
        }
        async function setChatRules(chatId, set) {
            const r = await call(`/chats/${chatId}/rules`, 'PUT', { rules: set });
            chatRulesRead.set(chatId, Promise.resolve(r.rules));
            rulesChanged();
            return r.rules;
        }
        async function removeVoice(voiceId) {
            await call(`/voices/${encodeURIComponent(voiceId)}`, 'DELETE');
            voicesChanged();
        }

        // ======================================== voices, rules and the engine, read once until changed

        let voicesRead = null;
        const voices = () => (voicesRead ??= call('/voices').then(r => new Map(r.voices.map(v => [v.id, v]))).catch((e) => { voicesRead = null; throw e; }));
        // a reply can be read once the narrator or the card's own character has a voice
        const canRead = (kept, charId) => kept.has('narrator') || (!!charId && kept.has(charId));
        // every surface showing a voice repaints when one is kept or removed anywhere
        const voiceWatchers = new Set();
        function voicesChanged() {
            voicesRead = null;
            for (const fn of voiceWatchers) fn();
        }
        // a card is a character, or a narrator or scenario whose quotes are its story's people
        const cardKinds = new Map();
        const cardKind = (id) => {
            if (!id) return Promise.resolve('character');
            if (!cardKinds.has(id)) cardKinds.set(id, call(`/cards/${encodeURIComponent(id)}`).then(c => c.kind).catch(() => { cardKinds.delete(id); return 'character'; }));
            return cardKinds.get(id);
        };
        const toneOn = () => ctx.settings.get('tone') === true;
        // tone per sentence asks the model about each sentence; per quote, about each quote and stretch of narration
        const bySentence = () => toneOn() && ctx.settings.get('toneDetail') === 'sentence';
        const autoVoices = () => ctx.settings.get('autoVoices') !== false;
        const autoFind = () => ctx.settings.get('autoFind') !== false;
        // a name as the person it belongs to: one they are also called gives their own
        const canonOf = (people) => (name) => people.find(p => [p.name, ...(p.aka || [])].some(n => n.toLowerCase() === String(name).toLowerCase()))?.name || name;
        // the people a chat has heard, as the story pass named them
        const castRead = new Map();
        const castOf = (chatId) => {
            if (!castRead.has(chatId)) castRead.set(chatId, call(`/chats/${chatId}/people`).then(r => ({ people: r.people || [], colours: r.colours || [], found: r.found === true, userName: r.userName || '' })).catch((e) => { castRead.delete(chatId); throw e; }));
            return castRead.get(chatId);
        };
        const peopleWatchers = new Set();
        const peopleChanged = (chatId) => { for (const fn of peopleWatchers) fn(chatId); };
        // who says each line of a reply, asked once per reply and its words
        const storyRuns = new Map();
        const storyRequest = (el, { set = null, charName = '', scenario = false, tone = false, sentences = false } = {}) => {
            const lines = storyLinesOf(el, { sentences, set, env: { charName, scenario } });
            const digest = ctx.messages.digest(`${tone ? 't' : '-'}\n${ctx.settings.get('storyPrompt') || ''}\n${lines.map(l => `${l.quoted ? 'q' : l.ask ? 's' : 'n'}${l.text}`).join('\n')}`);
            return { lines, digest };
        };
        function storyFor(chatId, messageId, el, charId, { makeVoices = false, ...ask } = {}) {
            const { lines, digest } = storyRequest(el, ask);
            if (!lines.length) return Promise.resolve(null);
            const key = `${chatId}:${messageId}:${digest}`;
            if (!storyRuns.has(key)) {
                storyRuns.set(key, askStory(chatId, { messageId, digest, lines, charId, tone: !!ask.tone }).then((r) => {
                    castRead.delete(chatId);
                    peopleChanged(chatId);
                    if (makeVoices) void voicePeople(chatId, charId, r.people || []);
                    return r;
                }).catch((e) => { storyRuns.delete(key); throw e; }));
                if (storyRuns.size > 50) storyRuns.delete(storyRuns.keys().next().value);
            }
            return storyRuns.get(key);
        }
        // a voice for everyone the story names, made from how it describes them, one at a time
        const making = new Set();
        const madeWhen = new Map();
        const failedMaking = new Map();
        // a person whose voice the reader removed: never made again unasked
        const declined = new Set();
        const canQueue = (id) => !!id && !making.has(id) && !failedMaking.has(id) && !declined.has(id);
        const hold = (id) => { const q = { id }; making.add(id); madeWhen.set(id, new Promise(r => { q.done = r; })); return q; };
        const finish = (q) => { making.delete(q.id); madeWhen.delete(q.id); q.done(); };
        // the voices made one at a time; one with no description, or kept meanwhile, leaves the line at once
        async function makeInLine(chatId, queue) {
            let kept;
            try { kept = await voices(); } catch { queue.forEach(finish); peopleChanged(chatId); return; }
            const left = queue.filter((q) => { if (!q.p?.voice || kept.has(q.id)) { finish(q); return false; } return true; });
            peopleChanged(chatId);
            for (const q of left) {
                if (!autoVoices()) { finish(q); continue; }
                try { if ((await makePersonVoice(q.id, { name: q.p.name, description: q.p.voice, line: q.p.line || '' })).declined) declined.add(q.id); await voices(); } catch (e) { failedMaking.set(q.id, e.message); }
                finish(q);
                peopleChanged(chatId);
            }
        }
        async function voicePeople(chatId, charId, people) {
            if (!charId || !autoVoices()) return;
            const queue = [];
            for (const p of people) {
                const id = personVoiceId(charId, p?.name);
                if (!p?.voice || p.notPerson || !canQueue(id) || queue.some(q => q.id === id)) continue;
                queue.push(Object.assign(hold(id), { p }));
            }
            if (queue.length) await makeInLine(chatId, queue);
        }
        // people a reply names by a label: in line from the start, described by the model, then each person's voice made
        async function describeAndVoice(chatId, charId, names) {
            const queue = names.map(name => ({ name, id: personVoiceId(charId, name) })).filter(({ id }, i, all) => canQueue(id) && all.findIndex(o => o.id === id) === i).map(({ name, id }) => Object.assign(hold(id), { name }));
            let r;
            try { r = await describePeople(chatId, charId, names); } catch {
                queue.forEach(finish);
                peopleChanged(chatId);
                await notePeople(chatId, charId, names).catch(() => {});
                return;
            }
            for (const q of queue) q.p = (r.people || []).find(p => p.name.toLowerCase() === q.name.toLowerCase() && !p.notPerson);
            await makeInLine(chatId, queue);
        }
        // the label names each chat has had described this session, kept or not, so none is asked about twice
        const describedIn = new Map();
        // a chat's find: running, or what it last said, shown in its window
        const findState = new Map();
        async function runFind(chatId, charId, { auto = false } = {}) {
            if (findState.get(chatId)?.busy) return;
            findState.set(chatId, { busy: true, text: auto ? 'Finding the people in this chat...' : 'Reading the chat...' });
            peopleChanged(chatId);
            try {
                const r = await findPeople(chatId, charId, { auto });
                if (r.skipped) findState.delete(chatId);
                else findState.set(chatId, { text: r.found ? `Found ${r.found}.` : 'Nobody found.' });
                const [set, kind] = await Promise.all([rulesFor(chatId).catch(() => null), cardKind(charId)]);
                if (!r.skipped && set && namesSpeakers(set, { scenario: kind === 'scenario' })) void voicePeople(chatId, charId, r.people || []);
            } catch (e) { findState.set(chatId, { error: true, text: `Couldn't read the chat: ${e.message}` }); }
            peopleChanged(chatId);
        }
        const storyWarned = new Set();

        let rulesRead = null;
        const ruleSet = () => (rulesRead ??= call('/rules').then(r => normalizeSet(r.rules || TEMPLATES[0])).catch((e) => { rulesRead = null; throw e; }));
        async function saveRules(set) {
            const { rules } = await call('/rules', 'PUT', { rules: normalizeSet(set) });
            rulesRead = Promise.resolve(rules);
            rulesChanged();
            return rules;
        }
        // a chat's own rules (null: it reads the account's), read once until a report on its slot
        const chatRulesRead = new Map();
        const chatRules = (chatId) => {
            if (!chatRulesRead.has(chatId)) {
                chatRulesRead.set(chatId, call(`/chats/${chatId}/rules`).then(r => r.rules).catch((e) => { chatRulesRead.delete(chatId); throw e; }));
            }
            return chatRulesRead.get(chatId);
        };
        const rulesFor = async (chatId) => (chatId && await chatRules(chatId)) || ruleSet();
        const ruleWatchers = new Set();
        function rulesChanged() { for (const fn of ruleWatchers) fn(); }
        ctx.events.on('chat.updated', ({ ids, fields }) => {
            if (!fields.some(x => x.startsWith('breeze-tts.'))) return;
            for (const id of ids) chatRulesRead.delete(id);
            rulesChanged();
        });

        const engineStatus = () => call('/status').catch(e => ({ ok: false, error: e.message }));
        // a failure in plain words: when the engine is the reason, its own sentence
        const plainly = async (e) => {
            const s = await engineStatus();
            return s.ok ? (e?.message || String(e)) : s.error;
        };

        const blobUrl = (b64, mime) => {
            const bin = atob(b64);
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
            return URL.createObjectURL(new Blob([bytes], { type: mime || 'audio/flac' }));
        };

        // ======================================== one player for every sound, so two never overlap

        const player = { audio: null, url: null, done: null, owner: null };
        const silence = () => {
            if (player.audio) { player.audio.pause(); player.audio.src = ''; }
            if (player.url) URL.revokeObjectURL(player.url);
            const { done, owner } = player;
            Object.assign(player, { audio: null, url: null, done: null, owner: null });
            owner?.classList?.remove('is-playing');
            done?.();
        };
        // owner: an element marked while its sound plays
        const play = (b64, signal, owner = null, mime = '') => new Promise((resolve, reject) => {
            silence();
            const url = blobUrl(b64, mime);
            const audio = new Audio(url);
            Object.assign(player, { audio, url, done: resolve, owner });
            owner?.classList?.add('is-playing');
            const end = (fn) => () => { if (player.audio === audio) { player.done = null; silence(); } fn(); };
            audio.addEventListener('ended', end(resolve));
            audio.addEventListener('error', end(() => reject(new Error('the browser could not play this audio'))));
            signal?.addEventListener('abort', () => { if (player.audio === audio) silence(); }, { once: true });
            audio.play().catch(end(() => reject(new Error('the browser refused to play audio: press it again'))));
        });

        // ======================================== the reader

        // what is being read, for the window's status line and the message menu
        const reading = { stop: null, chatId: null, messageId: null, name: '', line: 0, total: 0, preparing: false, ahead: false, para: null };
        // the engine's pace on this machine, from its own renders: render seconds, audio seconds and characters, older ones fading
        const pace = { render: 0, audio: 0, chars: 0 };
        const notePace = (render, audio, chars) => {
            if (!(render > 0) || !(audio > 0)) return;
            pace.render = pace.render * 0.8 + render;
            pace.audio = pace.audio * 0.8 + audio;
            pace.chars = pace.chars * 0.8 + chars;
        };
        // render seconds per second of audio, once a couple of seconds have been heard; 0 while it is not known
        const paceRate = () => (pace.audio >= 2 ? pace.render / pace.audio : 0);
        const readWatchers = new Set();
        const tell = () => {
            ctx.ui.refresh('composer.action');
            for (const fn of readWatchers) fn(reading);
        };
        const stopReading = () => { reading.stop?.(); silence(); };
        const preview = (b64, owner, mime) => { stopReading(); return play(b64, null, owner, mime); };

        // each message's body as the reader sees it (display scripts applied, no header), left unchanged:
        // the rules read its colours and emphasis
        const DRAWN_KEPT = 300;
        const drawn = new Map();
        const heard = new Map();
        let openChatId = null;
        let openCharId = null;
        ctx.hooks.add('message.render', (html, { chatId, charId, seq, messageId, message }) => {
            if (!Number.isInteger(messageId)) return undefined;
            if (!openChatId) { openChatId = chatId; openCharId = charId ?? null; }
            const key = `${chatId}:${messageId}`;
            drawn.delete(key);
            drawn.set(key, { html, seq: Number.isInteger(seq) ? seq : null, charId: charId ?? null, message: { name: message?.name || '', is_user: !!message?.is_user, mes: shown(message) } });
            if (drawn.size > DRAWN_KEPT) drawn.delete(drawn.keys().next().value);
            return undefined;
        });

        ctx.events.on('conversation.changed', ({ chatId, charId }) => {
            if (chatId !== openChatId) { stopReading(); drawn.clear(); heard.clear(); }
            openChatId = chatId || null;
            openCharId = charId || null;
            if (view?.isOpen()) view.follow(chatId, charId);
        });
        ctx.events.on('message.deleted', ({ chatId, messageIds }) => {
            if (reading.stop && reading.chatId === chatId && (messageIds || []).includes(reading.messageId)) stopReading();
            for (const id of messageIds || []) { drawn.delete(`${chatId}:${id}`); heard.delete(`${chatId}:${id}`); }
        });
        ctx.events.on('message.swiped', ({ chatId, messageId }) => { if (reading.stop && reading.chatId === chatId && reading.messageId === messageId) stopReading(); });
        // a Continue pauses the reading it lengthens, and the reading picks up where it stopped once the new words land
        let resumeAfter = null;
        ctx.events.on('generation.started', ({ chatId, mode, targetSeq }) => {
            resumeAfter = null;
            if (!reading.stop || reading.chatId !== chatId || !Number.isInteger(targetSeq)) return;
            if (targetSeq !== (drawn.get(`${chatId}:${reading.messageId}`)?.seq ?? reading.seq)) return;
            if (mode === 'continue' && reading.para === null) resumeAfter = { key: `${chatId}:${reading.messageId}`, charId: reading.charId, charName: reading.name };
            stopReading();
        });

        // a body parsed inertly: nothing in it runs or loads
        const parsed = (html) => new DOMParser().parseFromString(html, 'text/html').body;
        // the message's body as drawn, or its stored text when it has not been drawn
        const elementOf = (chatId, messageId, message) => {
            const hit = drawn.get(`${chatId}:${messageId}`);
            return parsed(hit && hit.message.mes === shown(message) ? hit.html : shown(message));
        };
        // a chat's newest reply as drawn
        const lastReply = (chatId = openChatId) => {
            let best = null;
            for (const [key, hit] of drawn) {
                if (!key.startsWith(`${chatId}:`) || hit.message?.is_user) continue;
                const id = Number(key.slice(key.lastIndexOf(':') + 1));
                if (!best || id > best.id) best = { id, ...hit };
            }
            return best ? { ...best, el: parsed(best.html) } : null;
        };

        const flat = (text) => String(text || '').replace(/\s+/g, ' ').trim();
        // a missing character voice is said once per chat; the window's cast row keeps saying it
        const warned = new Set();
        // para: one block alone, by blocksOf's count; mark: its element in the page, marked while it is read
        async function readAloud({ chatId, seq = null, messageId, message, charId, charName, auto = false, resume = false, para = null, mark = null }) {
            stopReading();
            const stop = new AbortController();
            const run = {};
            Object.assign(reading, { run, stop: () => stop.abort(), chatId, seq: Number.isInteger(seq) ? seq : null, messageId, charId: charId || null, name: charName || '', line: 0, total: 0, preparing: true, naming: false, ahead: false, para });
            mark?.classList?.add('xbt-reading');
            tell();
            const mine = () => reading.run === run;
            const release = () => { stop.abort(); mark?.classList?.remove('xbt-reading'); if (mine()) { Object.assign(reading, { run: null, stop: null, chatId: null, seq: null, messageId: null, charId: null, name: '', line: 0, total: 0, preparing: false, naming: false, ahead: false, para: null }); tell(); } };
            let set, kept, kind;
            try { [set, kept, kind] = await Promise.all([rulesFor(chatId), voices(), cardKind(charId)]); } catch (e) { release(); return toast(`Couldn't read aloud: ${e.message}`, 'error'); }
            if (!mine() || stop.signal.aborted) return release();
            const scenario = kind === 'scenario';
            let charVoice = charId && kept.has(charId) ? charId : null;
            // a scenario card's own voice narrates its chats
            const narratorOf = () => (scenario && charVoice) || (kept.has('narrator') ? 'narrator' : charVoice);
            if (!canRead(kept, charId)) {
                release();
                if (!auto) toast('No voice yet: make the narrator\'s voice in the Breeze TTS window to start reading.', 'warning');
                return;
            }
            const el = elementOf(chatId, messageId, message);
            const tone = toneOn();
            const sentences = bySentence();
            let story = null;
            let userName = '';
            if (needsStory(set, { scenario, tone })) {
                const forNames = needsStory(set, { scenario });
                reading.naming = forNames ? 'names' : 'tone';
                tell();
                const answer = await Promise.race([
                    storyFor(chatId, messageId, el, charId, { makeVoices: namesSpeakers(set, { scenario }), sentences, set, charName, scenario, tone }).catch(e => ({ failed: e })),
                    new Promise(r => setTimeout(() => r({ late: true }), STORY_WAIT)),
                    new Promise(r => stop.signal.addEventListener('abort', () => r({ stopped: true }), { once: true })),
                ]);
                if (!mine() || stop.signal.aborted) return release();
                reading.naming = false;
                if (answer?.lines) { story = answer.lines; userName = answer.userName || ''; }
                else if (answer !== null) {
                    // said once a session: the answer still lands and is kept for the next reading
                    const kind = `${forNames ? 'names' : 'tone'}:${answer?.late ? 'late' : 'failed'}`;
                    if (!storyWarned.has(kind)) {
                        storyWarned.add(kind);
                        const what = forNames ? 'Who speaks' : 'Tone';
                        toast(answer?.late ? `${what} wasn't ready yet; read ${forNames ? 'by your rules' : 'without it'}.` : `${what} failed: ${answer?.failed?.message || 'no answer'}.`, answer?.late ? 'info' : 'warning');
                    }
                }
            }
            const ownVoice = (name) => (charId ? personVoiceId(charId, name) : null);
            const cast = await castOf(chatId).catch(() => ({ people: [], colours: [], found: false }));
            if (!mine() || stop.signal.aborted) return release();
            const canon = canonOf(cast.people);
            const voiced = (n) => { const id = ownVoice(canon(n)); return kept.has(id) || making.has(id); };
            const cut = () => segmentsOf(el, set, { charName, story, storyBy: sentences ? 'sentence' : 'line', tone, scenario, userName, colours: cast.colours, voiced }).map(sg => ({ ...sg, speaker: canon(sg.speaker) }));
            let segs = cut();
            if (charId && namesSpeakers(set, { scenario })) {
                const asked = describedIn.get(chatId) || new Set();
                const fresh = [...new Set(segs.map(sg => sg.speaker).filter(sp => sp !== 'narrator' && sp !== '{{char}}' && !samePerson(sp, cast.userName) && !asked.has(sp.toLowerCase()) && !cast.people.some(p => p.name.toLowerCase() === sp.toLowerCase())))];
                if (fresh.length && autoVoices()) { for (const n of fresh) asked.add(n.toLowerCase()); describedIn.set(chatId, asked); }
                if (fresh.length) void (autoVoices() ? describeAndVoice(chatId, charId, fresh) : notePeople(chatId, charId, fresh)).catch(() => {});
                // the new names are in line for a voice now, so their labels are cut as for anyone read in one
                if (fresh.length && autoVoices()) segs = cut();
                if (autoFind() && !cast.found && !findState.has(chatId)) void runFind(chatId, charId, { auto: true });
            }
            // a block alone reads the very lines a whole reading makes, so the two share the cache
            let lines = linesOf(segs);
            if (para !== null) {
                lines = lines.flatMap((l) => {
                    const own = l.bits.filter(b => b.para === para);
                    if (!own.length) return [];
                    return own.length === l.bits.length ? [l] : [{ ...l, text: own.map(b => b.text).join('').trim() }];
                });
            }
            const key = `${chatId}:${messageId}`;
            const before = resume && para === null ? heard.get(key) || [] : [];
            let from = 0;
            while (from < lines.length && from < before.length && lines[from].text === before[from]) from++;
            const spoken = before.slice(0, from);
            lines = lines.slice(from);
            if (para === null) {
                heard.delete(key);
                heard.set(key, spoken);
                if (heard.size > DRAWN_KEPT) heard.delete(heard.keys().next().value);
            }
            if (!lines.length) { release(); if (!auto) toast(`The speech rules leave nothing to read in this ${para === null ? 'message' : 'paragraph'}.`, 'info'); return; }
            const voiceFor = (speaker) => {
                if (speaker === '{{char}}') return charVoice || narratorOf();
                if (speaker === 'narrator') return narratorOf();
                const own = ownVoice(speaker);
                return own && kept.has(own) ? own : narratorOf();
            };
            if (!scenario && !charVoice && lines.some(l => l.speaker === '{{char}}') && !warned.has(chatId)) {
                warned.add(chatId);
                toast(`${charName || 'This character'} has no voice yet, so the narrator reads their lines.`, 'info');
            }
            reading.total = from + lines.length;
            tell();
            const said = flat(shown(message));
            const edited = () => { const now = drawn.get(`${chatId}:${messageId}`); return !!now && flat(now.message.mes) !== said; };
            // the voices read afresh per line: one made meanwhile is used, one being made waited for, one removed falls back
            const voiceNow = async (speaker) => {
                const own = ownVoice(speaker);
                if (own && madeWhen.has(own)) await Promise.race([madeWhen.get(own), new Promise(r => setTimeout(r, PERSON_WAIT)), new Promise(r => stop.signal.addEventListener('abort', r, { once: true }))]);
                try { kept = await voices(); } catch { /* the voices read at the start stand */ }
                charVoice = charId && kept.has(charId) ? charId : null;
                return voiceFor(speaker);
            };
            const timed = async (v, l) => {
                const t0 = performance.now();
                const r = await speakLine(v, l.text, l.delivery, stop.signal);
                if (!r?.cached) notePace((performance.now() - t0) / 1000, Number(r?.seconds), l.text.length);
                return r;
            };
            const fetchLine = (l) => {
                const p = voiceNow(l.speaker).then(v => timed(v, l)).catch(async (e) => {
                    if (e?.status === 422 && !stop.signal.aborted) return { skipped: true };
                    if (e?.status !== 404 || stop.signal.aborted) throw e;
                    voicesChanged();
                    kept = await voices();
                    charVoice = charId && kept.has(charId) ? charId : null;
                    const v = voiceFor(l.speaker);
                    if (!v) throw new Error('no voice is kept any more: make the narrator\'s voice to read again');
                    return timed(v, l);
                });
                p.catch(() => {});
                return p;
            };
            // made one after another, never waiting on playback, until AHEAD lines wait behind the one playing
            const made = lines.map(() => { const m = {}; m.p = new Promise((res, rej) => { m.res = res; m.rej = rej; }); m.p.catch(() => {}); return m; });
            let playing = 0;
            let started = false;
            let producing = true;
            let madeCount = 0;
            let makingSince = 0;
            const lengths = [];
            let moved = null;
            const onwards = () => { const fn = moved; moved = null; fn?.(); };
            stop.signal.addEventListener('abort', onwards, { once: true });
            // a stop or a failure settles every line not made, so the player never waits on one that will not come
            const quit = (k, e) => { producing = false; for (let j = k; j < made.length; j++) made[j].rej(e); };
            void (async () => {
                for (let k = 0; k < lines.length; k++) {
                    while (started && k - playing > AHEAD && !stop.signal.aborted) await new Promise(r => { moved = r; });
                    if (stop.signal.aborted) return quit(k, stop.signal.reason);
                    makingSince = performance.now();
                    let r;
                    try { r = await fetchLine(lines[k]); } catch (e) { return quit(k, e); }
                    lengths[k] = r?.skipped ? 0 : Number(r?.seconds) || null;
                    madeCount = k + 1;
                    made[k].res(r);
                }
                producing = false;
            })();
            // how long playback started now would stall at worst, the lines not made yet costed at the learned pace
            const shortfall = () => {
                const rate = paceRate();
                if (!(rate > 1)) return 0;
                const perChar = pace.audio / pace.chars;
                const busy = (performance.now() - makingSince) / 1000;
                let ready = 0;
                let at = 0;
                let worst = 0;
                for (let k = 0; k < lines.length; k++) {
                    const guess = lines[k].text.length * perChar;
                    if (k >= madeCount) ready += Math.max(0, rate * guess - (k === madeCount ? busy : 0));
                    worst = Math.max(worst, ready - at);
                    at += k < madeCount ? lengths[k] ?? guess : guess;
                }
                return worst;
            };
            // slower than real time, the first line waits until the rest can play on without a pause, never past HEAD_MAX
            const headStart = async () => {
                const until = performance.now() + HEAD_MAX;
                for (;;) {
                    const left = until - performance.now();
                    const wait = shortfall();
                    if (left <= 0 || wait <= 0.25 || !producing || stop.signal.aborted || !mine()) return;
                    if (!reading.ahead) { reading.ahead = true; tell(); }
                    await Promise.race([
                        made[madeCount]?.p.catch(() => {}),
                        new Promise(r => { const t = setTimeout(r, Math.min(wait * 1000, left)); stop.signal.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true }); }),
                    ]);
                }
            };
            let garbled = 0;
            try {
                for (let i = 0; i < lines.length; i++) {
                    const { audio, mime, skipped } = await made[i].p;
                    if (stop.signal.aborted || !mine() || edited()) break;
                    if (!started) {
                        await headStart();
                        if (stop.signal.aborted || !mine() || edited()) break;
                        started = true;
                    }
                    playing = i;
                    onwards();
                    Object.assign(reading, { line: from + i + 1, preparing: false, ahead: false });
                    tell();
                    if (skipped) { garbled++; continue; }
                    await play(audio, stop.signal, null, mime);
                    if (stop.signal.aborted || !mine()) break;
                    spoken.push(lines[i].text);
                }
            } catch (e) {
                if (!stop.signal.aborted && e?.name !== 'AbortError' && mine()) toast(`Couldn't read aloud: ${await plainly(e)}`, 'error');
            } finally {
                if (garbled && mine()) toast(`Breeze TTS garbled ${garbled === 1 ? 'a line' : `${garbled} lines`} of that reply, so ${garbled === 1 ? 'it was' : 'they were'} skipped.`, 'info');
                release();
            }
        }

        // a chat's newest reply, read
        const readNewest = (chatId, character) => {
            const hit = lastReply(chatId);
            if (!hit) return toast('There is no reply on screen to read yet.', 'info');
            return readAloud({ chatId, seq: hit.seq, messageId: hit.id, message: hit.message, charId: character?.id || openCharId, charName: character?.name || hit.message?.name || '' });
        };

        const readingThis = (chatId, messageId) => !!reading.stop && reading.chatId === chatId && reading.messageId === messageId;
        ctx.ui.addAction('message', {
            id: 'read', label: 'Read Aloud', icon: 'fa-volume-high',
            when: ({ message }) => !message?.is_user && !!shown(message).trim(),
            run: ({ chatId, seq, messageId, message, character }) => (readingThis(chatId, messageId) ? stopReading()
                : readAloud({ chatId, seq, messageId, message, charId: character?.id || null, charName: character?.name || message?.name || '' })),
        });
        ctx.ui.addAction('composer', {
            id: 'stop', label: 'Stop Reading', icon: 'fa-volume-xmark',
            when: () => !!reading.stop,
            run: () => stopReading(),
        });

        ctx.events.on('generation.failed', ({ chatId }) => {
            const paused = resumeAfter?.key.startsWith(`${chatId}:`) ? resumeAfter : null;
            resumeAfter = null;
            const messageId = paused && Number(paused.key.slice(paused.key.lastIndexOf(':') + 1));
            const hit = paused && drawn.get(paused.key);
            if (hit) void readAloud({ chatId, seq: hit.seq, messageId, message: hit.message, charId: paused.charId, charName: paused.charName, auto: true, resume: true });
        });

        // each new reply, when the account asks for it; quiet when there is no voice to read with
        ctx.events.on('generation.ended', async ({ chatId, mode, seq, messageId }) => {
            if (!openChatId) openChatId = chatId;
            const paused = mode === 'continue' && resumeAfter?.key === `${chatId}:${messageId}` ? resumeAfter : null;
            resumeAfter = null;
            const reads = ctx.settings.get('autoRead') === true || !!paused;
            if (chatId !== openChatId || !Number.isInteger(messageId)) return;
            let hit = drawn.get(`${chatId}:${messageId}`);
            for (let i = 0; i < 30 && !hit; i++) { await new Promise(r => setTimeout(r, 100)); hit = drawn.get(`${chatId}:${messageId}`); }
            if (!hit || chatId !== openChatId || hit.message?.is_user) return;
            if (!reads) {
                const charId = openCharId;
                const [set, kind, kept] = await Promise.all([rulesFor(chatId).catch(() => null), cardKind(charId), voices().catch(() => null)]);
                // with no voice to read in, the model is not asked ahead of a reading that cannot happen
                if (!kept || !canRead(kept, charId)) return;
                if (set && needsStory(set, { scenario: kind === 'scenario', tone: toneOn() })) void storyFor(chatId, messageId, parsed(hit.html), charId, { makeVoices: namesSpeakers(set, { scenario: kind === 'scenario' }), sentences: bySentence(), set, charName: hit.message?.name || '', scenario: kind === 'scenario', tone: toneOn() }).catch(() => {});
                return;
            }
            void readAloud({ chatId, seq: hit.seq ?? seq, messageId, message: hit.message, charId: paused?.charId || openCharId, charName: paused?.charName || hit.message?.name || '', auto: true, resume: mode === 'continue' });
        });

        // a deleted character's voice is dropped by the server the next time the voices are read
        ctx.events.on('character.deleted', () => voicesChanged());

        // ======================================== a paragraph read on its own

        // the drawn blocks holding words, by tag and text, to find them again in the row the page built
        const blocksIn = (hit) => {
            if (!hit.blocks) {
                const { blocks, worded } = blocksOf(parsed(hit.html));
                hit.blocks = blocks.map((b, i) => (worded.has(i) ? { i, tag: String(b.tagName).toUpperCase(), text: flat(b.textContent) } : null)).filter(Boolean);
            }
            return hit.blocks;
        };
        const elementsIn = (root, out = []) => {
            for (const c of root.childNodes || []) if (c.nodeType === 1) { out.push(c); elementsIn(c, out); }
            return out;
        };
        const readBlock = (chatId, seq, messageId, message, para, block) => {
            if (readingThis(chatId, messageId) && reading.para === para) return stopReading();
            const hit = drawn.get(`${chatId}:${messageId}`);
            if (!hit || hit.message.mes !== shown(message)) return toast('This reply changed: read it from its menu.', 'info');
            return readAloud({ chatId, seq, messageId, message, charId: hit.charId ?? openCharId, charName: message?.name || '', para, mark: block });
        };
        // each block with words gets a button that reads just that block, found in the row by its tag and text
        ctx.hooks.add('message.enhance', ({ chatId, seq, messageId, el, message }) => {
            if (message?.is_user || !Number.isInteger(messageId)) return;
            const hit = drawn.get(`${chatId}:${messageId}`);
            if (!hit || hit.message.mes !== shown(message)) return;
            const want = blocksIn(hit);
            if (!want.length) return;
            const els = elementsIn(el);
            let at = 0;
            for (const b of want) {
                let k = at;
                while (k < els.length && !(String(els[k].tagName).toUpperCase() === b.tag && flat(els[k].textContent) === b.text)) k++;
                if (k >= els.length) continue;
                at = k + 1;
                const block = els[k];
                if ([...(block.childNodes || [])].some(c => c.classList?.contains('xbt-para-play'))) continue;
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'xbt-para-play';
                btn.title = 'Read this aloud';
                btn.setAttribute('aria-label', 'Read this paragraph aloud');
                btn.innerHTML = '<i class="fa-solid fa-volume-high" aria-hidden="true"></i>';
                btn.addEventListener('click', (e) => { e?.stopPropagation?.(); void readBlock(chatId, seq, messageId, message, b.i, block); });
                block.appendChild(btn);
            }
        });
        // on a phone the buttons show only while the window's switch is on
        const paintBlockPlay = () => document.documentElement?.classList.toggle('xbt-blocks-on', ctx.settings.get('blockPlay') === true);
        paintBlockPlay();

        // ======================================== the voice editor: the Voice tab and the voice dialog

        function mountVoiceEditor(pane, { voiceId, name, charId = null, look = 'tab', isCurrent = () => true, person = null }) {
            const forCard = !!charId;
            let kind = 'character';
            const scenario = () => !person && kind === 'scenario';
            // the card's kind, a canon segmented control drawn beside the name and under the band: the stylesheet shows one
            const kindSeg = (where) => (forCard && !person ? `<div class="cl-seg xbt-kind-seg is-${where}" role="group" aria-label="This card is" data-kind-seg="${where}">${[['character', 'Character'], ['scenario', 'Narrator or Scenario']].map(([v, l]) => `<button type="button" class="cl-seg-btn${kind === v ? ' active' : ''}" aria-pressed="${kind === v}" data-kind-pick="${v}">${l}</button>`).join('')}</div>` : '');
            const input = look === 'dialog' ? 'cl-input' : 'glass-input';
            const who = nameOf(voiceId, name);
            const Who = Name(voiceId, name);
            let alive = true;
            const own = new AbortController();
            let auditioning = null;
            let defaultPrompt = '';
            let card = null;
            let kept = null;
            let editorOpen = false;
            // the takes of the newest audition, by their number
            let takeAudio = new Map();
            const live = () => alive && isCurrent();
            let narratorKept = false;
            const keptNarrator = () => narratorKept;
            // the pane hidden or swapped for another character: its sound and its audition stop
            const stopWork = () => { auditioning?.abort(); if (player.owner && pane.contains(player.owner)) silence(); };
            const watch = typeof ResizeObserver === 'function' ? new ResizeObserver(([e]) => { if (!e.contentRect.width && !e.contentRect.height) stopWork(); }) : null;
            watch?.observe(pane);
            pane.innerHTML = `<div class="xbt-voice"><span class="xbt-status">Reading ${esc(who)}'s voice...</span></div>`;

            // the one line under the band: what the voice is for, as the card's kind says
            const noteOf = () => {
                if (scenario()) return `${kept ? 'This take narrates its chats.' : 'Once kept, this voice narrates its chats.'} The people of its story get voices of their own while you are in a chat: make or change them in its Breeze TTS window.`;
                if (forCard && !person) return kept ? 'Their quoted lines are read from this take, so the voice stays the same.' : 'Once kept, this voice reads their quoted lines.';
                return kept ? `${Who}'s lines are read from this take, so the voice stays the same.` : '';
            };
            const bandHtml = () => `
                <div class="settings-band${kept ? ' is-ok' : ''} xbt-band" role="status">
                    <i class="fa-solid fa-fw ${kept ? 'fa-microphone-lines' : 'fa-microphone-slash'} settings-band-icon" aria-hidden="true"></i>
                    <div class="settings-band-text">
                        <div class="xbt-band-head"><span class="settings-band-when xbt-band-title">${kept ? `${esc(Who)}'s voice` : `${esc(Who)} has no voice yet`}</span>${kindSeg('inline')}</div>
                        <span class="settings-band-sub">${kept ? esc(kept.description) : scenario() ? `Describe the voice that narrates ${esc(who)}'s chats, audition four takes, and keep the one that fits.` : `Describe how ${esc(who)} sounds, audition four takes, and keep the one that fits.`}</span>
                        ${kept ? `<div class="xbt-band-verbs">
                            <button type="button" class="cl-btn cl-btn-sm cl-btn-secondary" data-play-kept><i class="fa-solid fa-play" aria-hidden="true"></i> Play</button>
                            <button type="button" class="cl-btn cl-btn-sm cl-btn-secondary${editorOpen ? ' is-active' : ''}" data-change aria-expanded="${editorOpen}"><i class="fa-solid fa-pen" aria-hidden="true"></i> Change Voice</button>
                            <button type="button" class="cl-btn cl-btn-sm cl-btn-danger-hover" data-remove aria-label="Remove ${esc(who)}'s voice"><i class="fa-solid fa-trash" aria-hidden="true"></i><span class="xbt-verb-word"> Remove</span></button>
                        </div>` : ''}
                    </div>
                </div>
                ${kindSeg('under')}
                ${noteOf() ? `<p class="xbt-hint xbt-band-note">${esc(noteOf())}</p>` : ''}`;

            const fieldsHtml = () => (card?.fields || []).map(f => `
                <label class="xbt-check${f.chars ? '' : ' is-off'}"><input type="checkbox" data-field="${esc(f.id)}"${f.on && f.chars ? ' checked' : ''}${f.chars ? '' : ' disabled'}>
                    <span class="xbt-check-name">${esc(f.label)}</span><span class="xbt-hint">${f.chars ? `${f.chars.toLocaleString()} characters` : 'empty'}</span></label>`).join('');

            const paint = () => {
                if (!live()) return;
                pane.innerHTML = `
                    <div class="xbt-voice">
                        <div data-band>${bandHtml()}</div>
                        <div class="xbt-editor${kept && !editorOpen ? ' cl-hidden' : ''}" data-editor>
                            <h3 class="section-h3 xbt-h"><i class="fa-solid fa-pen-nib u-icon-lead" aria-hidden="true"></i>Describe</h3>
                            <label class="xbt-label">How ${esc(who)} sounds
                                <textarea class="${input} xbt-desc" rows="3" maxlength="800" data-desc
                                    placeholder="Gender, age, timbre, pitch, accent, pace, mood."></textarea>
                            </label>
                            ${forCard ? `
                            <div class="xbt-row">
                                <button type="button" class="cl-btn cl-btn-sm cl-btn-secondary" data-describe><i class="fa-solid fa-wand-magic-sparkles" aria-hidden="true"></i> ${person ? 'Write from the Story' : 'Write from the Card'}</button>
                                <span class="xbt-status" data-describe-status role="status"></span>
                            </div>
                            <details class="cl-cwin-fold xbt-fold">
                                <summary class="cl-cwin-fold-summary"><i class="fa-solid fa-chevron-right" aria-hidden="true"></i><span>What the model reads</span><span class="cl-cwin-fold-hint" data-fold-hint></span></summary>
                                <div class="cl-cwin-fold-body xbt-fold-body">
                                    <div class="xbt-fields" data-fields>${fieldsHtml()}</div>
                                    <label class="xbt-label">The prompt
                                        <textarea class="${input} xbt-prompt" rows="6" data-prompt></textarea>
                                    </label>
                                    <div class="xbt-row"><span class="xbt-hint">Used for every character's description.</span><button type="button" class="cl-btn cl-btn-sm cl-btn-secondary" data-reset-prompt>Reset the Prompt</button></div>
                                </div>
                            </details>` : `
                            <div class="xbt-row xbt-presets"><span class="xbt-hint">Start from:</span>${NARRATOR_PRESETS.map((p, i) => `<button type="button" class="cl-btn cl-btn-sm cl-btn-secondary" data-preset="${i}">${esc(p.label)}</button>`).join('')}</div>`}
                            <h3 class="section-h3 xbt-h"><i class="fa-solid fa-headphones u-icon-lead" aria-hidden="true"></i>Audition</h3>
                            <label class="xbt-label">A line to say
                                <input type="search" autocomplete="one-time-code" data-escape-keeps enterkeyhint="done" class="${input}" maxlength="300" data-sample>
                            </label>
                            <div class="xbt-row">
                                <button type="button" class="cl-btn cl-btn-sm cl-btn-primary" data-audition><i class="fa-solid fa-headphones" aria-hidden="true"></i> Audition 4 Takes</button>
                                <button type="button" class="cl-btn cl-btn-sm cl-btn-danger-hover cl-hidden" data-stop-audition><i class="fa-solid fa-stop" aria-hidden="true"></i> Stop</button>
                                <span class="xbt-status" data-audition-status role="status"></span>
                            </div>
                            <ol class="xbt-takes" data-takes></ol>
                        </div>
                    </div>`;
                const desc = $('[data-desc]');
                desc.value = kept?.description || person?.voice || '';
                $('[data-sample]').value = kept?.sample || person?.line || card?.sample || 'The rain had not stopped for three days, and the old road to the harbour was little more than mud.';
                if (forCard) $('[data-prompt]').value = ctx.settings.get('describePrompt') || defaultPrompt;
                CoreAPI.fitTextarea?.(desc);
                syncDescribe();
            };
            const $ = (sel) => pane.querySelector(sel);
            const status = (sel, text, kind = '') => {
                const el = $(sel);
                if (!el || !live()) return;
                el.textContent = text;
                el.classList.toggle('is-error', kind === 'error');
                el.classList.toggle('is-busy', kind === 'busy');
            };
            // Write from the Card asks only when a ticked field has text
            const syncDescribe = () => {
                if (!forCard) return;
                const ticked = [...pane.querySelectorAll('[data-field]:checked')];
                const hint = $('[data-fold-hint]');
                if (hint) hint.textContent = `${ticked.length} field${ticked.length === 1 ? '' : 's'} and the prompt`;
                const btn = $('[data-describe]');
                if (!btn) return;
                const anyText = (card?.fields || []).some(f => f.chars);
                btn.disabled = !ticked.length;
                if (!anyText) status('[data-describe-status]', 'This card has no text to read: write the voice yourself.');
                else if (!ticked.length) status('[data-describe-status]', 'Tick a field under What the model reads.');
                else if ($('[data-describe-status]')?.textContent.startsWith('Tick')) status('[data-describe-status]', '');
            };

            const takeRow = (n) => `
                <li class="xbt-take" data-take-row="${n}">
                    <button type="button" class="cl-btn cl-btn-sm cl-btn-secondary xbt-take-play" data-play-take="${n}" aria-label="Play take ${n}" disabled><i class="fa-solid fa-play" aria-hidden="true"></i></button>
                    <span class="xbt-take-name">Take ${n}</span>
                    <span class="xbt-take-state" data-take-state="${n}">waiting</span>
                </li>`;

            // the nearest scrolling ancestor, whose scroll keeps the takes under the pointer
            const scrollerOf = (el) => {
                for (let e = el?.parentElement; e && e !== document.body; e = e.parentElement) {
                    const o = typeof getComputedStyle === 'function' ? getComputedStyle(e).overflowY : '';
                    if (o === 'auto' || o === 'scroll') return e;
                }
                return null;
            };
            let keeping = false;
            const keep = async (take, n) => {
                if (keeping) return;
                keeping = true;
                pane.querySelectorAll('[data-keep]').forEach((k) => { k.disabled = true; });
                try {
                    kept = await keepVoice(voiceId, take, name);
                    if (!live()) return;
                    editorOpen = !$('[data-editor]').classList.contains('cl-hidden');
                    const anchor = $('[data-takes]');
                    const before = anchor?.getBoundingClientRect?.().top ?? 0;
                    $('[data-band]').innerHTML = bandHtml();
                    const moved = (anchor?.getBoundingClientRect?.().top ?? 0) - before;
                    const scroller = moved ? scrollerOf(anchor) : null;
                    if (scroller) scroller.scrollTop += moved;
                    pane.querySelectorAll('[data-take-state]').forEach((el) => {
                        const mine = el.closest('.xbt-take')?.dataset.take === take;
                        const row = el.closest('.xbt-take');
                        row.classList.toggle('is-kept', mine);
                        const btn = el.querySelector('[data-keep]');
                        if (mine) el.innerHTML = '<span class="cl-tag cl-tag-success"><i class="fa-solid fa-check" aria-hidden="true"></i> Kept</span>';
                        else if (!btn && row.dataset.take) el.innerHTML = keepButtonHtml(Number(el.dataset.takeState));
                    });
                    status('[data-describe-status]', '');
                    syncDescribe();
                    if (!auditioning) status('[data-audition-status]', '');
                    toast(`${Who}'s voice is kept.`, 'success');
                } catch (e) {
                    toast(`Not kept: ${e.message}`, 'error');
                } finally {
                    keeping = false;
                    pane.querySelectorAll('[data-keep]').forEach((k) => { k.disabled = false; });
                }
            };
            const keepButtonHtml = (n) => `<button type="button" class="cl-btn cl-btn-sm cl-btn-secondary" data-keep="${n}" aria-label="Keep take ${n}"><i class="fa-solid fa-check" aria-hidden="true"></i> Keep</button>`;

            const audition = async () => {
                if (auditioning) return;
                const description = $('[data-desc]').value.trim();
                const text = $('[data-sample]').value.trim();
                if (!description) return status('[data-audition-status]', `Describe how ${who} sounds first.`, 'error');
                if (!text) return status('[data-audition-status]', 'Write a line for the voice to say.', 'error');
                auditioning = new AbortController();
                const go = $('[data-audition]');
                go.disabled = true;
                $('[data-stop-audition]').classList.remove('cl-hidden');
                const list = $('[data-takes]');
                list.innerHTML = Array.from({ length: TAKES }, (_, i) => takeRow(i + 1)).join('');
                list.querySelector('[data-take-state="1"]').textContent = 'making...';
                // the four rows brought into view at once, so no take lands out of sight
                list.lastElementChild?.scrollIntoView?.({ block: 'nearest' });
                takeAudio = new Map();
                let n = 0;
                status('[data-audition-status]', `Making take 1 of ${TAKES}...`, 'busy');
                try {
                    for await (const line of auditionVoice(description, text, auditioning.signal)) {
                        if (!live()) break;
                        if (line.error) throw new Error(line.error);
                        if (line.done) break;
                        n++;
                        takeAudio.set(n, { audio: line.audio, mime: line.mime });
                        const row = list.querySelector(`[data-take-row="${n}"]`);
                        row.dataset.take = line.take;
                        row.querySelector('[data-play-take]').disabled = false;
                        row.querySelector('[data-take-state]').innerHTML = keepButtonHtml(n);
                        const nextState = list.querySelector(`[data-take-state="${n + 1}"]`);
                        if (nextState) nextState.textContent = 'making...';
                        status('[data-audition-status]', n < TAKES ? `Making take ${n + 1} of ${TAKES}...` : list.querySelector('.is-kept') ? '' : 'Play the takes, then keep one.', n < TAKES ? 'busy' : '');
                    }
                } catch (e) {
                    if (e?.name === 'AbortError') status('[data-audition-status]', n ? 'Stopped.' : '');
                    else status('[data-audition-status]', `${n ? `Stopped after take ${n}` : 'Couldn\'t make the takes'}: ${await plainly(e)}`, 'error');
                } finally {
                    auditioning = null;
                    if (live()) {
                        list.querySelectorAll('.xbt-take').forEach((row) => { if (!row.dataset.take) row.remove(); });
                        go.disabled = false;
                        $('[data-stop-audition]').classList.add('cl-hidden');
                    }
                }
            };

            const on = { signal: own.signal };
            pane.addEventListener('click', async (ev) => {
                const b = ev.target.closest('button');
                if (!b || !live()) return;
                const d = b.dataset;
                if (d.kindPick !== undefined) {
                    if (d.kindPick === kind) return;
                    try { kind = await setCardKind(charId, d.kindPick); } catch (e) { toast(`Couldn't change it: ${e.message}`, 'error'); return; }
                    if (!live()) return;
                    const where = b.closest('[data-kind-seg]')?.dataset.kindSeg;
                    $('[data-band]').innerHTML = bandHtml();
                    $(`[data-kind-seg="${where}"] [data-kind-pick="${kind}"]`)?.focus();
                    return;
                }
                if (d.playKept !== undefined) {
                    try { const v = await call(`/voices/${encodeURIComponent(voiceId)}`); await preview(v.audio, b, v.mime); } catch (e) { toast(`Couldn't play the voice: ${e.message}`, 'error'); }
                } else if (d.change !== undefined) {
                    editorOpen = !editorOpen;
                    $('[data-editor]').classList.toggle('cl-hidden', !editorOpen);
                    if (editorOpen) CoreAPI.fitTextarea?.($('[data-desc]'));
                    b.classList.toggle('is-active', editorOpen);
                    b.setAttribute('aria-expanded', String(editorOpen));
                } else if (d.remove !== undefined) {
                    const yes = await CoreAPI.showConfirm({ title: `Remove ${who}'s voice?`, message: `Its audio is deleted. ${voiceId === 'narrator' ? 'Until you keep another take, narration is read in the character\'s voice, or not at all when the character has none.' : (scenario() ? (keptNarrator() ? `Your narrator reads ${name}'s chats until you keep another take.` : `Nothing narrates ${name}'s chats until you keep another take or make the narrator's voice.`) : kept && keptNarrator() ? `The narrator reads ${name}'s lines until you keep another take.` : `${name}'s lines are not read until you keep another take or make the narrator's voice.`)}`, confirmLabel: 'Remove', danger: true });
                    if (!yes) return;
                    if (reading.stop) stopReading();
                    try {
                        await removeVoice(voiceId);
                        kept = null;
                        editorOpen = false;
                        paint();
                        toast(`${Who}'s voice is removed.`, 'success');
                    } catch (e) { toast(`Couldn't remove the voice: ${e.message}`, 'error'); }
                } else if (d.describe !== undefined) {
                    const fields = [...pane.querySelectorAll('[data-field]:checked')].map(i => i.dataset.field);
                    const desc = $('[data-desc]');
                    if (desc.value.trim() && !await CoreAPI.showConfirm({ title: 'Replace the description?', message: `Your model writes a new one from the ${person ? 'story' : 'card'}, in place of what is there now.`, confirmLabel: 'Replace' })) return;
                    b.disabled = true;
                    status('[data-describe-status]', 'Writing...', 'busy');
                    try {
                        const out = await describeVoice(charId, fields, $('[data-prompt]').value, person ? { name, lines: person.lines || [], ...(person.chatId ? { chatId: person.chatId } : {}) } : undefined);
                        if (!live()) return;
                        desc.value = out.description;
                        CoreAPI.fitTextarea?.(desc);
                        status('[data-describe-status]', 'Written: edit it as you like, then audition.');
                    } catch (e) {
                        status('[data-describe-status]', `Couldn't write it: ${e.message}`, 'error');
                    } finally { if (live()) syncDescribe(); }
                } else if (d.resetPrompt !== undefined) {
                    $('[data-prompt]').value = defaultPrompt;
                    ctx.settings.set('describePrompt', '');
                } else if (d.preset !== undefined) {
                    const desc = $('[data-desc]');
                    const text = NARRATOR_PRESETS[Number(d.preset)].text;
                    if (desc.value.trim() && !NARRATOR_PRESETS.some(p => p.text === desc.value.trim()) && !await CoreAPI.showConfirm({ title: 'Replace the description?', message: 'The preset takes the place of what you wrote.', confirmLabel: 'Replace' })) return;
                    desc.value = text;
                    CoreAPI.fitTextarea?.(desc);
                } else if (d.playTake !== undefined) {
                    void preview(takeAudio.get(Number(d.playTake))?.audio, b.closest('.xbt-take'), takeAudio.get(Number(d.playTake))?.mime).catch(err => toast(err.message, 'error'));
                } else if (d.keep !== undefined) {
                    void keep(b.closest('.xbt-take').dataset.take, Number(d.keep));
                } else if (d.audition !== undefined) {
                    void audition();
                } else if (d.stopAudition !== undefined) {
                    auditioning?.abort();
                }
            }, on);
            pane.addEventListener('change', async (ev) => {
                if (ev.target.matches?.('[data-field]')) syncDescribe();
                else if (ev.target.matches?.('[data-prompt]')) ctx.settings.set('describePrompt', ev.target.value.trim() === defaultPrompt.trim() ? '' : ev.target.value);
            }, on);
            pane.addEventListener('input', (ev) => { if (ev.target.matches?.('[data-desc]')) CoreAPI.fitTextarea?.(ev.target); }, on);

            const repaintKept = async () => {
                if (!live()) return;
                try { kept = (await voices()).get(voiceId) || null; } catch { return; }
                const band = $('[data-band]');
                if (band) band.innerHTML = bandHtml();
            };
            voiceWatchers.add(repaintKept);

            void (async () => {
                try {
                    const all = await voices();
                    kept = all.get(voiceId) || null;
                    narratorKept = all.has('narrator');
                    if (forCard) {
                        card = await call(`/cards/${encodeURIComponent(charId)}`);
                        defaultPrompt = card.prompt;
                        kind = card.kind || 'character';
                    }
                    paint();
                } catch (e) {
                    if (live()) pane.innerHTML = `<div class="xbt-voice"><span class="xbt-status is-error">Couldn't read ${esc(who)}'s voice: ${esc(e.message)}</span></div>`;
                }
            })();
            return {
                dispose: () => { alive = false; own.abort(); stopWork(); watch?.disconnect(); voiceWatchers.delete(repaintKept); },
            };
        }

        let tabEditor = null;
        ctx.ui.contribute('character.details.tab', {
            id: 'voice',
            label: 'Voice',
            icon: 'fa-microphone-lines',
            render: (pane, { character, isCurrent }) => {
                tabEditor?.dispose();
                tabEditor = mountVoiceEditor(pane, { voiceId: character.id, name: character.name || 'This character', charId: character.id, isCurrent });
            },
        });

        // one dialog for any voice made from the window or the settings: the narrator's, or a character's
        let dialogEditor = null;
        const voiceDialog = ctx.ui.dialog({
            id: 'voice', label: 'Voice', icon: 'fa-microphone-lines', className: 'xbt-voice-content', size: true, min: { w: 480, h: 520 },
            onClose: () => { dialogEditor?.dispose(); dialogEditor = null; },
        });
        const openVoice = (voiceId, name, charId = null, person = null) => {
            const body = voiceDialog.open({ title: voiceId === 'narrator' ? 'The Narrator\'s Voice' : `${name}'s Voice` });
            dialogEditor?.dispose();
            dialogEditor = mountVoiceEditor(body, { voiceId, name, charId, look: 'dialog', person });
        };

        // ======================================== your model's instructions: what it is told, the reader's to rewrite

        const INSTRUCTIONS = [['storyPrompt', 'story', 'Saying who speaks and how', 'Each reply your rules or the tone ask about.'], ['findPrompt', 'find', 'Finding the people', 'Find the People in This Chat, and people a name label brings in.']];
        let shippedRead = null;
        const shipped = () => (shippedRead ||= call('/prompts').catch((e) => { shippedRead = null; throw e; }));
        let instructionsBody = null;
        const saveInstructions = (words) => {
            for (const [key, which] of INSTRUCTIONS) {
                const box = instructionsBody?.querySelector(`[data-instr="${key}"]`);
                if (box && words) ctx.settings.set(key, !box.value.trim() || box.value.trim() === String(words[which] || '').trim() ? '' : box.value);
            }
        };
        let instructionsWords = null;
        const instructionsDialog = ctx.ui.dialog({
            id: 'instructions', label: 'Your Model\'s Instructions', icon: 'fa-pen-to-square', className: 'xbt-instructions-content',
            onClose: () => { saveInstructions(instructionsWords); instructionsBody = null; },
        });
        async function openInstructions() {
            const body = instructionsDialog.open({ title: 'Your Model\'s Instructions' });
            instructionsBody = body;
            body.innerHTML = '<div class="xbt-instructions"><span class="xbt-status">Reading the instructions...</span></div>';
            try { instructionsWords = await shipped(); } catch (e) { body.innerHTML = `<div class="xbt-instructions"><span class="xbt-status is-error">Couldn't read them: ${esc(e.message)}</span></div>`; return; }
            if (instructionsBody !== body) return;
            body.innerHTML = `<div class="xbt-instructions">
                <p class="xbt-intro">What your model is told for Breeze TTS. The reply goes after your words as data, with the shape of the answer, so an edit changes what your model does, never how its answer is read.</p>
                ${INSTRUCTIONS.map(([key, , label, hint]) => `<label class="xbt-label">${esc(label)}
                    <textarea class="cl-input xbt-prompt" rows="8" data-instr="${key}" spellcheck="false"></textarea>
                </label>
                <div class="xbt-row"><span class="xbt-hint">${esc(hint)}</span><button type="button" class="cl-btn cl-btn-sm cl-btn-secondary" data-instr-reset="${key}">Reset These Instructions</button></div>`).join('')}
            </div>`;
            for (const [key, which] of INSTRUCTIONS) body.querySelector(`[data-instr="${key}"]`).value = ctx.settings.get(key) || instructionsWords[which] || '';
            body.addEventListener('click', (ev) => {
                const b = ev.target.closest?.('[data-instr-reset]');
                if (!b) return;
                const [key, which] = INSTRUCTIONS.find(([k]) => k === b.dataset.instrReset);
                body.querySelector(`[data-instr="${key}"]`).value = instructionsWords[which] || '';
                ctx.settings.set(key, '');
            });
            body.addEventListener('change', (ev) => { if (ev.target.matches?.('[data-instr]')) saveInstructions(instructionsWords); });
        }

        // ======================================== the speech rules dialog: the account's rules, or one chat's own

        let rulesDirty = () => false;
        let rulesUnfollow = () => {};
        let rulesOpened = null;
        const rulesDialog = ctx.ui.dialog({
            id: 'speech-rules', label: 'Speech Rules', icon: 'fa-quote-left', className: 'xbt-rules-content', size: true, min: { w: 640, h: 480 },
            canClose: async () => !rulesDirty() || CoreAPI.showConfirm({ title: 'Discard your changes?', message: 'The speech rules have edits that are not saved.', confirmLabel: 'Discard', danger: true }),
            onClose: () => { rulesOpened = null; rulesDirty = () => false; rulesUnfollow(); rulesUnfollow = () => {}; },
        });

        async function openRules(chatId = null) {
            const body = rulesDialog.open({ title: chatId ? 'Speech Rules for This Chat' : 'Your Speech Rules' });
            const opened = {};
            rulesOpened = opened;
            body.innerHTML = '<div class="xbt-rules"><span class="xbt-status">Reading the rules...</span></div>';
            let saved, draft;
            try { saved = chatId ? (await chatRules(chatId)) || await ruleSet() : await ruleSet(); draft = structuredClone(saved); } catch (e) { body.innerHTML = `<div class="xbt-rules"><span class="xbt-status is-error">Couldn't read the rules: ${esc(e.message)}</span></div>`; return; }
            const same = (a, b) => JSON.stringify(normalizeSet(a)) === JSON.stringify(normalizeSet(b));
            rulesDirty = () => !same(draft, saved);
            // the preview reads the open chat's card and voices, and the story's answer for its reply when one is kept
            const lookChar = openCharId;
            let [lookVoices, lookKind, lookCast] = await Promise.all([voices().catch(() => new Map()), cardKind(lookChar), (chatId || openChatId) ? castOf(chatId || openChatId).catch(() => ({ people: [], colours: [] })) : Promise.resolve({ people: [], colours: [] })]);
            const lookColours = lookCast.colours;
            const lookCanon = canonOf(lookCast.people);
            const knownColours = (lookCast.colours || []).map(c => [String(c?.name || ''), colorOf(c?.color)]).filter(([n, hex], i, all) => n && hex && all.findIndex(([m]) => m.toLowerCase() === n.toLowerCase()) === i);
            if (rulesOpened !== opened) return;
            const followVoices = () => void voices().then((v) => { lookVoices = v; preview(); }).catch(() => {});
            voiceWatchers.add(followVoices);
            const unfollow = () => voiceWatchers.delete(followVoices);
            rulesUnfollow = unfollow;
            let lookStory = null;
            let asking = '';
            let peeked = '';
            let templateHint = '';
            const WHY_PATTERN = 'Write a valid pattern: as it is, the rule never matches.';
            const WHY_COLOUR = 'Pick a colour: without one, the rule never matches.';
            const whyOf = (c) => ({ pattern: WHY_PATTERN, color: WHY_COLOUR })[whyNever(c)] || '';
            const conditionHtml = (c, ri, ci) => {
                const def = CONDITIONS.find(d => d.kind === c.kind);
                const why = whyOf(c);
                return `<span class="xbt-cond">
                    <select class="cl-select-fluid" data-cond-kind="${ri}:${ci}" aria-label="Condition">${CONDITIONS.map(d => `<option value="${d.kind}"${d.kind === c.kind ? ' selected' : ''}>${esc(d.label)}</option>`).join('')}</select>
                    <span class="xbt-cond-input">${def?.value ? `<input type="search" autocomplete="one-time-code" data-escape-keeps class="cl-input xbt-cond-value${why ? ' is-invalid' : ''}" data-cond-value="${ri}:${ci}" value="${esc(c.value || '')}" placeholder="${c.kind === 'color' ? DEFAULT_COLOR : c.kind === 'label' ? 'Any name' : 'A pattern'}" aria-label="${c.kind === 'color' ? 'Colour' : c.kind === 'label' ? 'Name' : 'Pattern'}"${c.kind === 'label' ? ' title="Empty matches any name. {{char}} matches the character."' : ' spellcheck="false" autocapitalize="off"'}>` : ''}
                    ${c.kind === 'color' ? `<input type="color" class="xbt-swatch" data-cond-swatch="${ri}:${ci}" value="${esc(colorOf(c.value) || DEFAULT_COLOR)}" aria-label="Pick the colour">` : ''}</span>
                    <button type="button" class="cl-btn cl-btn-sm cl-btn-secondary xbt-icon-btn" data-cond-remove="${ri}:${ci}" aria-label="Remove this condition"><i class="fa-solid fa-xmark" aria-hidden="true"></i></button>
                    ${c.kind === 'color' && knownColours.length ? `<span class="xbt-colour-chips">${knownColours.map(([n, hex]) => `<button type="button" class="cl-btn cl-btn-sm cl-btn-secondary xbt-colour-chip${colorOf(c.value) === hex ? ' is-on' : ''}" data-cond-pick="${ri}:${ci}" data-colour="${hex}" aria-pressed="${colorOf(c.value) === hex}" aria-label="${esc(n)}'s colour">${esc(n)}</button>`).join('')}</span>` : ''}
                    <span class="xbt-status is-error xbt-cond-why${why ? '' : ' cl-hidden'}" data-cond-why="${ri}:${ci}">${esc(why)}</span>
                </span>`;
            };
            const named = (sp) => !SPEAKERS.some(([v]) => v === sp);
            const footer = () => {
                const st = body.querySelector('[data-rules-status]');
                if (st) { st.textContent = rulesDirty() ? 'Unsaved changes' : st.dataset.saved ? 'Saved.' : ''; st.classList.remove('is-error'); }
                const cancel = body.querySelector('[data-cancel]');
                if (cancel) cancel.textContent = rulesDirty() ? 'Cancel' : 'Close';
            };
            const paint = ({ reveal = -1 } = {}) => {
                const scrollTop = body.querySelector('.xbt-rules-scroll')?.scrollTop || 0;
                const focused = document.activeElement && body.contains(document.activeElement) ? Object.entries(document.activeElement.dataset || {})[0] : null;
                const previewOpen = !!body.querySelector('[data-preview-box]')?.open;
                body.innerHTML = `
                    <div class="xbt-rules">
                        <div class="xbt-rules-scroll">
                            <p class="xbt-intro">${chatId ? 'Who reads what in this chat only.' : 'Who reads what in every chat without rules of its own.'} The first rule that matches wins.</p>
                            <div class="xbt-row xbt-template">
                                <select class="cl-select-fluid" data-template aria-label="Start from a template"><option value="">Start from a Template...</option>${TEMPLATES.map(t => `<option value="${t.id}">${esc(t.name)}</option>`).join('')}</select>
                                ${templateHint ? `<span class="xbt-hint">${esc(templateHint)}</span>` : ''}
                            </div>
                            <ol class="xbt-rule-list">${draft.rules.map((r, ri) => `
                                <li class="xbt-rule" data-rule="${ri}">
                                    <div class="xbt-rule-head">
                                        <span class="xbt-rule-n">Rule ${ri + 1}</span>
                                        <button type="button" class="cl-btn cl-btn-sm cl-btn-secondary xbt-icon-btn" data-up="${ri}" aria-label="Move up"${ri === 0 ? ' disabled' : ''}><i class="fa-solid fa-arrow-up" aria-hidden="true"></i></button>
                                        <button type="button" class="cl-btn cl-btn-sm cl-btn-danger-hover xbt-icon-btn" data-remove="${ri}" aria-label="Remove rule ${ri + 1}"><i class="fa-solid fa-trash" aria-hidden="true"></i></button>
                                    </div>
                                    <div class="xbt-rule-line"><span class="xbt-word">Text</span>${r.when.map((c, ci) => conditionHtml(c, ri, ci)).join('<span class="xbt-word">and</span>')}
                                        <button type="button" class="cl-btn cl-btn-sm cl-btn-secondary" data-cond-add="${ri}"><i class="fa-solid fa-plus" aria-hidden="true"></i> Add a Condition</button></div>
                                    <div class="xbt-rule-line">
                                        <span class="xbt-word">is read by</span>
                                        <select class="cl-select-fluid" data-speaker="${ri}" aria-label="Read by">${SPEAKERS.map(([v, l]) => `<option value="${v}"${r.speaker === v ? ' selected' : ''}>${esc(l)}</option>`).join('')}<option value="named"${named(r.speaker) ? ' selected' : ''}>A Named Speaker</option></select>
                                        ${named(r.speaker) ? `<input type="search" autocomplete="one-time-code" data-escape-keeps class="cl-input xbt-cond-value" data-speaker-name="${ri}" value="${esc(r.speaker === NAMED_BLANK ? '' : r.speaker)}" placeholder="Their name" aria-label="Their name">` : ''}
                                    </div>
                                    ${named(r.speaker) ? '<span class="xbt-hint">A named speaker reads in a voice of their own once one is kept for them, and in the narrator\'s until then.</span>' : ''}
                                    ${r.speaker === '{{story}}' ? `<span class="xbt-hint">Your model says who speaks, once per reply${autoVoices() ? ', and each person gets a voice made from how the story describes them' : ''}.</span>` : ''}
                                    ${r.speaker === 'skip' ? '' : `<input type="search" autocomplete="one-time-code" data-escape-keeps class="cl-input xbt-delivery" data-delivery="${ri}" value="${esc(r.delivery || '')}" maxlength="200" placeholder="How it is said: whispered, angry..." aria-label="How it is said">`}
                                </li>`).join('')}
                            </ol>
                            <div class="xbt-row"><button type="button" class="cl-btn cl-btn-sm cl-btn-secondary" data-add><i class="fa-solid fa-plus" aria-hidden="true"></i> Add a Rule</button></div>
                            <div class="xbt-row xbt-fallback">
                                <span class="xbt-word">Text no rule claims is</span>
                                <select class="cl-select-fluid" data-fallback aria-label="Text no rule claims">
                                    <option value="narrator"${draft.fallback !== 'skip' ? ' selected' : ''}>Read by the Narrator</option>
                                    <option value="skip"${draft.fallback === 'skip' ? ' selected' : ''}>Not Read</option>
                                </select>
                            </div>
                            <label class="xbt-label">Leave out when reading
                                <input type="search" autocomplete="one-time-code" data-escape-keeps class="cl-input" data-ignore value="${esc((draft.ignore || []).join(' '))}" maxlength="400" placeholder="* ~ (OOC)" spellcheck="false" autocapitalize="off">
                            </label>
                            <span class="xbt-hint">Characters, words or /patterns/, separated by spaces, that are never sent to the voice.</span>
                            <details class="cl-cwin-fold xbt-fold" data-preview-box${previewOpen ? ' open' : ''}>
                                <summary class="cl-cwin-fold-summary"><i class="fa-solid fa-chevron-right" aria-hidden="true"></i><span>Try the rules on the newest reply</span><span class="cl-cwin-fold-hint">who reads what</span></summary>
                                <div class="cl-cwin-fold-body"><div class="xbt-row cl-hidden" data-ask-row><button type="button" class="cl-btn cl-btn-sm cl-btn-secondary" data-ask><i class="fa-solid fa-wand-magic-sparkles" aria-hidden="true"></i> <span data-ask-label>Ask Your Model</span></button><span class="xbt-status" data-ask-status role="status"></span></div><ol class="xbt-preview" data-preview></ol></div>
                            </details>
                        </div>
                        <div class="xbt-foot">
                            <span class="xbt-status" data-rules-status role="status"></span>
                            <button type="button" class="cl-btn cl-btn-secondary" data-cancel>Close</button>
                            <button type="button" class="cl-btn cl-btn-primary" data-save>Save the Rules</button>
                        </div>
                    </div>`;
                body.querySelectorAll('select').forEach(sel => CoreAPI.initCustomSelect(sel));
                // each person's dot takes their colour, a value from the chat, never a fixed one
                body.querySelectorAll('[data-cond-pick]').forEach(chip => chip.style.setProperty('--xbt-dot', chip.dataset.colour));
                // the preview is filled before the scroll comes back, so the place being read stays put
                if (previewOpen) preview();
                const scroller = body.querySelector('.xbt-rules-scroll');
                if (scroller) scroller.scrollTop = scrollTop;
                if (reveal >= 0) body.querySelector(`[data-rule="${reveal}"]`)?.scrollIntoView?.({ block: 'nearest' });
                if (focused) body.querySelector(`[data-${focused[0].replace(/[A-Z]/g, c => `-${c.toLowerCase()}`)}="${focused[1]}"]`)?.focus?.();
                footer();
            };
            const at = (v) => v.split(':').map(Number);
            const preview = () => {
                const list = body.querySelector('[data-preview]');
                if (!list) return;
                const hit = lastReply(chatId || openChatId);
                if (!hit) { list.innerHTML = '<li class="xbt-hint">Open a chat with a reply on screen to try the rules on it.</li>'; return; }
                const set = normalizeSet(draft);
                const env = { charName: hit.message?.name || '', scenario: lookKind === 'scenario', tone: toneOn() };
                const wants = needsStory(set, env);
                const { digest } = wants ? storyRequest(hit.el, { set, charName: env.charName, scenario: env.scenario, tone: env.tone, sentences: bySentence() }) : { digest: '' };
                const lookKey = `${chatId || openChatId}:${hit.id}:${digest}`;
                if (wants && peeked !== lookKey) {
                    peeked = lookKey;
                    lookStory = null;
                    call(`/chats/${chatId || openChatId}/story/${hit.id}?digest=${digest}`).then((r) => { if (peeked === lookKey) { lookStory = r; preview(); } }).catch(() => {});
                }
                const row = body.querySelector('[data-ask-row]');
                row?.classList.toggle('cl-hidden', !wants);
                if (wants && row) {
                    const st = row.querySelector('[data-ask-status]');
                    const go = row.querySelector('[data-ask]');
                    st.textContent = asking === 'asking' ? 'Asking your model who says each line...' : lookStory ? 'Named by your model.' : asking ? `Your model couldn't say who speaks: ${asking}` : 'Your model has not said who speaks in this reply yet.';
                    st.classList.toggle('is-busy', asking === 'asking');
                    st.classList.toggle('is-error', !!asking && asking !== 'asking');
                    go.classList.toggle('cl-hidden', !!lookStory);
                    go.disabled = asking === 'asking';
                    row.querySelector('[data-ask-label]').textContent = asking && asking !== 'asking' ? 'Try Again' : 'Ask Your Model';
                }
                const voicedHere = (n) => !!lookChar && lookVoices.has(personVoiceId(lookChar, lookCanon(n)));
                const segs = segmentsOf(hit.el, set, { ...env, storyBy: bySentence() ? 'sentence' : 'line', colours: lookColours, story: wants ? lookStory?.lines : null, userName: lookStory?.userName || '', voiced: voicedHere }).map(sg => ({ ...sg, speaker: lookCanon(sg.speaker) }));
                const who = (sp) => (sp === '{{char}}' ? (hit.message?.name || 'The character') : sp === 'narrator' || !voicedHere(sp) ? 'Narrator' : sp);
                list.innerHTML = segs.length ? segs.map(sg => `<li class="xbt-seg${who(sg.speaker) === 'Narrator' ? ' is-narrator' : ''}"><b>${esc(who(sg.speaker))}</b>${sg.delivery ? ` <span class="xbt-hint">(${esc(sg.delivery)})</span>` : ''} ${esc(sg.text)}</li>`).join('')
                    : '<li class="xbt-hint">Nothing in that reply would be read.</li>';
            };
            const touched = () => {
                const st = body.querySelector('[data-rules-status]');
                if (st) delete st.dataset.saved;
                footer();
                if (body.querySelector('[data-preview-box]')?.open) preview();
            };
            body.addEventListener('input', (ev) => {
                const t = ev.target;
                if (t.dataset.condValue) {
                    const [ri, ci] = at(t.dataset.condValue);
                    const c = draft.rules[ri].when[ci];
                    c.value = t.value;
                    const why = whyOf(c);
                    t.classList.toggle('is-invalid', !!why);
                    const whyEl = body.querySelector(`[data-cond-why="${ri}:${ci}"]`);
                    if (whyEl) { whyEl.textContent = why; whyEl.classList.toggle('cl-hidden', !why); }
                    const swatch = body.querySelector(`[data-cond-swatch="${ri}:${ci}"]`);
                    if (swatch && colorOf(t.value)) swatch.value = colorOf(t.value);
                } else if (t.dataset.condSwatch) {
                    const [ri, ci] = at(t.dataset.condSwatch);
                    draft.rules[ri].when[ci].value = t.value;
                    const box = body.querySelector(`[data-cond-value="${ri}:${ci}"]`);
                    if (box) { box.value = t.value; box.classList.remove('is-invalid'); }
                    body.querySelector(`[data-cond-why="${ri}:${ci}"]`)?.classList.add('cl-hidden');
                } else if (t.dataset.speakerName) draft.rules[Number(t.dataset.speakerName)].speaker = t.value.trim() || NAMED_BLANK;
                else if (t.dataset.delivery) draft.rules[Number(t.dataset.delivery)].delivery = t.value;
                else if (t.dataset.ignore !== undefined) draft.ignore = t.value.split(/\s+/).filter(Boolean);
                else return;
                touched();
            });
            body.addEventListener('change', async (ev) => {
                const t = ev.target;
                if (t.dataset.condKind) {
                    const [ri, ci] = at(t.dataset.condKind);
                    draft.rules[ri].when[ci] = t.value === 'color' ? { kind: 'color', value: DEFAULT_COLOR } : { kind: t.value };
                    paint();
                } else if (t.dataset.speaker !== undefined && t.matches('select')) {
                    const ri = Number(t.dataset.speaker);
                    draft.rules[ri].speaker = t.value === 'named' ? NAMED_BLANK : t.value;
                    paint();
                    if (t.value === 'named') body.querySelector(`[data-speaker-name="${ri}"]`)?.focus();
                } else if (t.dataset.fallback !== undefined) { draft.fallback = t.value; touched(); }
                else if (t.dataset.template !== undefined && t.value) {
                    const tpl = TEMPLATES.find(x => x.id === t.value);
                    if (tpl && draft.rules.length && !same(draft, { rules: tpl.rules, fallback: tpl.fallback })
                        && !await CoreAPI.showConfirm({ title: `Start from ${tpl.name}?`, message: 'The template\'s rules take the place of the ones here.', confirmLabel: 'Replace' })) { paint(); return; }
                    if (tpl) { draft = structuredClone({ rules: tpl.rules, fallback: tpl.fallback, ...(tpl.ignore ? { ignore: tpl.ignore } : {}) }); templateHint = tpl.hint; }
                    paint();
                }
            });
            body.addEventListener('toggle', (ev) => { if (ev.target.matches?.('[data-preview-box]') && ev.target.open) preview(); }, true);
            body.addEventListener('click', async (ev) => {
                const b = ev.target.closest('button');
                if (!b) return;
                const d = b.dataset;
                if (d.ask !== undefined) {
                    const hit = lastReply(chatId || openChatId);
                    if (!hit) return;
                    asking = 'asking';
                    preview();
                    const askedWith = peeked;
                    try {
                        const answer = await storyFor(chatId || openChatId, hit.id, hit.el, lookChar, { makeVoices: namesSpeakers(normalizeSet(draft), { scenario: lookKind === 'scenario' }), sentences: bySentence(), set: normalizeSet(draft), charName: hit.message?.name || '', scenario: lookKind === 'scenario', tone: toneOn() });
                        // rules edited while it was asked: the answer is for other lines, so the next look asks again
                        if (peeked === askedWith) lookStory = answer;
                        asking = '';
                    } catch (e) { asking = e.message; }
                    preview();
                    return;
                }
                if (d.add !== undefined) { draft.rules.push({ when: [{ kind: 'quoted' }], speaker: '{{char}}' }); paint({ reveal: draft.rules.length - 1 }); }
                else if (d.condPick !== undefined) { const [ri, ci] = at(d.condPick); draft.rules[ri].when[ci].value = d.colour; paint(); }
                else if (d.condAdd !== undefined) { draft.rules[Number(d.condAdd)].when.push({ kind: 'bold' }); paint(); }
                else if (d.condRemove !== undefined) { const [ri, ci] = at(d.condRemove); draft.rules[ri].when.splice(ci, 1); if (!draft.rules[ri].when.length) draft.rules.splice(ri, 1); paint(); }
                else if (d.up !== undefined) { const ri = Number(d.up); [draft.rules[ri - 1], draft.rules[ri]] = [draft.rules[ri], draft.rules[ri - 1]]; paint(); }
                else if (d.remove !== undefined) { draft.rules.splice(Number(d.remove), 1); paint(); }
                else if (d.cancel !== undefined) { void rulesDialog.close(); }
                else if (d.save !== undefined) {
                    try {
                        draft.rules = draft.rules.map(r => (r.speaker === NAMED_BLANK ? { ...r, speaker: 'narrator' } : r));
                        saved = chatId ? await setChatRules(chatId, draft) : await saveRules(draft);
                        draft = structuredClone(saved);
                        paint();
                        const st = body.querySelector('[data-rules-status]');
                        st.dataset.saved = '1';
                        footer();
                    } catch (e) {
                        const st = body.querySelector('[data-rules-status]');
                        st.textContent = `Not saved: ${e.message}`;
                        st.classList.add('is-error');
                    }
                }
            });
            paint();
        }

        // ======================================== the chat window: read and stop, the voices, the rules in force

        let view = null;
        ctx.ui.addChatWindow({
            id: 'tts',
            label: 'Breeze TTS',
            icon: 'fa-volume-high',
            min: { w: 22, h: 28 },
            size: { w: 30, h: 50 },
            render(bodyEl, context) { view = mountWindow(bodyEl); view.show(context); },
            onOpen: (context) => view?.show(context),
            onClose: () => view?.rest(),
        });
        ctx.events.on('character.updated', ({ ids, fields }) => { if (view?.isOpen() && (!fields?.length || fields.some(f => f === 'name' || f.startsWith('data.name')))) view.renamed(ids); });
        // a character's name: the library's copy, else asked for
        const characterName = async (id) => (CoreAPI.getCharacterById?.(id) || await CoreAPI.ensureCharacterById?.(id).catch(() => null))?.name || '';
        // a setting changed in Settings, here or on another device, reaches the open window
        ctx.events.on('settings.changed', ({ keys, all }) => {
            if (all || keys.includes('ext:breeze-tts:blockPlay')) paintBlockPlay();
            if (!view?.isOpen()) return;
            if (all || keys.includes('ext:breeze-tts:autoRead') || keys.includes('ext:breeze-tts:blockPlay')) view.syncAuto();
            if (all || keys.includes('ext:breeze-tts:tone')) view.syncTone();
            if (all || keys.includes('ext:breeze-tts:comfyUrl')) view.recheck();
        });

        function mountWindow(bodyEl) {
            bodyEl.innerHTML = `
                <div class="xbt-win">
                    <div class="xbt-win-read">
                        <button type="button" class="cl-cwin-btn-text is-primary xbt-read-btn" data-read><i class="fa-solid fa-play" aria-hidden="true"></i> <span data-read-label>Read the Newest Reply</span></button>
                        <span class="cl-cwin-dim xbt-win-status" data-status role="status"></span>
                    </div>
                    <div class="xbt-win-note cl-hidden" data-note>
                        <i class="fa-solid fa-circle-info" aria-hidden="true"></i>
                        <span class="xbt-win-note-text" data-note-text></span>
                        <button type="button" class="cl-cwin-btn-text" data-note-verb></button>
                    </div>
                    <div class="cl-cwin-fields">
                        <div class="cl-cwin-block">
                            <span class="cl-cwin-label">Voices</span>
                            <ul class="xbt-cast" data-cast></ul>
                        </div>
                        <div class="cl-cwin-block">
                            <span class="cl-cwin-label">Who reads what</span>
                            <select class="cl-select-fluid" data-scope aria-label="Which rules this chat uses">
                                <option value="account">Your Rules</option>
                                <option value="chat">This Chat's Own Rules</option>
                            </select>
                            <ul class="xbt-rule-sum" data-rule-sum></ul>
                            <div class="xbt-row"><button type="button" class="cl-cwin-btn-text" data-rules><i class="fa-solid fa-quote-left" aria-hidden="true"></i> <span data-rules-label>Edit Your Rules</span></button></div>
                        </div>
                        <div class="cl-cwin-block">
                            <label class="cl-cwin-field cl-cwin-toggle">
                                <span class="cl-cwin-field-label">Read each new reply aloud</span>
                                <input type="checkbox" class="cl-switch-input" data-auto><span class="cl-switch" aria-hidden="true"></span>
                            </label>
                            <label class="cl-cwin-field cl-cwin-toggle xbt-blocks-field">
                                <span class="cl-cwin-field-label">Play buttons on each paragraph</span>
                                <input type="checkbox" class="cl-switch-input" data-blocks><span class="cl-switch" aria-hidden="true"></span>
                            </label>
                            <p class="cl-cwin-hint">A message's own menu has Read Aloud, and a paragraph's own button reads just that paragraph. The ComfyUI address and the model are in the Breeze TTS settings.</p>
                        </div>
                        <div class="cl-cwin-block cl-hidden" data-people-block>
                            <span class="cl-cwin-label">Heard in this chat</span>
                            <div class="xbt-row"><button type="button" class="cl-cwin-btn-text" data-find><i class="fa-solid fa-users-viewfinder" aria-hidden="true"></i> Find the People in This Chat</button><span class="xbt-status" data-find-status role="status"></span></div>
                            <ul class="xbt-cast" data-people></ul>
                            <p class="cl-cwin-hint cl-hidden" data-people-hint>No one found yet. Find the People in This Chat reads the chat so far; after that, everyone your rules or your model name joins this list. Same as... joins two names that are one person.</p>
                        </div>
                    </div>
                </div>`;
            let context = { chatId: null, character: null };
            let open = false;
            let engine = null;
            let checking = false;
            let kept = new Map();
            let voicesError = '';
            let kind = 'character';
            let own = null;
            const $ = (sel) => bodyEl.querySelector(sel);
            const auto = $('[data-auto]');
            const scope = $('[data-scope]');
            CoreAPI.initCustomSelect(scope);
            auto.addEventListener('change', () => ctx.settings.set('autoRead', auto.checked));
            const blockSwitch = $('[data-blocks]');
            blockSwitch.addEventListener('change', () => { ctx.settings.set('blockPlay', blockSwitch.checked); paintBlockPlay(); });

            const hasVoice = () => kept.has('narrator') || (!!context.character?.id && kept.has(context.character.id));
            const paintRead = () => {
                const on = !!reading.stop && reading.chatId === context.chatId;
                const btn = $('[data-read]');
                btn.querySelector('i').className = `fa-solid ${on ? 'fa-volume-xmark' : 'fa-play'}`;
                $('[data-read-label]').textContent = on ? 'Stop Reading' : 'Read the Newest Reply';
                btn.disabled = !on && !hasVoice();
                $('[data-status]').textContent = !on ? '' : reading.preparing ? (reading.ahead ? 'Getting ahead so the reply plays without pauses...' : reading.naming === 'tone' ? 'Reading the scene\'s tone...' : reading.naming ? 'Naming the speakers...' : 'Preparing the first line...') : `Line ${reading.line} of ${reading.total}: ${reading.name ? `${reading.name}'s reply` : 'the reply'}`;
            };
            const paintNote = () => {
                const note = $('[data-note]');
                const verb = $('[data-note-verb]');
                let text = '';
                let label = '';
                if (checking) { text = 'Checking ComfyUI...'; label = 'Check Again'; verb.dataset.verb = 'check'; }
                else if (engine && !engine.ok) { text = `Not ready: ${engine.error}`; label = 'Check Again'; verb.dataset.verb = 'check'; }
                else if (voicesError) { text = `Couldn't read the voices: ${voicesError}`; label = 'Try Again'; verb.dataset.verb = 'voices'; }
                else if (!hasVoice()) { text = 'No voice reads this chat yet. Make the narrator\'s voice, or this character\'s.'; label = 'Make the Narrator\'s Voice'; verb.dataset.verb = 'narrator'; }
                note.classList.toggle('cl-hidden', !text);
                $('[data-note-text]').textContent = text;
                verb.textContent = label;
                verb.classList.toggle('cl-hidden', !label);
                verb.disabled = checking;
            };
            const paintCast = () => {
                const ch = context.character;
                const row = (id, name, made, missing, narrates = false) => `
                    <li class="cl-cwin-row xbt-cast-row">
                        <span class="xbt-cast-who"><span class="xbt-cast-name">${esc(name)}</span><span class="xbt-cast-state">${made ? (narrates ? 'Its voice narrates this chat' : 'Voice kept') : esc(missing)}</span></span>
                        <button type="button" class="cl-cwin-btn-text" data-voice="${esc(id)}" aria-label="${made ? 'Change' : 'Make'} ${esc(name)}'s voice">${made ? 'Change' : 'Make a Voice'}</button>
                    </li>`;
                const narrates = kind === 'scenario';
                $('[data-cast]').innerHTML = row('narrator', 'Narrator', kept.has('narrator'), 'No voice yet')
                    + (ch?.id ? row(ch.id, ch.name || 'This character', kept.has(ch.id), narrates ? (kept.has('narrator') ? 'No voice: your narrator reads the narration' : 'No voice yet') : kept.has('narrator') ? 'No voice: the narrator reads these lines' : 'No voice yet', narrates) : '');
            };
            let people = [];
            let peopleTurn = 0;
            let picking = null;
            let pickingIn = null;
            // a colour picker opened from a row and not answered yet
            let colouring = false;
            const paintPeople = async () => {
                const turn = ++peopleTurn;
                const chatId = context.chatId;
                const ch = context.character;
                const block = $('[data-people-block]');
                if (!chatId || !ch?.id) { block.classList.add('cl-hidden'); return; }
                let heard, set, colours;
                try { [{ people: heard, colours }, set] = await Promise.all([castOf(chatId), rulesFor(chatId)]); } catch { return; }
                if (!open || context.chatId !== chatId || turn !== peopleTurn) return;
                people = heard;
                const names = namesSpeakers(set, { scenario: kind === 'scenario' });
                block.classList.toggle('cl-hidden', !names);
                if (!names) return;
                const finding = findState.get(chatId);
                const findSt = $('[data-find-status]');
                findSt.className = `xbt-status${finding?.busy ? ' is-busy' : finding?.error ? ' is-error' : ''}`;
                findSt.textContent = finding?.text || '';
                $('[data-find]').disabled = !!finding?.busy;
                $('[data-people-hint]').classList.toggle('cl-hidden', !!heard.length);
                if (pickingIn !== chatId || !heard.some(p => p.name === picking)) picking = null;
                if (picking && bodyEl.querySelector('[data-same-into]')) return;
                // a redrawn row would close the open colour picker, so the rows wait for its answer
                if (colouring && bodyEl.querySelector('[data-colour-of]')) return;
                // focus stays on the verb it was on, found again by what it names
                const keyOf = (el) => ['person', 'same', 'split', 'colourOf'].map(k => (el?.dataset?.[k] !== undefined ? `${k}|${el.dataset[k]}|${el.dataset.aka || ''}` : '')).find(Boolean) || '';
                const focused = keyOf(document.activeElement);
                $('[data-people]').innerHTML = heard.map((p) => {
                    const id = personVoiceId(ch.id, p.name);
                    const v = kept.get(id);
                    const state = v ? (v.made === 'story' ? 'Voice made from the story' : 'Voice kept') : making.has(id) ? 'Making a voice...' : failedMaking.has(id) ? `No voice yet: ${failedMaking.get(id)}` : p.notPerson ? 'Not a person, says your model' : 'No voice yet: the narrator reads these lines';
                    const aka = (p.aka || []).map(a => `<span class="xbt-cast-aka-item"><span class="xbt-cast-aka-name">${esc(a)}</span><button type="button" class="cl-cwin-btn-text" data-split="${esc(p.name)}" data-aka="${esc(a)}" aria-label="Separate ${esc(a)} from ${esc(p.name)}">Separate</button></span>`).join('');
                    const others = heard.filter(o => o !== p);
                    const pick = picking === p.name
                        ? `<span class="xbt-cast-pick"><select class="cl-select-fluid" data-same-into="${esc(p.name)}" aria-label="${esc(p.name)} is the same person as"><option value="">Choose a Person...</option>${others.map(o => `<option value="${esc(o.name)}">${esc(o.name)}</option>`).join('')}</select><button type="button" class="cl-cwin-btn-text" data-same-cancel>Cancel</button></span>`
                        : '';
                    const known = colorOf((colours || []).find(c => [p.name, ...(p.aka || [])].some(n => n.toLowerCase() === String(c?.name || '').toLowerCase()))?.color);
                    const swatch = `<input type="color" class="xbt-swatch xbt-person-colour${known ? '' : ' is-unset'}" data-colour-of="${esc(p.name)}" value="${known || '#808080'}" aria-label="${esc(p.name)}'s colour${known ? '' : ', none yet'}" title="${known ? `The colour ${esc(p.name)}'s lines are shown in` : 'No colour yet: pick the one their lines are shown in'}">`;
                    return `<li class="cl-cwin-row xbt-cast-row xbt-person-row">${swatch}<span class="xbt-cast-who"><span class="xbt-cast-name" title="${esc(p.name)}">${esc(p.name)}</span><span class="xbt-cast-state">${esc(state)}</span>${aka ? `<span class="xbt-cast-aka">Also called ${aka}</span>` : ''}</span>
                        <span class="xbt-cast-verbs"><button type="button" class="cl-cwin-btn-text" data-person="${esc(p.name)}" aria-label="${v ? 'Change' : 'Make'} ${esc(p.name)}'s voice"${making.has(id) ? ' disabled' : ''}>${v ? 'Change' : 'Make a Voice'}</button>${others.length ? `<button type="button" class="cl-cwin-btn-text" data-same="${esc(p.name)}" aria-expanded="${picking === p.name}" aria-label="${esc(p.name)} is the same person as someone else">Same as...</button>` : ''}</span>${pick}</li>`;
                }).join('');
                for (const sel of bodyEl.querySelectorAll('[data-same-into]')) CoreAPI.initCustomSelect(sel);
                if (focused) [...bodyEl.querySelectorAll('[data-person], [data-same], [data-split], [data-colour-of]')].find(b => keyOf(b) === focused)?.focus();
            };
            const paintRules = async () => {
                const chatId = context.chatId;
                if (!chatId) return;
                let set, mine;
                try { mine = await chatRules(chatId); set = mine || await ruleSet(); } catch (e) { if (context.chatId === chatId) $('[data-rule-sum]').innerHTML = `<li class="xbt-status is-error">Couldn't read the rules: ${esc(e.message)}</li>`; return; }
                // an answer for a chat that is not open now paints nothing
                if (!open || context.chatId !== chatId) return;
                own = mine;
                scope.value = own ? 'chat' : 'account';
                scope._customSelect?.update?.();
                $('[data-rules-label]').textContent = own ? 'Edit This Chat\'s Rules' : 'Edit Your Rules';
                $('[data-rule-sum]').innerHTML = summaryOf(set, context.character?.name || '', { scenario: kind === 'scenario', tone: toneOn() }).map(l => `<li>${esc(l)}</li>`).join('');
            };
            // only the newest read of the voices paints, so an older answer arriving late cannot undo it
            let refreshes = 0;
            const refresh = async () => {
                const mine = ++refreshes;
                const refocus = document.activeElement === $('[data-note-verb]');
                let failed = '';
                let read = new Map();
                let readKind = 'character';
                try { [read, readKind] = await Promise.all([voices(), cardKind(context.character?.id)]); } catch (e) { failed = e.message; }
                if (!open || mine !== refreshes) return;
                kept = read;
                kind = readKind;
                voicesError = failed;
                if (failed) $('[data-cast]').innerHTML = '';
                else paintCast();
                paintNote();
                paintRead();
                void paintRules();
                void paintPeople();
                if (refocus) { const verb = $('[data-note-verb]'); (verb.classList.contains('cl-hidden') ? $('[data-read]') : verb).focus(); }
            };
            const recheck = async ({ quiet = false } = {}) => {
                const refocus = !quiet && document.activeElement === $('[data-note-verb]');
                checking = !quiet;
                if (!quiet) paintNote();
                // a check that answers at once still shows that it checked
                [engine] = await Promise.all([engineStatus(), quiet ? null : new Promise(r => setTimeout(r, 600))]);
                checking = false;
                if (!open) return;
                paintNote();
                if (refocus) { const verb = $('[data-note-verb]'); (verb.classList.contains('cl-hidden') ? $('[data-read]') : verb).focus(); }
            };
            scope.addEventListener('change', async () => {
                const chatId = context.chatId;
                if (!chatId) return;
                try {
                    if (scope.value === 'chat' && !own) await setChatRules(chatId, await ruleSet());
                    else if (scope.value === 'account' && own) {
                        const yes = await CoreAPI.showConfirm({ title: 'Use your rules in this chat?', message: 'This chat\'s own rules are deleted, and it reads with your rules again.', confirmLabel: 'Use Your Rules', danger: true });
                        if (yes) await setChatRules(chatId, null);
                    }
                } catch (e) { toast(`Couldn't change the rules: ${e.message}`, 'error'); }
                void paintRules();
            });
            bodyEl.addEventListener('click', async (ev) => {
                if (ev.target.closest('[data-colour-of]')) { colouring = true; return; }
                // a picker closed with nothing picked sends no event: the next click here lets the rows catch up
                if (colouring) { colouring = false; void paintPeople(); }
                const b = ev.target.closest('button');
                if (!b) return;
                if (b.dataset.read !== undefined) {
                    if (reading.stop && reading.chatId === context.chatId) stopReading();
                    else void readNewest(context.chatId, context.character);
                } else if (b.dataset.voice) {
                    const id = b.dataset.voice;
                    if (id === 'narrator') openVoice('narrator', 'Narrator');
                    else openVoice(id, context.character?.name || 'This character', id);
                } else if (b.dataset.rules !== undefined) void openRules(own ? context.chatId : null);
                else if (b.dataset.verb === 'check') void recheck();
                else if (b.dataset.verb === 'voices') voicesChanged();
                else if (b.dataset.find !== undefined && context.chatId && context.character?.id) void runFind(context.chatId, context.character.id);
                else if (b.dataset.same !== undefined) {
                    picking = picking === b.dataset.same ? null : b.dataset.same;
                    pickingIn = context.chatId;
                    await paintPeople();
                    const sel = bodyEl.querySelector('[data-same-into]');
                    if (sel) (sel._customSelect?.trigger || sel).focus();
                } else if (b.dataset.sameCancel !== undefined) {
                    const was = picking;
                    picking = null;
                    await paintPeople();
                    [...bodyEl.querySelectorAll('[data-same]')].find(x => x.dataset.same === was)?.focus();
                } else if (b.dataset.split !== undefined && context.chatId) {
                    const back = b.dataset.aka;
                    try { await splitPerson(context.chatId, b.dataset.split, back); } catch (e) { toast(`Couldn't separate them: ${e.message}`, 'error'); }
                    await paintPeople();
                    [...bodyEl.querySelectorAll('[data-person]')].find(x => x.dataset.person === back)?.focus();
                }
                else if (b.dataset.person && context.character?.id) {
                    const name = b.dataset.person;
                    const p = people.find(x => x.name === name);
                    failedMaking.delete(personVoiceId(context.character.id, name));
                    declined.delete(personVoiceId(context.character.id, name));
                    openVoice(personVoiceId(context.character.id, name), name, context.character.id, { lines: p?.line ? [p.line] : [], voice: p?.voice || '', line: p?.line || '', chatId: context.chatId });
                }
                else if (b.dataset.verb === 'narrator') openVoice('narrator', 'Narrator');
            });
            bodyEl.addEventListener('change', async (ev) => {
                const swatch = ev.target.closest?.('[data-colour-of]');
                if (swatch && context.chatId) {
                    colouring = false;
                    try { await setPersonColour(context.chatId, swatch.dataset.colourOf, swatch.value); } catch (e) { toast(`Couldn't set the colour: ${e.message}`, 'error'); void paintPeople(); }
                    return;
                }
                // Same as...: the name picked joins that person, whose voice and name win
                const sel = ev.target.closest?.('[data-same-into]');
                if (!sel?.value || !context.chatId || !context.character?.id) return;
                const into = sel.value;
                picking = null;
                try { await mergePeople(context.chatId, context.character.id, sel.dataset.sameInto, into); } catch (e) { toast(`Couldn't join them: ${e.message}`, 'error'); }
                await paintPeople();
                [...bodyEl.querySelectorAll('[data-person]')].find(x => x.dataset.person === into)?.focus();
            });
            readWatchers.add(() => { if (open) paintRead(); });
            voiceWatchers.add(() => void refresh());
            ruleWatchers.add(() => { if (open) { void paintRules(); void paintPeople(); } });
            peopleWatchers.add((chatId) => { if (open && chatId === context.chatId) void paintPeople(); });
            return {
                show(next) {
                    open = true;
                    colouring = false;
                    context = { chatId: next?.chatId || openChatId, character: next?.character || null };
                    if (reading.stop && reading.charId && reading.charId === context.character?.id && context.character.name) reading.name = context.character.name;
                    auto.checked = ctx.settings.get('autoRead') === true;
                    blockSwitch.checked = ctx.settings.get('blockPlay') === true;
                    // another tab or device may have kept a voice or saved rules meanwhile
                    voicesRead = null;
                    rulesRead = null;
                    chatRulesRead.clear();
                    void refresh();
                    void recheck({ quiet: true });
                },
                // the open chat moved on: its character named from its card
                follow(chatId, charId) {
                    colouring = false;
                    if (context.character?.id !== charId) {
                        const character = charId ? { id: charId, name: 'This character' } : null;
                        context = { chatId, character };
                        if (charId) void characterName(charId).then((name) => { if (context.character === character && name) { character.name = name; if (open) { paintCast(); void paintRules(); } } });
                    } else context = { ...context, chatId };
                    void refresh();
                },
                syncAuto() { auto.checked = ctx.settings.get('autoRead') === true; blockSwitch.checked = ctx.settings.get('blockPlay') === true; },
                syncTone() { void paintRules(); void paintPeople(); },
                // the character renamed while the window is open
                renamed(ids) {
                    const ch = context.character;
                    if (!ch?.id || !ids.includes(ch.id)) return;
                    void characterName(ch.id).then((name) => {
                        if (context.character !== ch || !name) return;
                        if (reading.stop && reading.charId === ch.id) reading.name = name;
                        ch.name = name;
                        if (open) { paintCast(); void paintRules(); paintRead(); }
                    });
                },
                recheck() { void recheck(); },
                rest() { open = false; picking = null; colouring = false; },
                isOpen: () => open,
            };
        }

        // ======================================== the settings section

        let settingsNarrator = null;
        voiceWatchers.add(() => void settingsNarrator?.());
        ctx.ui.addSettingsSection((el) => {
            el.innerHTML = `
                <div class="settings-row">
                    <label>ComfyUI address</label>
                    <div class="settings-input-group u-row xbt-url-row">
                        <input type="search" autocomplete="one-time-code" data-escape-keeps class="glass-input xbt-url" data-url spellcheck="false" autocapitalize="off" autocorrect="off" inputmode="url" value="${esc(ctx.settings.get('comfyUrl'))}">
                        <button type="button" class="cl-btn cl-btn-sm cl-btn-secondary" data-check>Check the Connection</button>
                    </div>
                    <div class="xbt-row cl-hidden" data-check-row><span class="settings-status-badge" data-check-badge></span><span class="settings-hint xbt-check-why" data-check-why></span></div>
                    <span class="settings-hint">Breeze TTS 2 runs in your ComfyUI, with the Breeze TTS 2 custom nodes and a model installed.</span>
                </div>
                <div class="settings-row">
                    <label>Breeze model</label>
                    <select class="cl-select-fluid" data-model>${MODELS.map(([v, l]) => `<option value="${esc(v)}">${esc(l)}</option>`).join('')}</select>
                    <span class="settings-hint">The weights you downloaded into ComfyUI. bf16 sounds best.</span>
                </div>
                <div class="settings-row">
                    <label>Speed</label>
                    <select class="cl-select-fluid" data-decode>
                        <option value="cuda_graphs">Fast (Real Time, Stays in VRAM)</option>
                        <option value="eager">Lighter (Slower, Frees VRAM)</option>
                    </select>
                    <span class="settings-hint">Fast keeps the voice model in video memory between lines.</span>
                </div>
                <div class="settings-row">
                    <label>Connection</label>
                    <select class="cl-select-fluid" data-profile><option value="">The Default Connection</option></select>
                    <span class="settings-hint">Writes voice descriptions, and says who speaks and in what tone when your rules or the tone setting ask.</span>
                    <span class="settings-hint cl-hidden" data-profile-gone>The connection picked here was deleted, so the default one runs instead.</span>
                </div>
                <div class="settings-row">
                    <label>The narrator's voice</label>
                    <div class="xbt-row"><button type="button" class="cl-btn cl-btn-sm cl-btn-secondary" data-narrator><i class="fa-solid fa-microphone-lines" aria-hidden="true"></i> <span data-narrator-label>Make the Narrator's Voice</span></button><span class="settings-status-badge" data-narrator-badge></span></div>
                    <span class="settings-hint">Reads everything the speech rules give no character. Each character's own voice is made in its details, on the Voice tab.</span>
                </div>
                <div class="settings-row">
                    <label>Speech rules</label>
                    <div class="xbt-row"><button type="button" class="cl-btn cl-btn-sm cl-btn-secondary" data-rules><i class="fa-solid fa-quote-left" aria-hidden="true"></i> Edit Your Speech Rules</button></div>
                    <span class="settings-hint">Who reads what: quotes, a colour, a name label, italics. A chat can have its own, in its Breeze TTS window.</span>
                </div>
                <div class="settings-row">
                    <label><input type="checkbox" class="cl-switch-input" data-tone><span class="cl-switch" aria-hidden="true"></span> Tone from the story</label>
                    <span class="settings-hint">Your model gives each line a short delivery from the scene (hushed, frightened). The voice stays the same, and a rule's own delivery wins. One model call per reply, shared with naming who speaks.</span>
                </div>
                <div class="settings-row">
                    <label>Tone detail</label>
                    <select class="cl-select-fluid" data-tone-detail><option value="quote">Per Quote</option><option value="sentence">Per Sentence</option></select>
                    <span class="settings-hint">Per Quote gives each quote and each stretch of narration one delivery. Per Sentence gives every sentence its own, so a line can turn from calm to shouting; your model's answer is larger.</span>
                </div>
                <div class="settings-row">
                    <label><input type="checkbox" class="cl-switch-input" data-auto-voices><span class="cl-switch" aria-hidden="true"></span> Make a voice for each new person</label>
                    <span class="settings-hint">When the story, a name label or Find brings someone new into a chat, your model describes how they sound, from the story and your lorebooks, and a voice is made from that. Off: they are listed in the Breeze TTS window, each with Make a Voice.</span>
                </div>
                <div class="settings-row">
                    <label><input type="checkbox" class="cl-switch-input" data-auto-find><span class="cl-switch" aria-hidden="true"></span> Find the people when a story chat is first read</label>
                    <span class="settings-hint">The first reading of a chat whose rules give lines to other people, once it has a few replies, also runs Find the People in This Chat: one model call per chat.</span>
                </div>
                <div class="settings-row">
                    <label>Your model's instructions</label>
                    <div class="xbt-row"><button type="button" class="cl-btn cl-btn-sm cl-btn-secondary" data-instructions><i class="fa-solid fa-pen-to-square" aria-hidden="true"></i> Edit Your Model's Instructions</button></div>
                    <span class="settings-hint">What your model is told when it says who speaks and how, and when it finds and describes the story's people.</span>
                </div>
                <div class="settings-row">
                    <label><input type="checkbox" class="cl-switch-input" data-auto><span class="cl-switch" aria-hidden="true"></span> Read each new reply aloud</label>
                </div>
                <div class="settings-row">
                    <label><input type="checkbox" class="cl-switch-input" data-blocks><span class="cl-switch" aria-hidden="true"></span> Play buttons on each paragraph on a phone</label>
                    <span class="settings-hint">A paragraph's own button reads just that paragraph, from what was already read when it can. On a computer it shows when you point at the paragraph; on a phone, while this is on.</span>
                </div>`;
            const url = el.querySelector('[data-url]');
            const checkRow = el.querySelector('[data-check-row]');
            const badge = el.querySelector('[data-check-badge]');
            const why = el.querySelector('[data-check-why]');
            const paintBadge = (ok, text, reason = '') => {
                checkRow.classList.remove('cl-hidden');
                badge.classList.remove('active', 'inactive');
                if (ok !== null) badge.classList.add(ok ? 'active' : 'inactive');
                badge.textContent = text;
                why.textContent = reason;
            };
            // a verdict is of the address it checked: typing another one takes it away
            url.addEventListener('input', () => checkRow.classList.add('cl-hidden'));
            url.addEventListener('change', () => { const v = url.value.trim().replace(/\/+$/, ''); url.value = v; ctx.settings.set('comfyUrl', v); });
            const typed = () => url.value.trim().replace(/\/+$/, '');
            el.querySelector('[data-check]').addEventListener('click', async () => {
                const address = typed();
                paintBadge(null, 'Checking...');
                const st = await call(`/status?url=${encodeURIComponent(address)}`).catch(e => ({ ok: false, error: e.message }));
                if (typed() !== address) return;
                paintBadge(st.ok, st.ok ? 'Ready' : 'Not ready', st.ok ? st.engine : st.error);
            });
            const model = el.querySelector('[data-model]');
            model.value = MODELS.some(([v]) => v === ctx.settings.get('model')) ? ctx.settings.get('model') : MODELS[0][0];
            model.addEventListener('change', () => ctx.settings.set('model', model.value));
            CoreAPI.initCustomSelect(model);
            const decode = el.querySelector('[data-decode]');
            decode.value = ctx.settings.get('decode') === 'eager' ? 'eager' : 'cuda_graphs';
            decode.addEventListener('change', () => ctx.settings.set('decode', decode.value));
            CoreAPI.initCustomSelect(decode);
            void ctx.ui.connectionSelect(el.querySelector('[data-profile]')).then(({ gone }) => el.querySelector('[data-profile-gone]').classList.toggle('cl-hidden', !gone));
            settingsNarrator = () => (el.isConnected ?? true) && voices().then((v) => {
                const has = v.has('narrator');
                el.querySelector('[data-narrator-label]').textContent = has ? 'Change the Narrator\'s Voice' : 'Make the Narrator\'s Voice';
                const b = el.querySelector('[data-narrator-badge]');
                b.classList.toggle('active', has);
                b.classList.toggle('inactive', !has);
                b.textContent = has ? 'Voice kept' : 'No voice yet';
            }).catch(() => {});
            void settingsNarrator();
            el.querySelector('[data-narrator]').addEventListener('click', () => openVoice('narrator', 'Narrator'));
            el.querySelector('[data-rules]').addEventListener('click', () => void openRules());
            const auto = el.querySelector('[data-auto]');
            auto.checked = ctx.settings.get('autoRead') === true;
            auto.addEventListener('change', () => ctx.settings.set('autoRead', auto.checked));
            const blocks = el.querySelector('[data-blocks]');
            blocks.checked = ctx.settings.get('blockPlay') === true;
            blocks.addEventListener('change', () => { ctx.settings.set('blockPlay', blocks.checked); paintBlockPlay(); });
            const toneBox = el.querySelector('[data-tone]');
            toneBox.checked = toneOn();
            toneBox.addEventListener('change', () => ctx.settings.set('tone', toneBox.checked));
            const detail = el.querySelector('[data-tone-detail]');
            detail.value = ctx.settings.get('toneDetail') === 'sentence' ? 'sentence' : 'quote';
            detail.addEventListener('change', () => ctx.settings.set('toneDetail', detail.value));
            CoreAPI.initCustomSelect(detail);
            for (const [sel, key] of [['[data-auto-voices]', 'autoVoices'], ['[data-auto-find]', 'autoFind']]) {
                const box = el.querySelector(sel);
                box.checked = ctx.settings.get(key) !== false;
                box.addEventListener('change', () => ctx.settings.set(key, box.checked));
            }
            el.querySelector('[data-instructions]').addEventListener('click', () => void openInstructions());
        });

        stopAll = stopReading;
    },
    // switched off: nothing keeps playing
    dispose() {
        stopAll?.();
        stopAll = null;
        document.documentElement?.classList.remove('xbt-blocks-on');
    },
};
