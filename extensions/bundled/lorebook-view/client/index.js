// SPDX-License-Identifier: MIT

// Lorebooks View goes around the extension API (monkeypatching): the app's lorebook dialog moved into a view. Not officially supported; an update can break this approach.

const MODAL_ID = 'lorebookModal';

// what init did outside ctx, for dispose to undo
let undo = null;

export default {
    init(ctx) {
        let host = null;
        let onScreen = false;
        let watch = null;
        let grab = null;

        const modal = () => document.getElementById(MODAL_ID);
        const bookOpen = (m) => !!m.querySelector('.lb-body.lb-editing');

        // ---- a book's pane as it scrolls: a phone's back arrow rides the title row, and a computer's toolbar is marked once it floats ----
        let paneAt = null;
        let arrowAt = null;
        function onBookScroll(e) {
            const m = modal();
            if (!m) return;
            const pane = e.currentTarget;
            if (ctx.CoreAPI.isMobileMode()) {
                // the arrow sits outside the scrolled pane, so it is moved by what the pane has scrolled, up to a screen
                const header = m.querySelector('.lb-header');
                const gone = Math.min(pane.scrollTop, pane.clientHeight);
                if (!header || gone === arrowAt) return;
                arrowAt = gone;
                // on the header alone: a property written on the dialog restyles every entry at each step of a scroll
                header.style.setProperty('--lbv-scrolled', `${gone}px`);
                return;
            }
            // a computer's toolbar sticks with no mark of the manager's; floated, it is painted as the page from where its pane stands
            const bar = pane.querySelector('.lb-entries-toolbar');
            const at = pane.getBoundingClientRect();
            const stuck = !!bar && pane.scrollTop > 0 && bar.getBoundingClientRect().top <= at.top + 1;
            m.classList.toggle('lbv-bar-stuck', stuck);
            const zoom = ctx.CoreAPI.uiZoom() || 1;
            const where = stuck ? `${at.left / zoom}|${at.top / zoom}` : null;
            if (!where || where === paneAt) return;
            paneAt = where;
            m.style.setProperty('--lbv-x', `${at.left / zoom}px`);
            m.style.setProperty('--lbv-y', `${at.top / zoom}px`);
        }

        const atRest = (m) => {
            m.querySelector('.lb-header')?.style.removeProperty('--lbv-scrolled');
            for (const name of ['--lbv-x', '--lbv-y']) m.style.removeProperty(name);
            m.classList.remove('lbv-bar-stuck');
            paneAt = null;
            arrowAt = null;
        };

        // the pane read where it stands now: a redraw or a layout flip moves the toolbar and the arrow with no scroll to say so
        const measure = () => {
            const pane = document.getElementById('lbContent');
            if (pane) onBookScroll({ currentTarget: pane });
        };

        // a book opened starts at its top; the manager keeps the last book's scroll between books
        let bookWatch = null;
        function watchBooks(m) {
            const body = m.querySelector('.lb-body');
            const pane = document.getElementById('lbContent');
            if (!body || bookWatch) return;
            let editing = body.classList.contains('lb-editing');
            bookWatch = new MutationObserver(() => {
                const now = body.classList.contains('lb-editing');
                if (now && !editing) {
                    if (pane) pane.scrollTop = 0;
                    atRest(m);
                    // a phone's back steps from the book to the list: it needs one step in the history, and takes one already there
                    if (ctx.CoreAPI.isMobileMode() && !/^#g\d+$/.test(location.hash)) window.pushOverlayGuard?.();
                }
                editing = now;
                measure();
            });
            bookWatch.observe(body, { attributes: true, attributeFilter: ['class'] });
            // the manager redraws the pane's whole content for another book or a new sort, keeping its scroll
            if (pane) bookWatch.observe(pane, { childList: true });
        }

        // ---- the manager's entry in the app's overlay list answers for a view while this one is on screen ----
        const held = new Map();
        const entry = () => (window._overlayRegistry || []).find(r => r.id === MODAL_ID);

        function answerAs(key, make) {
            const reg = entry();
            if (!reg || held.has(key)) return;
            held.set(key, { had: key in reg, value: reg[key] });
            reg[key] = make(reg[key]);
        }

        function answerAsBefore(key) {
            const was = held.get(key);
            const reg = entry();
            held.delete(key);
            if (!was || !reg) return;
            if (was.had) reg[key] = was.value;
            else delete reg[key];
        }

        // a list of books is the view itself, nothing to close or to ask about on leaving the page; an open book still is
        const countBooksOnly = () => answerAs('visible', () => (el) => !el.classList.contains('hidden') && bookOpen(el));

        // where the dialog sat in the page, so it goes back there
        let home = null;

        // out of the overlay family too, or the phone hides its nav as it does under any dialog
        function adopt(m) {
            if (m.parentElement !== host) {
                home = { parent: m.parentElement, next: m.nextSibling };
                host.append(m);
            }
            m.classList.remove('modal-overlay');
            m.classList.add('lbv-in-view');
            document.getElementById('lbContent')?.addEventListener('scroll', onBookScroll, { passive: true });
            watchBooks(m);
            countBooksOnly();
        }

        function release(m) {
            bookWatch?.disconnect();
            bookWatch = null;
            document.getElementById('lbContent')?.removeEventListener('scroll', onBookScroll);
            m.classList.remove('lbv-in-view');
            atRest(m);
            m.classList.add('modal-overlay');
            if (m.parentElement === host) {
                const parent = home?.parent?.isConnected ? home.parent : document.body;
                parent.insertBefore(m, home?.next?.parentNode === parent ? home.next : null);
            }
            home = null;
        }

        // the first open builds the dialog in body; it moves before the browser paints it as a dialog
        function grabWhenBuilt() {
            grab?.disconnect();
            grab = new MutationObserver(() => {
                const m = modal();
                if (!m) return;
                grab.disconnect();
                grab = null;
                adopt(m);
            });
            grab.observe(document.body, { childList: true });
        }

        // Escape and the phone's back close it like the dialog it is; in a view that means back to the list
        function watchClose(m) {
            watch?.disconnect();
            watch = new MutationObserver(() => {
                if (onScreen && m.classList.contains('hidden')) void open();
            });
            watch.observe(m, { attributes: true, attributeFilter: ['class'] });
        }

        // the Discard or Keep Editing question a dirty leave raised: Discard leaves the book, and the dialog closes after it
        function closeOnceDiscarded(m, closeBtn) {
            const ask = document.getElementById('clConfirmOverlay');
            if (!ask || ask.classList.contains('hidden')) return;
            const answered = new MutationObserver(() => {
                if (!ask.classList.contains('hidden')) return;
                answered.disconnect();
                // the manager acts on the answer in its own continuation, so the state is read a task later
                setTimeout(() => {
                    const left = !bookOpen(m) && !m.querySelector('#lbSaveBtn.dirty');
                    if (left && !m.classList.contains('hidden')) closeBtn?.click();
                }, 0);
            });
            answered.observe(ask, { attributes: true, attributeFilter: ['class'] });
        }

        async function open() {
            try {
                await ctx.commands.run('lorebook.open');
            } catch (e) {
                ctx.CoreAPI.showToast(`Lorebooks View could not open the manager: ${e.message}`, 'error');
            }
        }

        // ---- the top bar's search box, the one Characters and Chats use, finds lorebooks here ----

        // the view keeps its own query and gives the app's back on leave, so Characters never filters by a book's name
        let theirQuery = null;
        let ourQuery = '';
        // what the dialog's own box held before the visit, which it gets back
        let dialogQuery = '';
        const box = () => document.getElementById('searchInput');
        const ownBox = () => document.getElementById('lbWorldSearch');

        // the manager filters its list on its own box's input
        function feed(text) {
            const own = ownBox();
            if (!own || own.value === text) return;
            own.value = text;
            own.dispatchEvent(new Event('input', { bubbles: true }));
        }

        function onTyped(e) {
            ourQuery = e.target.value;
            feed(ourQuery);
        }

        // Escape in the box clears it, as it does on Characters; the manager still answers Escape anywhere else
        function onSearchKey(e) {
            if (e.key !== 'Escape') return;
            e.preventDefault();
            if (!e.target.value) return;
            e.target.value = '';
            e.target.dispatchEvent(new Event('input', { bubbles: true }));
        }

        // the manager's entry sits an Escape out while the box has focus, or the app's Escape would close the book
        const sitOutEscape = () => answerAs('escape', (before) => () => document.activeElement !== box() && (typeof before === 'function' ? before() : before !== false));

        function borrowSearch() {
            const input = box();
            const area = document.querySelector('.search-area');
            // a phone's search lives in a sheet this view does not show, so there the manager keeps its own box
            if (!input || !area || theirQuery !== null || ctx.CoreAPI.isMobileMode()) return;
            theirQuery = input.value;
            dialogQuery = ownBox()?.value || '';
            input.value = ourQuery;
            input.placeholder = 'Search lorebooks, characters, chats...';
            document.getElementById('clearSearchBtn')?.classList.toggle('hidden', !ourQuery);
            // the shell hides the search on a view of an extension's; this one shows it again, its filter button aside
            area.hidden = false;
            document.documentElement.classList.add('lbv-search');
            input.addEventListener('input', onTyped);
            input.addEventListener('keydown', onSearchKey);
            sitOutEscape();
        }

        // ---- the book list's sort, carried into the top bar's filter row where Characters keeps its own ----

        // where it sat in the manager and the width the app locked it to there, both put back on leave
        let sortSpot = null;
        // the app relocks its selects as a window resize settles; this one was in the top bar then, so its dialog width is stale
        let sortStale = false;
        let relockWatch = null;
        const onResize = () => { if (sortSpot) sortStale = true; };
        window.addEventListener('resize', onResize);
        const sortBox = () => document.querySelector('.custom-select-container[data-select-id="lbWorldSort"]');
        const relockSort = () => document.getElementById('lbWorldSort')?._customSelect?.relockWidth?.();

        function borrowSort() {
            const sort = sortBox();
            const row = document.querySelector('.filters-wrapper');
            const trigger = sort?.querySelector('.custom-select-trigger');
            if (!sort || !row || !trigger || sortSpot) return;
            relockWatch?.disconnect();
            relockWatch = null;
            let area = document.getElementById('lbvFilterArea');
            if (!area) {
                area = document.createElement('div');
                area.id = 'lbvFilterArea';
                area.className = 'filter-area lbv-filter-area';
                row.append(area);
            }
            sortSpot = { parent: sort.parentElement, next: sort.nextSibling, minWidth: trigger.style.minWidth };
            area.append(sort);
            area.hidden = false;
            row.hidden = false;
            // measured again where it sits now, as wide as its widest choice like the app's own sorts
            relockSort();
            ctx.CoreAPI.refitRow(row);
        }

        function returnSort() {
            const area = document.getElementById('lbvFilterArea');
            const sort = area?.querySelector('.lb-sort-select');
            if (sort && sortSpot?.parent.isConnected) {
                // the top bar may have folded it behind its More
                sort.classList.remove('cl-overflowed', 'cl-overflow-lifted');
                sortSpot.parent.insertBefore(sort, sortSpot.next?.parentNode === sortSpot.parent ? sortSpot.next : null);
                const trigger = sort.querySelector('.custom-select-trigger');
                if (trigger) trigger.style.minWidth = sortSpot.minWidth;
                // a width a resize made stale, or one the app had not locked yet when the view took the sort at startup
                if (trigger && (sortStale || !sortSpot.minWidth)) {
                    // left as it was until the dialog shows it, then measured where it stands
                    relockWatch = new IntersectionObserver((entries) => {
                        if (!entries[0].isIntersecting) return;
                        relockWatch.disconnect();
                        relockWatch = null;
                        sortStale = false;
                        relockSort();
                    });
                    relockWatch.observe(trigger);
                }
            }
            sortSpot = null;
            if (area) area.hidden = true;
        }

        function returnSearch() {
            returnSort();
            const input = box();
            input?.removeEventListener('input', onTyped);
            input?.removeEventListener('keydown', onSearchKey);
            answerAsBefore('escape');
            document.documentElement.classList.remove('lbv-search');
            if (theirQuery === null || !input) return;
            ourQuery = input.value;
            // put back without an input event: the next view reads the box on its way in
            input.value = theirQuery;
            document.getElementById('clearSearchBtn')?.classList.toggle('hidden', !theirQuery);
            theirQuery = null;
            // the dialog's own box as it was before the visit
            feed(dialogQuery);
        }

        // on a live flip of the layout the top bar's search and sort go back for a phone and are taken again for a computer
        ctx.events.on('ui.formFactorChanged', ({ mobile }) => {
            if (!onScreen) return;
            const m = modal();
            if (m) {
                // the other layout's marks go, then this one's are read where the book stands
                atRest(m);
                measure();
            }
            if (mobile) {
                returnSearch();
                // the view's own chrome rule again: no search and no filter row on a view of an extension's
                const area = document.querySelector('.search-area');
                const row = document.querySelector('.filters-wrapper');
                if (area) area.hidden = true;
                if (row) row.hidden = true;
            } else {
                borrowSearch();
                if (theirQuery !== null) {
                    borrowSort();
                    feed(ourQuery);
                }
            }
        });

        undo = () => {
            window.removeEventListener('resize', onResize);
            // a measure of the sort still waiting on the dialog is asked for now; the app takes it when the dialog shows
            if (relockWatch) relockSort();
            for (const o of [watch, grab, bookWatch, relockWatch]) o?.disconnect();
            document.getElementById('lbvFilterArea')?.remove();
        };

        ctx.ui.contribute('shell.view', {
            id: 'lorebooks',
            label: 'Lorebooks',
            icon: 'fa-book-atlas',
            render(el) {
                host = el;
                el.classList.add('lbv-host');
            },
            async enter(el) {
                host = el;
                onScreen = true;
                borrowSearch();
                const existing = modal();
                if (existing) {
                    adopt(existing);
                    if (theirQuery !== null) borrowSort();
                } else grabWhenBuilt();
                await open();
                const m = modal();
                if (!onScreen) {
                    // left before the manager finished opening: nobody asked for a dialog, so the one this opened closes
                    if (m && m.parentElement !== host && !m.classList.contains('hidden')) m.querySelector('#lbCloseBtn')?.click();
                    return;
                }
                if (!m) return;
                adopt(m);
                watchClose(m);
                if (theirQuery !== null) {
                    sitOutEscape();
                    borrowSort();
                    feed(ourQuery);
                }
            },
            leave() {
                onScreen = false;
                watch?.disconnect();
                watch = null;
                grab?.disconnect();
                grab = null;
                returnSearch();
                answerAsBefore('visible');
                const m = modal();
                if (!m || m.parentElement !== host) return;
                // the apps own close, its unsaved-edits question included; on a phone the first close steps from a book to the list
                const closeBtn = m.querySelector('#lbCloseBtn');
                const dirty = !!m.querySelector('#lbSaveBtn.dirty');
                for (let i = 0; i < (dirty ? 1 : 2) && !m.classList.contains('hidden'); i++) closeBtn?.click();
                // back where the app expects it, so lorebook.open from anywhere else shows a dialog again
                release(m);
                if (dirty && !m.classList.contains('hidden')) closeOnceDiscarded(m, closeBtn);
            },
        });
    },

    // the host undoes what went through ctx; the page listener, the observers and the top bar's node are this file's own
    dispose() {
        undo?.();
        undo = null;
    },
};
