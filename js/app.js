import {
  db, save, onChange, onSave, uid, today, addDays, KINDS, STATUSES, ASPECTS, suggestedRating, fmtRating,
  getBook, upsertBook, deleteBook, logSession,
  getItem, itemsForBook, upsertItem, deleteItem, allTags,
  buildReviewQueue, themeMatches, reviewItem, reviewStreak, exportJSON, importJSON,
} from './store.js';
import { importKindle, importReadwise, importGoodreads } from './importers.js';
import { quoteCard, download, bookMarkdown, allMarkdown } from './share.js';
import { hasAI, testKey, tidyLocally, tidyReview, tidyDictation, captionTemplate, reelTemplate, aiCaption, aiReel, aiUsage, resetTimeLocal } from './ai.js';
import { yearCard, yearsWithReading, YEAR_THEMES } from './yearcard.js';
import * as Recs from './recs.js';
import { statsHTML, initChartTooltips } from './stats.js';
import * as Sound from './sound.js';
import * as Spotify from './spotify.js';
import {
  loadCovers, onCoverChange, coverSrc, hasSavedCover, savedCoverCount, ensureCover, ensureAll,
  useUploadedCover, removeCover, clearCovers, exportCovers, importCovers,
  editionCovers, googleCoverOptions, coverFromUrl,
} from './covers.js';

// ---------- helpers ----------
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const nl2br = (s) => esc(s).replace(/\n/g, '<br>');
const parseTags = (s) => [...new Set(String(s || '').split(/[,#]/).map((t) => t.trim().toLowerCase()).filter(Boolean))];
const fmtDate = (s) => {
  if (!s) return '';
  const d = new Date(s.length === 10 ? s + 'T12:00:00' : s);
  return isNaN(d) ? s : d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
};
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
// Star display with half-star support. Editable stars have two click zones per star (left half = .5, right half = full).
const starFill = (n, i) => (n >= i ? 100 : n >= i - 0.5 ? 50 : 0);
const stars = (n, bookId) => {
  n = Number(n) || 0;
  let h = `<span class="stars ${bookId ? 'editable' : ''}" data-rating="${n}" title="${n ? fmtRating(n) + ' out of 5' : 'Not rated'}">`;
  for (let i = 1; i <= 5; i++) {
    h += `<span class="star" style="--fill:${starFill(n, i)}%">★${bookId ? `<i class="hit l" data-action="rate" data-id="${bookId}" data-value="${i - 0.5}" title="${i - 0.5} stars"></i><i class="hit r" data-action="rate" data-id="${bookId}" data-value="${i}" title="${plural(i, 'star')}"></i>` : ''}</span>`;
  }
  if (bookId) h += `<span class="rating-num">${n ? fmtRating(n) : 'Rate it'}</span>`;
  return h + '</span>';
};
function paintStars(container, n) {
  $$('.star', container).forEach((st, idx) => st.style.setProperty('--fill', starFill(n, idx + 1) + '%'));
  const num = $('.rating-num', container);
  if (num) num.textContent = n ? fmtRating(n) : 'Rate it';
}
document.addEventListener('mouseover', (e) => {
  const hit = e.target.closest('.stars.editable .hit');
  if (hit) paintStars(hit.closest('.stars'), Number(hit.dataset.value));
});
document.addEventListener('mouseout', (e) => {
  const box = e.target.closest('.stars.editable');
  if (box && !box.contains(e.relatedTarget)) paintStars(box, Number(box.dataset.rating));
});

function aspectPanel(b) {
  const a = b.aspects || {};
  const any = Object.values(a).some((v) => v > 0);
  const sug = suggestedRating(a);
  return `
    <details class="aspects" ${any ? 'open' : ''}>
      <summary>Rate in detail <span class="muted small">— score a few aspects, get a suggested overall</span></summary>
      <div class="aspect-rows">
        ${Object.entries(ASPECTS).map(([k, asp]) => `
          <div class="aspect-row">
            <div><b>${asp.label}</b><div class="muted small">${asp.hint}</div></div>
            <div class="dots" role="group" aria-label="${asp.label}">
              ${[1, 2, 3, 4, 5].map((v) => `<button class="dot ${v <= (a[k] || 0) ? 'on' : ''}" data-action="aspect" data-id="${b.id}" data-aspect="${k}" data-value="${v}" title="${v}/5" aria-label="${asp.label} ${v} of 5"></button>`).join('')}
            </div>
          </div>`).join('')}
      </div>
      ${sug ? `<div class="aspect-suggest">
        Suggested overall: <b>${fmtRating(sug)} ★</b>
        ${sug !== b.rating ? `<button class="btn sm" data-action="use-suggested" data-id="${b.id}">Use ${fmtRating(sug)}</button>` : '<span class="muted small">✓ matches your rating</span>'}
      </div>` : ''}
    </details>`;
}

function hashHue(s) { let h = 0; for (const c of s) h = (h * 31 + c.charCodeAt(0)) % 360; return h; }

// Cloth-bound colours for books without a cover image: oxblood, bottle green, navy, plum, tobacco, slate, rust, ink.
const CLOTH = ["#5a1a1f", "#1f3a2f", "#1d2a44", "#3f2440", "#5b3b1c", "#2c3b40", "#6b2a1a", "#22262e"];
window.coverFail = (img) => {
  const alts = (img.dataset.alt || '').split('|').filter(Boolean);
  if (!alts.length) return img.remove();
  img.dataset.alt = alts.slice(1).join('|');
  img.src = alts[0];
};
function cover(book, size = '') {
  const cloth = CLOTH[hashHue(book.title || "?") % CLOTH.length];
  const fallback = `<div class="cover-fallback" style="--cloth:${cloth}"><span>${esc(book.title)}</span><small>${esc(book.author)}</small></div>`;
  const src = coverSrc(book);
  if (!src) return `<div class="cover ${size}">${fallback}</div>`;
  // If an image fails, try the next way to get it (relay, then other editions) before showing the cloth cover.
  const relay = (u) => (/covers\.openlibrary\.org/.test(u) ? `https://wsrv.nl/?url=${encodeURIComponent(u)}&w=400&we` : '');
  const alts = /^blob:/.test(src) ? [] : [relay(src), ...(book.coverAlt || []).flatMap((u) => [u, relay(u)])].filter(Boolean);
  return `<div class="cover ${size}"><img src="${esc(src)}" alt="" loading="lazy" data-alt="${esc(alts.join('|'))}" onerror="coverFail(this)">${fallback}</div>`;
}

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2400);
}

function readFile(file) {
  return new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsText(file); });
}

// ---------- theme ----------
function applyTheme() {
  const t = db.settings.theme;
  if (t === 'auto') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', t);
}

// ---------- modal ----------
const dlg = $('#modal');
let modalSnapshot = '';
let modalDraft = null; // 'item' | 'book' when the open form keeps a draft

// Only typed text counts — changing a dropdown or a style shouldn't lock the window.
function modalText() {
  return $$('#modal-body textarea, #modal-body input:not([type]), #modal-body input[type=text], #modal-body input[type=number], #modal-body input[type=url]')
    .map((el) => el.value.trim()).join('\u0001');
}
const modalDirty = () => dlg.open && modalText() !== modalSnapshot;

// ---- drafts: what you type in a new passage / book form is kept until you save or discard it ----
const DRAFT_KEY = (k) => `bibliophile:draft:${k}`;
function readDraft(k) {
  try {
    const d = JSON.parse(localStorage.getItem(DRAFT_KEY(k)) || 'null');
    return d && Date.now() - d.at < 14 * 864e5 ? d : null;
  } catch { return null; }
}
function clearDraft(k) { try { localStorage.removeItem(DRAFT_KEY(k)); } catch {} }
function writeDraft(k, form) {
  const values = {};
  for (const el of form.elements) {
    if (!el.name || el.type === 'file' || el.type === 'hidden' || el.type === 'submit' || el.tagName === 'BUTTON') continue;
    if (el.type === 'radio') { if (el.checked) values[el.name] = el.value; }
    else if (el.type === 'checkbox') values[el.name] = el.checked;
    else values[el.name] = el.value;
  }
  const hasText = Object.values(values).some((v) => typeof v === 'string' && v.trim() && !/^\d{4}-\d{2}-\d{2}$/.test(v));
  try { hasText ? localStorage.setItem(DRAFT_KEY(k), JSON.stringify({ at: Date.now(), values })) : clearDraft(k); } catch {}
}
function applyDraft(form, values) {
  for (const [name, v] of Object.entries(values)) {
    const els = form.querySelectorAll(`[name="${name}"]`);
    els.forEach((el) => {
      if (el.type === 'radio') { if (el.value === v && !el.checked) { el.checked = true; el.dispatchEvent(new Event('change')); } }
      else if (el.type === 'checkbox') el.checked = !!v;
      else el.value = v;
    });
  }
  form.bookId?.dispatchEvent(new Event('change'));
}

function openModal(html, onMount, opts = {}) {
  $('#modal-body').innerHTML = html;
  if (!dlg.open) dlg.showModal();
  onMount && onMount($('#modal-body'));
  modalDraft = opts.draft || null;
  const form = $('#modal-body form');
  if (modalDraft && form) {
    const d = opts.restore !== false && readDraft(modalDraft);
    if (d) {
      applyDraft(form, d.values);
      form.insertAdjacentHTML('afterbegin', `<div class="draft-note"><span>Restored what you were writing.</span><button type="button" class="link-btn" data-action="discard-draft">Start fresh</button></div>`);
    }
    let t;
    form.addEventListener('input', () => { clearTimeout(t); t = setTimeout(() => writeDraft(modalDraft, form), 250); });
    form.addEventListener('change', () => writeDraft(modalDraft, form));
  }
  modalSnapshot = $('.draft-note', form || document) ? '' : modalText(); // a restored draft counts as unsaved work
  const first = $('#modal-body [autofocus]:not([hidden] *)');
  first && first.focus();
}
// Closing after a successful save (or any deliberate action in code).
function closeModal() { modalDraft = null; dlg.close(); }
// Closing because the person asked to (Cancel / Escape): check first if they'd lose typing.
function requestClose() {
  if (modalDirty() && !confirm('Discard what you’ve written?')) return;
  if (modalDraft) clearDraft(modalDraft);
  closeModal();
}
dlg.addEventListener('click', (e) => {
  if (e.target !== dlg) return; // a tap inside the window
  // A tap outside the window: close only if nothing has been typed.
  if (!modalDirty()) return closeModal();
  dlg.classList.remove('nudge'); void dlg.offsetWidth; dlg.classList.add('nudge');
  toast('Your writing is safe — tap Cancel if you meant to close');
});
dlg.addEventListener('cancel', (e) => { // Escape key / Android back gesture
  if (!modalDirty()) return;
  e.preventDefault();
  requestClose();
});

// ---------- unsaved review text ----------
const reviewDraft = (id) => { try { return localStorage.getItem(`bibliophile:draft:review:${id}`); } catch { return null; } };
function setReviewDraft(id, text) {
  try { text == null ? localStorage.removeItem(`bibliophile:draft:review:${id}`) : localStorage.setItem(`bibliophile:draft:review:${id}`, text); } catch {}
}
document.addEventListener('input', (e) => {
  if (e.target.id === 'review-text') setReviewDraft(e.target.dataset.book, e.target.value);
});

// ---------- router ----------
const routes = {
  '': viewHome,
  library: viewLibrary,
  book: viewBook,
  notes: viewNotes,
  review: viewReview,
  stats: viewStats,
  timer: viewTimer,
  foryou: viewForYou,
  settings: viewSettings,
  clubs: viewClubs,
  briefs: viewBriefs,
  brief: viewBrief,
  companion: viewCompanion,
  companions: viewCompanions,
  club: viewClub,
  join: viewJoin,
};
const NAV_ALIAS = { club: 'clubs', join: 'clubs', brief: 'briefs', companion: 'companions' };
const ui = { // transient UI state that survives re-renders
  libStatus: 'all', libSort: db.settings.libSort || 'year', libQuery: '',
  nKind: 'all', nQuery: '', nTag: '', nFav: false, nBook: '',
  bookKind: 'all', reviewQueue: null, reviewIdx: 0, revealed: false, dailyOffset: 0,
};

function render() {
  const [route, param] = location.hash.replace(/^#\/?/, '').split('/');
  const view = routes[route] || viewHome;
  const navRoute = NAV_ALIAS[route] || (routes[route] ? route : '');
  $$('.nav a').forEach((a) => a.classList.toggle('active', a.dataset.route === navRoute));
  // The Book club tab appears once you're signed in; personal mode looks exactly as before.
  $$('.nav-club').forEach((a) => { a.hidden = !localStorage.getItem(CLOUD_SESSION) && navRoute !== 'clubs'; });
  const main = $('#main');
  const scroll = window.scrollY;
  const sameRoute = main.dataset.route === location.hash;
  // Keep the cursor where it was if the page redraws while you're typing.
  const active = document.activeElement;
  const keep = sameRoute && active && main.contains(active) && active.id ? { id: active.id, a: active.selectionStart, b: active.selectionEnd } : null;
  main.innerHTML = view(decodeURIComponent(param || ''));
  if (keep) { const el = document.getElementById(keep.id); if (el) { el.focus(); try { el.setSelectionRange(keep.a, keep.b); } catch {} } }
  main.dataset.route = location.hash;
  if (sameRoute) window.scrollTo(0, scroll);
  else { window.scrollTo(0, 0); main.classList.remove('enter'); void main.offsetWidth; main.classList.add('enter'); }
  const due = db.items.length > 0 && !db.reviewLog[today()];
  $$('.review-dot').forEach((d) => d.hidden = !due);
  if (route !== 'brief') { stopSpeaking(); hlBtn.hidden = true; markPop.hidden = true; }
  document.body.classList.toggle('route-brief', route === 'brief');
  if (route === 'brief') { const nav = $('.nav'); document.documentElement.style.setProperty('--navh', getComputedStyle(nav).position === 'fixed' ? nav.offsetHeight + 'px' : '0px'); }
  renderTimerBar(route);
  Sound.show(route === 'timer');
  document.body.classList.toggle('route-timer', route === 'timer');
  // Opening a Library card: the page grows out of the card you tapped.
  if (ui.zoomFrom) {
    const r = ui.zoomFrom; ui.zoomFrom = null;
    if (route === 'library' && param && main.animate && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      main.classList.remove('enter');
      const m = main.getBoundingClientRect();
      const from = `inset(${Math.max(0, r.top - m.top)}px ${Math.max(0, m.right - r.right)}px ${Math.max(0, m.bottom - r.bottom)}px ${Math.max(0, r.left - m.left)}px round 22px)`;
      main.animate([{ clipPath: from, opacity: .7 }, { clipPath: 'inset(0px 0px 0px 0px round 0px)', opacity: 1 }], { duration: 460, easing: 'cubic-bezier(.2,.8,.2,1)' });
      $('.ledge', main)?.animate([{ transform: 'translateX(40px)', opacity: 0 }, { transform: 'none', opacity: 1 }], { duration: 520, delay: 160, easing: 'cubic-bezier(.2,.8,.2,1)', fill: 'backwards' });
    }
  }
  // Activity grids open on the most recent weeks.
  $$('.heatmap').forEach((h) => { h.scrollLeft = h.scrollWidth; });
}
window.addEventListener('hashchange', () => {
  // The link from a sign-in email, opened in a tab where the app was already running.
  if (/^#(access_token|error_description)=/.test(location.hash)) {
    loadCloud().then((C) => C.handleRedirect()).then((r) => { if (r) toast(r.ok ? `Signed in as ${r.email} — syncing your library` : r.message); render(); if (r?.ok) afterSignIn(); });
    return;
  }
  if (location.hash.split('/')[1] !== 'review') ui.reviewQueue = null;
  render();
});
onChange(render);

// ============ VIEWS ============

function viewHome() {
  const reading = db.books.filter((b) => b.status === 'reading');
  const year = new Date().getFullYear();
  const finishedThisYear = db.books.filter((b) => b.status === 'finished' && (b.finishedAt || '').startsWith(year)).length;
  const goal = db.settings.yearlyGoal || 0;
  const streak = reviewStreak();
  const reviewedToday = db.reviewLog[today()] || 0;
  const pool = db.items.filter((i) => i.text && i.kind !== 'word');
  const daily = pool.length ? pool[(hashHue(today()) * 7919 + ui.dailyOffset) % pool.length] : null;
  const recent = db.items.slice().sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 4);
  const hour = new Date().getHours();
  const greet = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';

  const dateLine = new Date().toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });

  if (!db.books.length && !db.items.length) {
    return `
      <section class="hero enter-up">
        <div class="ornament">❦</div>
        <h1>A commonplace book<br><em>for the books you love</em></h1>
        <p class="lede">Keep the books you read, the lines that stopped you, and what you made of them — then let them return to you, a few at a time, so they stay.</p>
        <div class="row gap center wrap">
          <button class="btn primary" data-action="add-book">Add your first book</button>
          <button class="btn" data-action="add-item">Save a passage</button>
        </div>
        <p class="small muted hero-foot">Already highlighting elsewhere? <a href="#/settings">Import from Kindle, Readwise or Goodreads</a></p>
      </section>`;
  }

  return `
    <header class="masthead">
      <div class="eyebrow">${esc(dateLine)}</div>
      <h1>${greet}${db.settings.name ? `, <em>${esc(db.settings.name)}</em>` : ''}</h1>
      <p class="muted">${plural(db.books.length, 'book')} on your shelves · ${plural(db.items.length, 'passage')} kept</p>
    </header>

    ${companionOnHome()}

    ${daily ? featuredPassage(daily) : ''}

    <div class="ledger">
      <a class="ledger-cell" href="#/review">
        <div class="eyebrow">Daily review</div>
        <div class="figure">${reviewedToday ? 'Complete' : plural(Math.min(db.settings.dailyReview, db.items.length), 'passage')}</div>
        <div class="muted small">${streak ? `${plural(streak, 'day')} unbroken` : 'Begin a streak today'} <span class="go">→</span></div>
      </a>
      <div class="ledger-cell">
        <div class="eyebrow">${year} reading</div>
        <div class="figure">${finishedThisYear}${goal ? `<span class="of"> of ${goal}</span>` : ''}</div>
        ${goal ? `<div class="progress"><span style="width:${Math.min(100, (finishedThisYear / goal) * 100)}%"></span></div>
        <div class="muted small">${finishedThisYear >= goal ? 'Goal reached — bravo' : goalPace(finishedThisYear, goal)}</div>` : ''}
      </div>
      <div class="ledger-cell actions-cell">
        <div class="eyebrow">Add to the collection</div>
        <button class="btn primary" data-action="add-item">Save a passage</button>
        <button class="btn" data-action="add-book">Add a book</button>
      </div>
    </div>

    ${plansOnHome()}
    ${briefOfTheDay()}

    ${homePicks()}

    <section class="section">
      <div class="section-head"><h2>On the nightstand</h2><a href="#/library" class="more">The library →</a></div>
      ${reading.length ? `<div class="reading-list">${reading.map(readingRow).join('')}</div>`
        : `<p class="muted">Nothing on the go. <a href="#/library">Choose something from your shelves</a> or <a href="#" data-action="add-book">add a book</a>.</p>`}
    </section>

    ${recent.length ? `
    <section class="section">
      <div class="section-head"><h2>Lately kept</h2><a href="#/notes" class="more">The notebook →</a></div>
      <div class="items masonry">${recent.map((i) => itemCard(i)).join('')}</div>
    </section>` : ''}
  `;
}

function featuredPassage(i) {
  const book = getBook(i.bookId);
  return `
    <section class="featured enter-up">
      <div class="eyebrow center">Passage of the day</div>
      <blockquote class="featured-quote">${nl2br(i.text)}</blockquote>
      <div class="featured-attr">
        ${book ? `<a href="#/book/${book.id}"><em>${esc(book.title)}</em></a>${book.author ? ` · ${esc(book.author)}` : ''}` : esc(i.source || '')}
      </div>
      <div class="featured-actions">
        <button class="link-btn" data-action="shuffle-daily">Another</button>
        <button class="link-btn" data-action="fav" data-id="${i.id}">${i.favorite ? '♥ Favourite' : '♡ Favourite'}</button>
        <button class="link-btn" data-action="card" data-id="${i.id}">Share</button>
      </div>
    </section>`;
}

function goalPace(done, goal) {
  const now = new Date();
  const start = new Date(now.getFullYear(), 0, 1);
  const frac = (now - start) / (365 * 864e5);
  const expected = goal * frac;
  const diff = Math.round(done - expected);
  return diff >= 0 ? (diff ? `${plural(diff, 'book')} ahead of pace` : 'right on pace') : `${plural(-diff, 'book')} behind pace`;
}

function readingRow(b) {
  const pct = b.pages ? Math.min(100, Math.round((b.currentPage / b.pages) * 100)) : 0;
  return `
    <div class="reading-row">
      <a href="#/book/${b.id}">${cover(b, 'md')}</a>
      <div class="grow">
        <a href="#/book/${b.id}" class="title">${esc(b.title)}</a>
        <div class="byline">${esc(b.author)}</div>
        ${b.pages ? `<div class="progress"><span style="width:${pct}%"></span></div>
          <div class="muted small">p. ${b.currentPage || 0} of ${b.pages} · ${pct}%</div>` : `<div class="muted small">${b.currentPage ? 'p. ' + b.currentPage : ''}</div>`}
      </div>
      <div class="col gap-sm">
        <button class="btn sm" data-action="timer-start" data-id="${b.id}">Start reading</button>
        <button class="btn sm ghost" data-action="log-session" data-id="${b.id}">Log progress</button>
        <button class="btn sm ghost" data-action="add-item" data-book="${b.id}">+ Highlight</button>
      </div>
    </div>`;
}

// Fill-in-the-blank: split a passage around the phrases you chose to hide.
function clozeParts(text, phrases) {
  const ps = (phrases || []).filter(Boolean).sort((a, b) => b.length - a.length).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (!ps.length) return [{ t: text, hit: false }];
  return String(text).split(new RegExp('(' + ps.join('|') + ')', 'gi')).map((t, k) => ({ t, hit: k % 2 === 1 }));
}
const clozeHTML = (text, phrases, mode) => clozeParts(text, phrases).map((p) => (!p.hit ? nl2br(p.t)
  : mode === 'blank' ? `<span class="cloze-blank" style="--len:${Math.min(28, Math.max(4, p.t.length))}ch" aria-label="blank"></span>`
  : `<mark class="cloze-mark">${nl2br(p.t)}</mark>`)).join('');
const normAnswer = (s) => String(s || '').toLowerCase().replace(/[’']/g, "'").replace(/[^\p{L}\p{N}' ]+/gu, ' ').replace(/\s+/g, ' ').trim();

function itemCard(i, opts = {}) {
  const book = getBook(i.bookId);
  const kind = KINDS[i.kind] || KINDS.highlight;
  const attribution = book
    ? `<a href="#/book/${book.id}">${esc(book.title)}</a>${book.author ? ` <span class="muted">· ${esc(book.author)}</span>` : ''}`
    : i.source ? esc(i.source) : '';
  const meta = [i.page && (/^\d/.test(i.page) ? `p. ${esc(i.page)}` : esc(i.page)), i.chapter && esc(i.chapter)].filter(Boolean).join(' · ');
  const body = i.kind === 'word'
    ? `<div class="word"><strong>${esc(i.text)}</strong>${i.note && !opts.hideMeaning ? `<div class="definition">${nl2br(i.note)}</div>` : ''}${i.context ? `<blockquote class="word-context">${contextWithWord(i.context, i.text)}</blockquote>` : ''}</div>`
    : `<blockquote class="${opts.big ? 'big' : ''}">${i.cloze?.length ? clozeHTML(i.text, i.cloze, 'mark') : nl2br(i.text)}</blockquote>${i.note ? `<div class="note"><span class="note-label">My note</span>${nl2br(i.note)}</div>` : ''}`;
  return `
    <article class="item kind-${i.kind}" data-id="${i.id}">
      <div class="item-top">
        <span class="kind-badge" title="${kind.label}">${i.kind === 'word' ? 'Vocabulary' : kind.label}</span>
        ${meta ? `<span class="muted small">${meta}</span>` : ''}
      </div>
      ${body}
      ${!opts.noAttribution && attribution ? `<div class="attribution">— ${attribution}</div>` : ''}
      ${i.tags?.length ? `<div class="tags">${i.tags.map((t) => `<a class="tag" href="#/notes" data-action="filter-tag" data-tag="${esc(t)}">#${esc(t)}</a>`).join('')}</div>` : ''}
      ${opts.noActions ? '' : `
      <div class="item-actions">
        <button class="icon-btn ${i.favorite ? 'fav' : ''}" data-action="fav" data-id="${i.id}" title="Favorite">${i.favorite ? '♥' : '♡'}</button>
        <button class="icon-btn" data-action="copy" data-id="${i.id}" title="Copy">⧉</button>
        ${i.kind !== 'word' ? `<button class="icon-btn word-btn" data-action="cloze-from" data-id="${i.id}" title="Select words in the passage, then tap to hide them in review (fill in the blank)">▁ Blank</button>` : ''}
        ${i.kind !== 'word' ? `<button class="icon-btn word-btn" data-action="word-from" data-id="${i.id}" title="Save a word from this passage (select it first)">+ Word</button><button class="icon-btn" data-action="card" data-id="${i.id}" title="Share as image">▣</button>` : ''}
        ${clubLinksOf(book).length && i.text ? (() => { const on = clubLinksOf(book).some((l) => i.sharedTo?.includes(l.cb)); return `<button class="icon-btn club-share-btn ${on ? 'on' : ''}" data-action="club-share-item" data-id="${i.id}" title="${on ? 'Shared with ' + esc(clubLinksOf(book).map((l) => l.name).join(', ')) + ' — tap to stop sharing' : 'Share with ' + esc(clubLinksOf(book).map((l) => l.name).join(', '))}">❧ ${on ? 'Shared' : 'Share'}</button>`; })() : ''}
        <button class="icon-btn" data-action="edit-item" data-id="${i.id}" title="Edit">✎</button>
        <button class="icon-btn" data-action="delete-item" data-id="${i.id}" title="Delete">🗑</button>
      </div>`}
    </article>`;
}

function shelfBook(b) {
  const n = itemsForBook(b.id).length;
  const when = b.status === 'finished' && b.finishedAt ? new Date(b.finishedAt + 'T12:00:00').toLocaleDateString(undefined, { month: 'short' }) : '';
  return `<a class="shelf-book" href="#/book/${b.id}">
    ${cover(b)}
    <div class="shelf-title">${esc(b.title)}</div>
    <div class="muted small">${esc(b.author)}</div>
    ${(b.status === 'reading' || b.status === 'paused') && b.pages ? `<div class="progress tile-progress" title="p. ${b.currentPage || 0} of ${b.pages}"><span style="width:${Math.min(100, Math.round(((b.currentPage || 0) / b.pages) * 100))}%"></span></div>` : ''}
    <div class="small shelf-meta">${b.rating ? stars(b.rating) : `<span class="status-pill s-${b.status}">${STATUSES[b.status]}</span>`}${n ? ` <span class="muted">· ${n} ❝</span>` : ''}${when && ui.libSort === 'year' ? ` <span class="muted">· ${when}</span>` : ''}</div>
  </a>`;
}

// "By year read": what you're reading now, then each year's finished books (newest first), then the rest.
// The groups are the same as always; each one is drawn as a card that opens onto its own page.
function libraryGroups(list) {
  const year = String(new Date().getFullYear());
  const goal = db.settings.yearlyGoal || 0;
  const byRecent = (x, y) => (y.finishedAt || '').localeCompare(x.finishedAt || '') || (y.updatedAt || '').localeCompare(x.updatedAt || '');
  const pct = (b) => (b.pages ? Math.min(100, Math.round(((b.currentPage || 0) / b.pages) * 100)) : 0);
  const groups = [];
  const reading = list.filter((b) => b.status === 'reading').sort((x, y) => pct(y) - pct(x));
  if (reading.length) {
    groups.push({ key: 'reading', title: 'Reading now', label: 'On the nightstand', books: reading, ledge: 'Closest to finishing',
      line: reading.slice(0, 2).map((b) => `${b.title.split(' ').slice(0, 3).join(' ')}${b.pages ? ` ${pct(b)}%` : ''}`).join(' · ') });
  }
  const finished = list.filter((b) => b.status === 'finished');
  const years = new Map();
  for (const b of finished) { const y = (b.finishedAt || '').slice(0, 4) || 'undated'; if (!years.has(y)) years.set(y, []); years.get(y).push(b); }
  [...years.keys()].filter((y) => y !== 'undated').sort().reverse().forEach((y) => {
    const books = years.get(y).sort(byRecent);
    const pages = books.reduce((t, x) => t + (Number(x.pages) || 0), 0);
    const rated = books.filter((x) => x.rating);
    const avg = rated.length ? rated.reduce((t, x) => t + x.rating, 0) / rated.length : 0;
    groups.push({
      key: y, year: y, title: y, books, label: y === year ? 'This year' : 'Finished in ' + y, ledge: `Top rated in ${y}`,
      goalText: y === year && goal ? `${books.length} of your ${goal}-book goal` : '',
      facts: [pages ? `${pages.toLocaleString()} pages` : '', avg ? `average ${fmtRating(Math.round(avg * 10) / 10)}★` : ''].filter(Boolean),
      progress: y === year && goal ? Math.min(100, (books.length / goal) * 100) : null,
    });
  });
  if (years.has('undated')) groups.push({ key: 'undated', title: 'Finished, date not set', label: 'Finished', books: years.get('undated'), line: 'Add a finish date (Edit) to place these in a year.' });
  const subs = { want: 'Up next', paused: 'Set aside for now', abandoned: 'Not for me, this time' };
  for (const st of ['want', 'paused', 'abandoned']) {
    const books = list.filter((b) => b.status === st);
    if (books.length) groups.push({ key: st, title: STATUSES[st], label: subs[st], line: subs[st], books: books.sort((x, y) => (y.updatedAt || '').localeCompare(x.updatedAt || '')), ledge: st === 'want' ? 'Most recently added' : '' });
  }
  return groups;
}

function libraryByYear(list) {
  return `<div class="group-cards">${libraryGroups(list).map((g) => {
    const fan = g.books.slice(0, 3);
    return `<a class="group-card ${g.year ? 'is-year' : ''}" href="#/library/${encodeURIComponent(g.key)}" data-zoom aria-label="${esc(g.title)}, ${plural(g.books.length, 'book')}">
      <div class="gc-meta"><span>${esc(g.label)}</span><span class="gc-count">${g.books.length}</span></div>
      <h2>${esc(g.title)}</h2>
      ${g.year ? `<p class="gc-facts">${[g.goalText, ...g.facts].filter(Boolean).map(esc).join(' · ')}</p>` : `<p class="gc-line">${esc(g.line || '')}</p>`}
      ${g.progress != null ? `<div class="progress gc-goal"><span style="width:${g.progress}%"></span></div>` : ''}
      <div class="fan n${fan.length}" aria-hidden="true">${fan.map((b) => cover(b)).join('')}</div>
    </a>`;
  }).join('')}</div>`;
}

// One group on its own page: a wooden ledge of covers, then every book in the group.
function viewLibraryGroup(key) {
  const q = ui.libQuery.toLowerCase();
  const list = db.books.filter((b) => (ui.libStatus === 'all' || (ui.libStatus === 'top' ? (b.rating || 0) >= 4 : b.status === ui.libStatus))
    && (!q || `${b.title} ${b.author} ${(b.tags || []).join(' ')}`.toLowerCase().includes(q)));
  const g = libraryGroups(list).find((x) => x.key === key);
  const back = '<a href="#/library" class="back">← Library</a>';
  if (!g) return back + '<p class="empty">Nothing here any more. <a href="#/library">Back to your library</a></p>';
  const gq = (ui.groupQuery || '').toLowerCase();
  const shown = g.books.filter((b) => !gq || `${b.title} ${b.author} ${(b.tags || []).join(' ')}`.toLowerCase().includes(gq));
  const ledge = !g.ledge || g.books.length < 2 ? [] : g.year ? [...g.books].sort((a, b) => (b.rating || 0) - (a.rating || 0)).slice(0, 10) : g.books.slice(0, 10);
  const filterNote = ui.libStatus !== 'all' || ui.libQuery ? `<p class="muted small group-filter">Showing ${ui.libStatus === 'top' ? '★ 4 and up' : ui.libStatus !== 'all' ? STATUSES[ui.libStatus].toLowerCase() : 'all'}${ui.libQuery ? ` matching “${esc(ui.libQuery)}”` : ''} · <a href="#" data-action="lib-status" data-value="all">show everything</a></p>` : '';
  return `${back}
    <header class="group-head">
      <h1>${esc(g.title)}</h1>
      <p class="gh-sub">${esc(g.year ? g.label : g.line || g.label)}</p>
      <div class="gh-facts"><span><b>${g.books.length}</b> ${g.books.length === 1 ? 'book' : 'books'}</span>${(g.facts || []).map((f) => `<span>${esc(f)}</span>`).join('')}</div>
      ${g.progress != null ? `<div class="progress gh-goal"><span style="width:${g.progress}%"></span></div><div class="muted small">${esc(g.goalText)}</div>` : ''}
      ${filterNote}
    </header>
    <div class="group-search"><input type="search" id="group-q" placeholder="Search ${esc(g.title)}…" value="${esc(ui.groupQuery || '')}" data-input="groupQuery"></div>
    ${gq || !ledge.length ? '' : `
      <div class="section-label"><span>${esc(g.ledge)}</span>${ledge.length > 3 ? '<span>scroll →</span>' : ''}</div>
      <div class="ledge-scroll"><div class="ledge">${ledge.map((b) => `<a class="ledge-book" href="#/book/${b.id}" title="${esc(b.title)}">${cover(b)}</a>`).join('')}</div></div>
      <div class="wood" aria-hidden="true"></div>`}
    <div class="section-label"><span>${gq ? `${shown.length} found` : `All ${g.books.length}`}</span><span>${g.year ? 'most recent first' : ''}</span></div>
    ${shown.length ? `<div class="shelf">${shown.map(shelfBook).join('')}</div>` : '<p class="empty">Nothing here matches that.</p>'}`;
}

function viewLibrary(group) {
  if (group) return viewLibraryGroup(group);
  const counts = { all: db.books.length, top: db.books.filter((b) => (b.rating || 0) >= 4).length };
  for (const b of db.books) counts[b.status] = (counts[b.status] || 0) + 1;
  const q = ui.libQuery.toLowerCase();
  let list = db.books.filter((b) => (ui.libStatus === 'all' || (ui.libStatus === 'top' ? (b.rating || 0) >= 4 : b.status === ui.libStatus))
    && (!q || `${b.title} ${b.author} ${(b.tags || []).join(' ')}`.toLowerCase().includes(q)));
  const sorters = {
    recent: (a, b) => (b.finishedAt || b.updatedAt || '').localeCompare(a.finishedAt || a.updatedAt || ''),
    title: (a, b) => a.title.localeCompare(b.title),
    author: (a, b) => (a.author.split(' ').pop() || '').localeCompare(b.author.split(' ').pop() || ''),
    rating: (a, b) => (b.rating || 0) - (a.rating || 0),
    highlights: (a, b) => itemsForBook(b.id).length - itemsForBook(a.id).length,
  };
  const grouped = ui.libSort === 'year';
  if (!grouped) list.sort(sorters[ui.libSort] || sorters.recent);
  const filters = ['all', 'reading', 'finished', 'want', 'paused', 'abandoned'];

  return `
    <header class="page-head">
      <h1>Library</h1>
      <div class="row gap wrap"><a class="btn" href="#/briefs">✧ Briefs</a><a class="btn" href="#/companions">✦ Companion</a><button class="btn primary" data-action="add-book">+ Add book</button></div>
    </header>
    <div class="toolbar">
      <div class="chips">
        ${filters.map((s) => `<button class="chip ${ui.libStatus === s ? 'on' : ''}" data-action="lib-status" data-value="${s}">${s === 'all' ? 'All' : STATUSES[s]} <span class="count">${counts[s] || 0}</span></button>`).join('')}
        <button class="chip ${ui.libStatus === 'top' ? 'on' : ''}" data-action="lib-status" data-value="top">★ 4 and up <span class="count">${counts.top}</span></button>
      </div>
      <div class="row gap">
        <input type="search" placeholder="Search books…" value="${esc(ui.libQuery)}" data-input="libQuery">
        <select data-change="libSort" aria-label="Arrange by">
          ${Object.entries({ year: 'By year read', recent: 'Recent', title: 'Title', author: 'Author', rating: 'Rating', highlights: 'Most highlights' }).map(([k, v]) => `<option value="${k}" ${ui.libSort === k ? 'selected' : ''}>${v}</option>`).join('')}
        </select>
      </div>
    </div>
    ${!list.length ? `<p class="empty">No books here yet.</p>`
      : grouped ? libraryByYear(list)
      : `<div class="shelf">${list.map(shelfBook).join('')}</div>`}
  `;
}

function viewBook(id) {
  const b = getBook(id);
  if (!b) return `<p class="empty">Book not found. <a href="#/library">Back to library</a></p>`;
  const items = itemsForBook(b.id);
  const kinds = [...new Set(items.map((i) => i.kind))];
  const shown = items
    .filter((i) => ui.bookKind === 'all' || i.kind === ui.bookKind)
    .sort((a, c) => (parseFloat(String(a.page).replace(/[^\d.]/g, '')) || 1e9) - (parseFloat(String(c.page).replace(/[^\d.]/g, '')) || 1e9) || a.createdAt.localeCompare(c.createdAt));
  const pct = b.pages ? Math.min(100, Math.round(((b.currentPage || 0) / b.pages) * 100)) : 0;
  const sessions = (b.sessions || []).slice().sort((x, y) => y.date.localeCompare(x.date));
  const daysToRead = b.startedAt && b.finishedAt ? Math.max(1, Math.round((new Date(b.finishedAt) - new Date(b.startedAt)) / 864e5) + 1) : 0;

  return `
    <a href="#/library" class="back">← Library</a>
    <section class="book-head">
      <div class="cover-col">
        ${cover(b, 'lg')}
        <button class="link-btn" data-action="change-cover" data-id="${b.id}">${hasSavedCover(b.id) ? 'Change cover' : 'Choose a cover'}</button>
      </div>
      <div class="grow">
        <h1>${esc(b.title)}</h1>
        <p class="author">${esc(b.author)}${b.year ? ` <span class="muted">· ${esc(b.year)}</span>` : ''}</p>
        ${clubLinksOf(b).map((l) => `<a class="club-chip" href="#/club/${esc(l.club)}">❧ Reading with ${esc(l.name)} →</a>`).join('')}
        <div class="row gap wrap center-v">
          <select data-action-change="status" data-id="${b.id}" class="status-select s-${b.status}">
            ${Object.entries(STATUSES).map(([k, v]) => `<option value="${k}" ${b.status === k ? 'selected' : ''}>${v}</option>`).join('')}
          </select>
          ${stars(b.rating, b.id)}
        </div>
        ${b.status === 'want' ? '' : aspectPanel(b)}
        <dl class="facts">
          ${b.pages ? `<div><dt>Pages</dt><dd>${b.pages}</dd></div>` : ''}
          <div><dt>Format</dt><dd class="cap">${esc(b.format || '—')}</dd></div>
          ${b.startedAt ? `<div><dt>Started</dt><dd>${fmtDate(b.startedAt)}</dd></div>` : ''}
          ${b.finishedAt ? `<div><dt>Finished</dt><dd>${fmtDate(b.finishedAt)}</dd></div>` : ''}
          ${daysToRead ? `<div><dt>Took</dt><dd>${plural(daysToRead, 'day')}</dd></div>` : ''}
        </dl>
        ${b.status === 'reading' && b.pages ? `<div class="progress"><span style="width:${pct}%"></span></div><div class="muted small">p. ${b.currentPage || 0} of ${b.pages} · ${pct}%</div>` : ''}
        ${b.tags?.length ? `<div class="tags">${b.tags.map((t) => `<span class="tag">#${esc(t)}</span>`).join('')}</div>` : ''}
        <div class="row gap wrap actions">
          <button class="btn primary" data-action="add-item" data-book="${b.id}">+ Add highlight</button>
          <button class="btn" data-action="scan" data-book="${b.id}">📷 Scan a page</button>
          ${b.brief ? `<a class="btn" href="#/brief/${b.id}">✧ Read the brief</a>` : ''}
          <a class="btn" href="#/companion/${b.id}">✦ Companion</a>
          <button class="btn" data-action="timer-start" data-id="${b.id}">Start reading</button>
          <button class="btn" data-action="log-session" data-id="${b.id}">Log reading</button>
          <button class="btn" data-action="edit-book" data-id="${b.id}">Edit</button>
          <button class="btn ghost" data-action="social" data-id="${b.id}">Create a post</button>
          <button class="btn ghost" data-action="export-book" data-id="${b.id}">Export .md</button>
        </div>
      </div>
    </section>

    <section class="section">
      <div class="section-head"><h2>My review</h2>${b.review ? `<span class="muted small">${b.reviewUpdatedAt ? 'Edited ' + fmtDate(b.reviewUpdatedAt) : ''}</span>` : ''}</div>
      <div class="card review-box">
        ${(() => { const draft = reviewDraft(b.id); const text = draft ?? b.review; return `
        <textarea id="review-text" data-book="${b.id}" rows="${text ? Math.min(16, text.split('\n').length + 3) : 4}" placeholder="What did you think? What will you remember? Who would you recommend it to?">${esc(text)}</textarea>
        ${draft != null && draft !== b.review ? `<p class="unsaved-note">Unsaved changes — they're kept until you save. <button class="link-btn" data-action="discard-review" data-id="${b.id}">Undo changes</button></p>` : ''}`; })()}
        <div class="voice-row">
          ${micButton('#review-text', 'Speak your review', 'note')}
          <button class="link-btn" data-action="tidy-review" data-id="${b.id}" title="${hasAI() ? 'Edit your spoken notes into clean prose with AI' : 'Basic clean-up (add a free AI key in Settings for a proper edit)'}">✦ Tidy${hasAI() ? ' with AI' : ''}</button>
          <span class="interim muted"></span>
        </div>
        <div class="row gap between center-v">
          <span class="muted small">Prompts: <a href="#" data-action="prompt" data-text="In one sentence, this book is about ">One-line summary</a> · <a href="#" data-action="prompt" data-text="It changed how I think about ">What changed</a> · <a href="#" data-action="prompt" data-text="I'd recommend it to ">Recommend to</a></span>
          <button class="btn primary sm" data-action="save-review" data-id="${b.id}">Save review</button>
        </div>
      </div>
    </section>

    <section class="section">
      <div class="section-head">
        <h2>Highlights & notes <span class="muted">${items.length}</span></h2>
        ${kinds.length > 1 ? `<div class="chips">${['all', ...kinds].map((k) => `<button class="chip ${ui.bookKind === k ? 'on' : ''}" data-action="book-kind" data-value="${k}">${k === 'all' ? 'All' : KINDS[k].label + 's'}</button>`).join('')}</div>` : ''}
      </div>
      ${shown.length ? `<div class="items">${shown.map((i) => itemCard(i, { noAttribution: true })).join('')}</div>`
        : `<p class="empty">No highlights yet. <a href="#" data-action="add-item" data-book="${b.id}">Save the first one</a>.</p>`}
    </section>

    ${sessions.length ? `
    <section class="section">
      <h2>Reading log</h2>
      <table class="log">
        <thead><tr><th>Date</th><th>Pages</th><th>Time</th><th></th></tr></thead>
        <tbody>${sessions.map((s) => `<tr><td>${fmtDate(s.date)}</td><td>${s.fromPage} → ${s.toPage} <span class="muted">(${Math.max(0, s.toPage - s.fromPage)})</span></td><td>${s.minutes ? s.minutes + ' min' : '—'}</td><td><button class="icon-btn" data-action="delete-session" data-id="${b.id}" data-session="${s.id}" title="Remove">×</button></td></tr>`).join('')}</tbody>
      </table>
    </section>` : ''}

    <p class="danger-zone"><button class="btn ghost danger sm" data-action="delete-book" data-id="${b.id}">Delete book</button></p>
  `;
}

function viewNotes() {
  const q = ui.nQuery.toLowerCase();
  const list = db.items.filter((i) => {
    if (ui.nKind !== 'all' && i.kind !== ui.nKind) return false;
    if (ui.nFav && !i.favorite) return false;
    if (ui.nTag && !(i.tags || []).includes(ui.nTag)) return false;
    if (ui.nBook === '_none' && i.bookId) return false;
    if (ui.nBook && ui.nBook !== '_none' && i.bookId !== ui.nBook) return false;
    if (q) {
      const b = getBook(i.bookId);
      const hay = `${i.text} ${i.note} ${i.context || ''} ${i.source} ${(i.tags || []).join(' ')} ${b ? b.title + ' ' + b.author : ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  }).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const tags = allTags();
  const books = db.books.filter((b) => itemsForBook(b.id).length).sort((a, b) => a.title.localeCompare(b.title));

  return `
    <header class="page-head">
      <h1>Notebook</h1>
      <div class="row gap"><button class="btn" data-action="scan">📷 Scan a page</button><button class="btn primary" data-action="add-item">+ New</button></div>
    </header>
    <div class="toolbar">
      <input type="search" class="grow" placeholder="Search every highlight, note and word…" value="${esc(ui.nQuery)}" data-input="nQuery" autofocus>
      <div class="row gap wrap">
        <select data-change="nKind">
          <option value="all">All types</option>
          ${Object.entries(KINDS).map(([k, v]) => `<option value="${k}" ${ui.nKind === k ? 'selected' : ''}>${v.label}s</option>`).join('')}
        </select>
        <select data-change="nBook">
          <option value="">All sources</option>
          <option value="_none" ${ui.nBook === '_none' ? 'selected' : ''}>Not from a book</option>
          ${books.map((b) => `<option value="${b.id}" ${ui.nBook === b.id ? 'selected' : ''}>${esc(b.title)}</option>`).join('')}
        </select>
        <button class="chip ${ui.nFav ? 'on' : ''}" data-action="toggle-fav-filter">♥ Favorites</button>
      </div>
    </div>
    ${tags.length ? `<div class="chips tag-cloud">${tags.slice(0, 30).map(([t, n]) => `<button class="chip sm ${ui.nTag === t ? 'on' : ''}" data-action="filter-tag" data-tag="${esc(t)}">#${esc(t)} <span class="count">${n}</span></button>`).join('')}</div>` : ''}
    <p class="muted small">${plural(list.length, 'result')}</p>
    ${list.length ? `<div class="items masonry">${list.map((i) => itemCard(i)).join('')}</div>` : `<p class="empty">Nothing matches.</p>`}
  `;
}

// Key ideas from your briefs come back in daily review as "Did you try it?" nudges.
// Their spacing lives with the brief (brief.ideaRv), so it syncs like the rest of the brief.
function allIdeas() {
  return db.books.filter((b) => b.brief?.ideas?.length).flatMap((b) => b.brief.ideas.map((x, i) => ({ b, x, i, st: b.brief.ideaRv?.[i] || null })));
}
function ideaIsDue(t) {
  if (t.st?.retired) return false;
  return (t.st?.due || addDays((t.b.brief.createdAt || today()).slice(0, 10), 1)) <= today();
}
function getIdea(key) {
  const [, bid, i] = String(key).split(':');
  const b = getBook(bid), x = b?.brief?.ideas?.[Number(i)];
  return x ? { b, x, i: Number(i), st: b.brief.ideaRv?.[Number(i)] || null } : null;
}
const ideaKey = (t) => `idea:${t.b.id}:${t.i}`;
function dueIdeaKeys(limit) {
  const due = allIdeas().filter(ideaIsDue);
  const seed = hashHue(today());
  return due.map((t, k) => [((k + 1) * 2654435761 + seed) % 1000, t]).sort((a, c) => a[0] - c[0]).slice(0, limit).map(([, t]) => ideaKey(t));
}
function reviewIdea(key, answer) {
  const t = getIdea(key); if (!t) return;
  const rv = { ...(t.st || {}), seen: (t.st?.seen || 0) + 1, last: today() };
  if (answer === 'tried') { rv.tried = [...(rv.tried || []), today()]; rv.interval = Math.min(180, Math.max(14, Math.round((rv.interval || 6) * 2.5))); }
  else if (answer === 'later') rv.interval = 2;
  else rv.retired = true;
  rv.due = addDays(today(), rv.interval || 2);
  t.b.brief.ideaRv = { ...(t.b.brief.ideaRv || {}), [t.i]: rv };
  db.reviewLog[today()] = (db.reviewLog[today()] || 0) + 1;
  save();
}
function reviewIdeaCard(key, queue, streak, theme) {
  const t = getIdea(key);
  const tried = t.st?.tried || [];
  return `
    <header class="page-head">
      <h1>${theme ? esc(themeName(theme)) : 'Daily review'}</h1>
      <span class="muted">${ui.reviewIdx + 1} / ${queue.length}${streak ? ` · ${plural(streak, 'day')} streak` : ''}</span>
    </header>
    <div class="progress thin"><span style="width:${(ui.reviewIdx / queue.length) * 100}%"></span></div>
    ${reviewThemes()}
    <div class="review-stage">
      <article class="item review-card idea-card">
        <div class="item-top"><span class="kind-badge">Key idea · try this</span></div>
        <h2 class="idea-title">${esc(t.x.title)}</h2>
        <blockquote class="big">${esc(t.x.text)}</blockquote>
        ${t.x.try ? `<div class="idea-try"><b>Try this</b>${esc(t.x.try)}</div>` : ''}
        <div class="attribution">— from your brief of <a href="#/brief/${t.b.id}">${esc(t.b.title)}</a>${tried.length ? ` · you've tried it ${tried.length === 1 ? 'once' : plural(tried.length, 'time')}, last on ${fmtDate(tried[tried.length - 1])}` : ''}</div>
      </article>
      <p class="idea-ask">${tried.length ? 'Did you try it again?' : 'Did you try it?'}</p>
      <div class="review-buttons">
        <button class="btn primary" data-action="review-idea" data-value="tried" title="Comes back in a few weeks">Yes, I tried it</button>
        <button class="btn" data-action="review-idea" data-value="later" title="Comes back in a couple of days">Not yet, remind me</button>
        <button class="btn ghost" data-action="review-idea" data-value="never" title="Stop showing this idea">Not for me</button>
      </div>
    </div>`;
}

// Themed reviews: everything, favourites, fill-in-the-blank cards, one tag, or one book.
function themeName(t) {
  if (!t || t.type === 'all') return 'Everything';
  if (t.type === 'fav') return 'Favourites';
  if (t.type === 'cloze') return 'Fill in the blank';
  if (t.type === 'ideas') return 'Key ideas';
  if (t.type === 'tag') return '#' + t.value;
  if (t.type === 'book') return getBook(t.value)?.title || 'This book';
  return '';
}
function reviewThemes() {
  const live = db.items.filter((i) => i.text && !i.rv?.archived);
  if (live.length < 2 && !allIdeas().length) return '';
  const cur = ui.reviewTheme || { type: 'all' };
  const count = (t) => live.filter((i) => themeMatches(i, t)).length;
  const tagCounts = {};
  for (const i of live) for (const t of i.tags || []) tagCounts[t] = (tagCounts[t] || 0) + 1;
  const tags = Object.entries(tagCounts).filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1]).slice(0, 8);
  const books = db.books.map((b) => [b, live.filter((i) => i.bookId === b.id).length]).filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1]);
  const chip = (t, label, n) => `<button class="chip ${cur.type === t.type && (cur.value || '') === (t.value || '') ? 'on' : ''}" data-action="review-theme" data-type="${t.type}" data-value="${esc(t.value || '')}">${label}${n != null ? ` <span class="count">${n}</span>` : ''}</button>`;
  const fav = count({ type: 'fav' }), cloze = count({ type: 'cloze' });
  const ideas = allIdeas().filter((t) => !t.st?.retired).length;
  return `<div class="review-themes" role="group" aria-label="What to review">
    ${chip({ type: 'all' }, 'Everything')}
    ${fav ? chip({ type: 'fav' }, '♥ Favourites', fav) : ''}
    ${cloze ? chip({ type: 'cloze' }, '▁ Fill in the blank', cloze) : ''}
    ${ideas ? chip({ type: 'ideas' }, '✦ Key ideas', ideas) : ''}
    ${tags.map(([t, n]) => chip({ type: 'tag', value: t }, '#' + esc(t), n)).join('')}
    ${books.length ? `<select class="theme-book" data-change="reviewBook" aria-label="Review one book"><option value="">One book…</option>${books.map(([b, n]) => `<option value="${b.id}" ${cur.type === 'book' && cur.value === b.id ? 'selected' : ''}>${esc(b.title)} (${n})</option>`).join('')}</select>` : ''}
  </div>`;
}

function viewReview() {
  const theme = ui.reviewTheme && ui.reviewTheme.type !== 'all' ? ui.reviewTheme : null;
  if (!ui.reviewQueue) {
    const doneToday = (db.reviewLog[today()] || 0) >= db.settings.dailyReview;
    // A themed review is there whenever you want one; the everyday review stops when today's is done.
    if (theme?.type === 'ideas') {
      const due = dueIdeaKeys(db.settings.dailyReview || 5);
      const rest = allIdeas().filter((t) => !t.st?.retired && !due.includes(ideaKey(t))).map(ideaKey).sort(() => Math.random() - 0.5);
      ui.reviewQueue = [...due, ...rest].slice(0, Math.max(db.settings.dailyReview || 5, due.length));
    } else {
      ui.reviewQueue = doneToday && !theme ? [] : buildReviewQueue(theme);
      if (!theme && !doneToday) ui.reviewQueue.push(...dueIdeaKeys(2)); // a couple of "Did you try it?" nudges a day
    }
    ui.reviewIdx = 0; ui.revealed = false; ui.clozeGuess = '';
  }
  const queue = ui.reviewQueue;
  const streak = reviewStreak();
  if (!db.items.length && !allIdeas().length) {
    return `<header class="page-head"><h1>Daily review</h1></header>
      <p class="empty">Save a few highlights first — they'll come back to you here, a handful a day, spaced out so you remember them.</p>`;
  }
  if (ui.reviewIdx >= queue.length) {
    return reviewThemes() + `
      <div class="review-done">
        <div class="ornament">❦</div>
        <h1>${theme ? (queue.length ? `That's your ${esc(themeName(theme))} review` : `Nothing to review in ${esc(themeName(theme))} yet`) : "That's today's review"}</h1>
        <p class="muted">${streak ? `${plural(streak, 'day')} unbroken. ` : ''}More will be waiting tomorrow.</p>
        <div class="row gap center">
          <button class="btn" data-action="review-more">Review a few more</button>
          <a class="btn primary" href="#/">Home</a>
        </div>
      </div>`;
  }
  if (String(queue[ui.reviewIdx]).startsWith('idea:')) {
    if (getIdea(queue[ui.reviewIdx])) return reviewIdeaCard(queue[ui.reviewIdx], queue, streak, theme);
    ui.reviewIdx++; return viewReview();
  }
  const item = getItem(queue[ui.reviewIdx]);
  if (!item) { ui.reviewIdx++; return viewReview(); }
  const isWord = item.kind === 'word';
  const isCloze = !isWord && item.cloze?.length;
  const single = isCloze && item.cloze.length === 1;
  const guessRight = single && ui.clozeGuess && normAnswer(ui.clozeGuess) === normAnswer(item.cloze[0]);
  return `
    <header class="page-head">
      <h1>${theme ? esc(themeName(theme)) : 'Daily review'}</h1>
      <span class="muted">${ui.reviewIdx + 1} / ${queue.length}${streak ? ` · ${plural(streak, 'day')} streak` : ''}</span>
    </header>
    <div class="progress thin"><span style="width:${(ui.reviewIdx / queue.length) * 100}%"></span></div>
    ${reviewThemes()}
    <div class="review-stage">
      ${isCloze && !ui.revealed ? `
        <article class="item review-card cloze-card">
          <div class="item-top"><span class="kind-badge">Fill in the blank</span></div>
          <blockquote class="big">${clozeHTML(item.text, item.cloze, 'blank')}</blockquote>
          ${getBook(item.bookId) ? `<div class="attribution">— ${esc(getBook(item.bookId).title)}</div>` : ''}
          <form class="cloze-form" data-form="cloze">
            ${single ? `<input name="guess" id="cloze-guess" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="Type what's missing (optional)">` : '<p class="muted">Can you remember the missing words?</p>'}
            <button class="btn">Show answer</button>
          </form>
        </article>` : ''}
      ${isCloze && ui.revealed && single && ui.clozeGuess ? `<p class="cloze-verdict ${guessRight ? 'right' : 'close'}">${guessRight ? '✓ Exactly right' : `You wrote “${esc(ui.clozeGuess)}”`}</p>` : ''}
      ${isWord && !ui.revealed ? `
        <article class="item kind-word review-card">
          <div class="item-top"><span class="kind-badge">Vocabulary</span></div>
          <div class="word"><strong>${esc(item.text)}</strong>${item.context ? `<blockquote class="word-context">${contextWithWord(item.context, item.text)}</blockquote>` : ''}</div>
          <p class="muted">Do you remember what it means?</p>
          <button class="btn" data-action="reveal">Show meaning</button>
        </article>`
        : isCloze && !ui.revealed ? '' : `<div class="review-card">${itemCard(item, { big: true, noActions: true })}</div>`}
      <div class="review-buttons">
        <button class="btn" data-action="review" data-value="again" title="Show it again in a couple of days">Again soon</button>
        <button class="btn primary" data-action="review" data-value="good" title="Spaces it out further">Good</button>
        <button class="btn" data-action="review" data-value="later" title="Push it far into the future">Much later</button>
        <button class="btn ghost" data-action="review" data-value="never" title="Stop showing this in reviews">Retire</button>
      </div>
      <div class="row gap center small">
        <a href="#" data-action="fav" data-id="${item.id}">${item.favorite ? '♥ Favorited' : '♡ Favorite'}</a>
        <a href="#" data-action="edit-item" data-id="${item.id}">✎ Add a thought</a>
        ${item.kind !== 'word' ? `<a href="#" data-action="card" data-id="${item.id}">▣ Share</a>` : ''}
      </div>
    </div>`;
}

let statsEnriching = false;
function viewStats() {
  // Genres come from Open Library subjects; look them up quietly for books that don't have them yet.
  if (!statsEnriching && db.books.some((b) => !b.ol?.at)) {
    statsEnriching = true;
    Recs.enrichLibrary().then((n) => { if (n && location.hash.startsWith('#/stats')) render(); }).catch(() => {});
  }
  const live = db.timer ? timerMs() / 60000 : 0;
  return statsHTML(live, { fmtDate });
}

function viewSettings() {
  const s = db.settings;
  const bytes = new Blob([JSON.stringify(db)]).size;
  return `
    <header class="page-head"><h1>Settings</h1></header>
${accountSection()}

    <section class="card section">
      <h2>Preferences</h2>
      <form class="form" data-form="settings">
        <label>Your name <input name="name" value="${esc(s.name)}" placeholder="for the greeting"></label>
        <label>Yearly reading goal (books) <input name="yearlyGoal" type="number" min="0" value="${s.yearlyGoal}"></label>
        <label>Daily reading goal (minutes) <input name="dailyMinutes" type="number" min="5" max="600" value="${s.dailyMinutes || 30}"></label>
        <label>Passages per daily review <input name="dailyReview" type="number" min="1" max="50" value="${s.dailyReview}"></label>
        <label>Theme
          <select name="theme">${Object.entries({ auto: 'Follow device', light: 'Soft Ivory (light)', dark: 'Night Reading (dark)' }).map(([k, v]) => `<option value="${k}" ${s.theme === k ? 'selected' : ''}>${v}</option>`).join('')}</select>
        </label>
        <button class="btn primary">Save</button>
      </form>
    </section>

    <section class="card section">
      <h2>Import</h2>
      <p class="muted small">Duplicates are skipped, so it's safe to re-import an updated file.</p>
      <div class="import-grid">
        <label class="import-box"><b>Kindle</b><span class="muted small">My Clippings.txt (on your Kindle over USB, in /documents)</span><input type="file" accept=".txt" data-import="kindle"></label>
        <label class="import-box"><b>Readwise</b><span class="muted small">CSV from readwise.io/export</span><input type="file" accept=".csv" data-import="readwise"></label>
        <label class="import-box"><b>Goodreads</b><span class="muted small">CSV from My Books → Import/Export</span><input type="file" accept=".csv" data-import="goodreads"></label>
        <label class="import-box"><b>Bibliophile backup</b><span class="muted small">.json file exported below (merges)</span><input type="file" accept=".json" data-import="json"></label>
      </div>
    </section>

    <section class="card section" id="spotify-settings">
      <h2>Spotify <span class="muted small">optional · Premium</span></h2>
      <p class="muted small">Play your own playlists in the reading room, with music that pauses when you pause the timer. Spotify only lets apps do this through your own free "developer app" — a one-time setup of about ten minutes:</p>
      <ol class="setup-steps">
        <li>Open <a href="https://developer.spotify.com/dashboard" target="_blank" rel="noopener">developer.spotify.com/dashboard</a>, sign in with your Spotify account and accept the terms.</li>
        <li>Click <b>Create app</b>. Name: <i>Bibliophile</i>. Description: <i>Reading room music</i>.</li>
        <li>Under <b>Redirect URIs</b>, paste exactly this and click <b>Add</b>:
          <div class="copy-row"><code id="sp-redirect">${esc(Spotify.redirectUri())}</code><button type="button" class="btn sm" data-action="copy-redirect">Copy</button></div></li>
        <li>Under <b>Which API/SDKs</b>, tick <b>Web API</b> and <b>Web Playback SDK</b>, agree, and <b>Save</b>.</li>
        <li>Open the app's <b>Settings</b>, copy the <b>Client ID</b> and paste it below. (You don't need the client secret.)</li>
        <li>If Spotify later says your account isn't registered: in the app's <b>User Management</b>, add your name and the email of your Spotify account.</li>
      </ol>
      <form class="form" data-form="spotify">
        <label>Client ID <input name="spotifyClientId" autocomplete="off" spellcheck="false" value="${esc(s.spotifyClientId || '')}" placeholder="32 letters and numbers"></label>
        <div class="row gap wrap center-v">
          <button class="btn">Save</button>
          ${s.spotifyClientId ? (Spotify.isConnected()
            ? '<span class="sp-ok">✓ Connected</span><button type="button" class="btn ghost danger" data-action="sp-disconnect">Disconnect</button>'
            : '<button type="button" class="btn primary" data-action="sp-connect">Connect Spotify</button>') : ''}
        </div>
      </form>
      <p class="muted small">Your Spotify sign-in stays in this browser and is never put in backups. Free calming sounds and radio work without any of this.</p>
    </section>

    <section class="card section">
      <h2>AI assistant <span class="muted small">optional</span></h2>
      <p class="muted small">Used to tidy what you dictate (notes and reviews become clear sentences; passages read from a book only get punctuation), for <b>Tidy with AI</b> on reviews and <b>Create a post</b> (captions and reel scripts). It uses Google's Gemini, which has a free tier: get a key at <a href="https://aistudio.google.com/apikey" target="_blank" rel="noopener">aistudio.google.com/apikey</a> (sign in with Google, click <i>Create API key</i>), then paste it here.</p>
      <p class="muted small">The key is stored only in this browser and is never included in backups. Text is sent to Google only when you press an AI button. On the free tier, Google may use what you send to improve its products — don't send anything private.</p>
      <p class="muted small"><b>It's free:</b> you can't be charged unless you add a card (billing) to your Google project yourself. Google's free allowance is small and changes often — roughly a few hundred requests a day on the "Lite" models the app uses. When it runs out, the app carries on without AI until it resets.</p>
      <form class="form" data-form="ai">
        <label>Gemini API key <input name="geminiKey" type="password" autocomplete="off" value="${esc(s.geminiKey || '')}" placeholder="AIza…"></label>
        <label class="check"><input type="checkbox" name="autoTidy" ${s.autoTidy !== false ? 'checked' : ''}> Tidy dictation automatically when I stop speaking</label>
        <label class="check"><input type="checkbox" name="penHighlight" ${s.penHighlight !== false ? 'checked' : ''}> Apple Pencil highlights as I draw over a brief (a finger still scrolls)</label>
        ${s.geminiKey ? (() => { const u = aiUsage(); return `<p class="ai-usage">${u.model ? `Using <b>${esc(u.model)}</b> · ` : ''}${plural(u.today, 'AI request')} today · free allowance resets around ${resetTimeLocal()}</p>`; })() : ''}
        <details class="advanced"><summary>Advanced</summary>
          <label>Model <input name="geminiModel" value="${esc(s.geminiModelManual ? s.geminiModel || '' : '')}" placeholder="leave empty — the app picks the free model with the biggest allowance"></label>
        </details>
        <div class="row gap wrap">
          <button class="btn primary">Save key</button>
          <button type="button" class="btn" data-action="test-ai">Test it</button>
          ${s.geminiKey ? '<button type="button" class="btn ghost danger" data-action="remove-ai">Remove key</button>' : ''}
        </div>
      </form>
    </section>

    <section class="card section">
      <h2>Covers</h2>
      <p class="muted small">${savedCoverCount()} of ${plural(db.books.length, 'book')} have their cover saved in the app, so they show offline and appear in your year image. Covers come from Open Library, then Google Books, and are downloaded through <a href="https://wsrv.nl" target="_blank" rel="noopener">wsrv.nl</a>, a free image relay. Saved covers are included in your backup file.</p>
      <button class="btn" data-action="save-all-covers">Save all covers</button>
    </section>

    <section class="card section">
      <h2>Backup & export</h2>
      <p class="muted small">Your data lives only in this browser (${(bytes / 1024).toFixed(1)} KB). Export a backup now and then — especially before clearing browser data or switching devices.${db.lastBackup ? ` Last backup: ${fmtDate(db.lastBackup)}.` : ''}</p>
      <div class="row gap wrap">
        <button class="btn primary" data-action="export-json">Download backup (.json)</button>
        <button class="btn" data-action="export-md">Export everything as Markdown</button>
        <label class="btn ghost">Restore (replace all)…<input type="file" accept=".json" data-import="json-replace" hidden></label>
      </div>
    </section>

    <section class="card section">
      <h2>Keyboard shortcuts</h2>
      <ul class="shortcuts">
        <li><kbd>n</kbd> new highlight</li><li><kbd>b</kbd> new book</li><li><kbd>/</kbd> search notebook</li>
        <li><kbd>r</kbd> daily review</li><li><kbd>t</kbd> reading timer</li><li><kbd>1</kbd>–<kbd>3</kbd> answer in review</li>
      </ul>
    </section>

    <p class="danger-zone"><button class="btn ghost danger sm" data-action="wipe">Erase all data</button></p>
  `;
}

// ============ ACCOUNT & SYNC (optional) ============
// Personal mode is the default: no account, and the sync code isn't even loaded.
let Cloud = null;
const CLOUD_SESSION = 'bibliophile:cloud-session';
async function loadCloud() {
  if (Cloud) return Cloud;
  const m = await import('./cloud.js');
  m.init({
    onChange: refreshAccount,
    // Save covers for books that arrived from another device (only when there's something new to fetch).
    onPulled: (books) => {
      for (const c of books) {
        const b = !c.deleted && getBook(c.id);
        if (!b) continue;
        if (c.coverChanged && b.cover) ensureCover(b, { force: true });
        else if (c.isNew && b.cover && !hasSavedCover(b.id)) ensureCover(b);
      }
    },
  });
  Cloud = m;
  return m;
}
// Sync status changes redraw only the Account section, so nothing else on Settings is disturbed.
function refreshAccount() {
  const el = $('#account');
  if (!el) return;
  if (el.contains(document.activeElement) && document.activeElement.matches('input')) {
    const line = $('.sync-line', el), st = Cloud.getStatus();
    if (line && st.signedIn) line.innerHTML = $('.sync-line', new DOMParser().parseFromString(accountSection(), 'text/html'))?.innerHTML || line.innerHTML;
    return;
  }
  const open = $('details', el)?.open;
  el.outerHTML = accountSection();
  if (open && $('#account details')) $('#account details').open = true;
}
const cloudWanted = () => !!localStorage.getItem(CLOUD_SESSION) || !!localStorage.getItem('bibliophile:cloud-config') || ui.cloudOpen;
const ago = (iso) => {
  if (!iso) return 'not yet';
  const m = Math.round((Date.now() - new Date(iso)) / 60000);
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : fmtDate(iso);
};

function accountSection() {
  const st = Cloud?.getStatus();
  const head = `<h2>Account & sync <span class="muted small">optional</span></h2>`;
  if (!st || (!st.signedIn && !ui.cloudOpen && !st.configured)) {
    return `<section class="card section" id="account">${head}
      <p class="mode-line"><span class="mode-dot"></span><b>Personal mode</b> · no account, everything stays on this device.</p>
      <p class="muted small">If you'd like your library on your phone and your computer together, you can sign in to sync it — and later share a book club with friends. Sharing is always your choice, item by item. You can return to personal mode at any time.</p>
      <button class="btn" data-action="cloud-open">Set up sync…</button>
    </section>`;
  }
  if (st.signedIn) {
    return `<section class="card section" id="account">${head}
      <p class="mode-line"><span class="mode-dot on"></span>Signed in as <b>${esc(st.email)}</b> · your library syncs across your devices.</p>
      <p class="muted small sync-line">${st.syncing ? 'Syncing…' : `Last synced ${ago(st.lastSync)}`}${st.error ? ` · <span class="sync-err">${esc(st.error)}</span>` : ''}</p>
      ${st.guard ? `<div class="sync-guard">
        <p><b>Sync paused to protect your library.</b> This device is missing ${st.guard.deletes} books and passages that your other devices still have. If this browser's storage was cleared, restore them. If you really deleted them, carry on.</p>
        <div class="row gap wrap"><button class="btn primary" data-action="cloud-restore">Restore from my other devices</button><button class="btn ghost danger" data-action="cloud-allow-deletes">Delete them everywhere</button></div>
      </div>` : ''}
      <div class="row gap wrap">
        <button class="btn" data-action="cloud-sync" ${st.syncing ? 'disabled' : ''}>Sync now</button>
        <button class="btn ghost" data-action="cloud-signout">Sign out (back to personal mode)</button>
      </div>
      <p class="muted small">Signing out keeps everything on this device. Your Gemini key never leaves this browser, and cover photos you uploaded yourself stay on the device you added them on (covers found online appear everywhere).</p>
      <details class="advanced"><summary>Delete my data</summary>
        <div class="row gap wrap">
          <button class="btn ghost danger sm" data-action="cloud-delete-copy">Delete my cloud copy and sign out</button>
          <button class="btn ghost danger sm" data-action="cloud-delete-account">Delete my account</button>
        </div>
        <p class="muted small">Both keep everything on this device. Deleting your account removes your sign-in and everything stored for it.</p>
      </details>
    </section>`;
  }
  // Not signed in: set up the project, then sign in.
  const setup = `<form class="form" data-form="cloud-config">
      <p class="muted small">Sync uses your own free <a href="https://supabase.com" target="_blank" rel="noopener">Supabase</a> project, so your data sits in a database only you control. Follow <a href="https://github.com/sushmit2701/bibliophile/blob/claude/personal-reading-app-8byml4/SYNC_SETUP.md" target="_blank" rel="noopener">the setup guide</a> (about 15 minutes, once), then paste your project's details here.</p>
      <label>Project URL <input name="url" autocomplete="off" spellcheck="false" placeholder="https://abcd1234.supabase.co" value="${esc(Cloud?.config()?.url || '')}"></label>
      <label>Anon public key <input name="anonKey" autocomplete="off" spellcheck="false" placeholder="eyJhbGciOi… or sb_publishable_…" value="${esc(Cloud?.config()?.anonKey || '')}"></label>
      <div class="row gap wrap"><button class="btn primary">Save</button>${st.configured ? '<button type="button" class="btn ghost" data-action="cloud-forget-config">Remove</button>' : ''}<button type="button" class="btn ghost" data-action="cloud-close">Stay in personal mode</button></div>
    </form>`;
  if (!st.configured) return `<section class="card section" id="account">${head}${setup}</section>`;
  const signin = st.pendingEmail
    ? `<form class="form" data-form="cloud-code">
        <p class="muted small">We've emailed a sign-in link to <b>${esc(st.pendingEmail)}</b>. Open the email on this device and tap <b>Sign in</b>. If the email also shows a code, you can type it here instead.</p>
        <label>Code <span class="muted small">if your email has one</span> <input name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="10" placeholder="123456" autofocus></label>
        <div class="row gap wrap"><button class="btn primary">Sign in</button><button type="button" class="btn ghost" data-action="cloud-email-cancel">Use a different email</button></div>
      </form>`
    : `${st.google ? '<button class="btn google-btn" data-action="cloud-google"><span class="g">G</span> Continue with Google</button><p class="or-line muted small">or</p>' : ''}
      <form class="form" data-form="cloud-email">
        <label>Email <input name="email" type="email" autocomplete="email" placeholder="you@example.com"></label>
        <div class="row gap wrap"><button class="btn primary">Email me a sign-in link</button></div>
      </form>`;
  return `<section class="card section" id="account">${head}
    <p class="mode-line"><span class="mode-dot"></span><b>Personal mode</b> · sign in to start syncing.</p>
    <p class="muted small">Your library on this device will be combined with anything already in your account; nothing is lost. If the same book was changed on two devices, the most recent change is kept.</p>
    ${signin}
    ${st.builtIn ? '' : `<details class="advanced"><summary>Sync server</summary>${setup}</details>`}
  </section>`;
}

// ============ BOOK CLUBS (needs sync) ============
let Clubs = null;
async function loadClubs() {
  await loadCloud();
  Clubs ||= await import('./clubs.js');
  return Clubs;
}
const signedInLocally = () => !!localStorage.getItem(CLOUD_SESSION);
// Fetch club data in the background at most every 20 s per page, then redraw if you're still there.
const clubFetch = {};
function freshen(key, fn) {
  const f = clubFetch[key] ||= { at: 0, busy: false, err: '' };
  if (f.busy || Date.now() - f.at < 20000) return f;
  f.busy = true;
  const here = location.hash;
  loadClubs().then(() => fn()).then(() => { f.err = ''; }).catch((e) => { f.err = e.message; })
    .finally(() => { f.busy = false; f.at = Date.now(); if (location.hash === here) render(); });
  return f;
}
const refetch = (key) => { if (clubFetch[key]) clubFetch[key].at = 0; };
const initials = (n) => esc(String(n || '?').trim().split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase());
const clubHead = (sub = '') => `<header class="page-head"><h1>Book club</h1><p class="lede muted">${sub || 'Read together with friends: one book, everyone\'s progress, the passages you choose to share, and a deadline to keep you going.'}</p></header>`;

function viewClubs() {
  if (!signedInLocally()) {
    return clubHead() + `<section class="card section club-intro">
      <h2>Read with friends</h2>
      <p>Start a book club with up to ${10} friends, or join one from an invite link.</p>
      <ul class="club-points">
        <li>See how far everyone has got in the book you're reading together.</li>
        <li>Share the passages you choose. Everything else stays private, as it is now.</li>
        <li>Agree goals and deadlines, with a nudge before they arrive.</li>
      </ul>
      <p class="muted small">Book clubs use sync, so you'll need to sign in first. Your own library stays private: nothing is shared unless you share it.</p>
      <a class="btn primary" href="#/settings" data-action="cloud-open-from-club">Sign in to start</a>
    </section>`;
  }
  const f = freshen('list', () => Clubs.refreshList());
  const list = Clubs?.cachedList();
  const myName = Clubs?.cachedName() || db.settings.name || '';
  const cards = list?.length ? `<div class="club-grid">${list.map((c) => `
      <a class="card club-card" href="#/club/${esc(c.id)}">
        <span class="club-mark">❧</span>
        <h3>${esc(c.name)}</h3>
        ${c.description ? `<p class="muted small">${esc(c.description)}</p>` : ''}
        <span class="club-meta">${plural(Number(c.members), 'member')}${c.role === 'owner' ? ' · you run it' : ''}</span>
      </a>`).join('')}</div>` : '';
  const status = !list && f.busy ? '<p class="muted">Loading your book clubs…</p>'
    : f.err ? `<p class="sync-err small">${esc(f.err)} <a href="#" data-action="clubs-retry">Try again</a></p>` : '';
  return clubHead() + status + cards + `
    <section class="card section">
      <details class="advanced club-new" ${list && !list.length ? 'open' : ''}><summary>Start a book club</summary>
        <form class="form" data-form="club-new">
          <label>Club name <input name="name" maxlength="60" required placeholder="e.g. Sunday Readers"></label>
          <label>What it's about<textarea name="description" maxlength="500" rows="2" placeholder="Slow classics, one a month"></textarea></label>
          <label>Your name in book clubs <input name="me" maxlength="40" required value="${esc(myName)}" placeholder="How friends will see you"></label>
          <button class="btn primary">Create club</button>
        </form>
      </details>
      <p class="muted small">Got an invite link? Just open it. Clubs hold up to ${10} people.</p>
    </section>`;
}

function viewClub(id) {
  if (!signedInLocally()) return viewClubs();
  const f = freshen('club:' + id, () => Clubs.refreshClub(id));
  const c = Clubs?.cachedClub(id);
  if (!c) {
    if (f.err) return clubHead(' ') + `<p class="empty">${esc(f.err)} <a href="#/clubs">Back to your book clubs</a></p>`;
    return clubHead(' ') + '<p class="muted">Loading…</p>';
  }
  const owner = c.role === 'owner';
  const members = c.members || [];
  const full = members.length >= 10;
  const link = Clubs.inviteLink(c.invite_code);
  return `
    <a href="#/clubs" class="back">← Book clubs</a>
    <header class="page-head club-head"><h1>${esc(c.name)}</h1>${c.description ? `<p class="lede muted">${esc(c.description)}</p>` : ''}</header>
    ${f.err ? `<p class="sync-err small">${esc(f.err)}</p>` : ''}
    ${readingTogether(c)}
    <section class="card section">
      <h2>Members <span class="muted small">${members.length} of 10</span></h2>
      <ul class="member-list">${members.map((m) => {
        const me = m.user_id === c.me;
        return `<li><span class="avatar">${initials(m.name)}</span>
          <span class="m-name">${esc(m.name)}${me ? ' <span class="muted small">(you)</span>' : ''}</span>
          ${m.role === 'owner' ? '<span class="tag-pill">runs the club</span>' : ''}
          ${me ? '<button class="link-btn small" data-action="club-myname">Change my name</button>' : ''}
          ${owner && !me ? `<button class="link-btn small danger" data-action="club-remove" data-id="${esc(c.id)}" data-user="${esc(m.user_id)}" data-name="${esc(m.name)}">Remove</button>` : ''}
        </li>`;
      }).join('')}</ul>
    </section>
    <section class="card section">
      <h2>Invite friends</h2>
      ${full ? '<p class="muted">The club is full (10 people).</p>' : `
        <p class="muted small">Anyone with this link can join until the club has 10 people. Send it only to people you want in the club.</p>
        <div class="copy-row"><code class="invite-link">${esc(link)}</code></div>
        <div class="row gap wrap">
          <button class="btn primary" data-action="club-copy" data-link="${esc(link)}">Copy link</button>
          ${navigator.share ? `<button class="btn" data-action="club-share" data-link="${esc(link)}" data-name="${esc(c.name)}">Share…</button>` : ''}
          ${owner ? `<button class="btn ghost" data-action="club-reset" data-id="${esc(c.id)}">Make a new link</button>` : ''}
        </div>
        ${owner ? '<p class="muted small">Making a new link stops the old one from working. People already in the club stay.</p>' : ''}`}
    </section>
    <section class="card section">
      ${owner ? `<details class="advanced"><summary>Edit club</summary>
        <form class="form" data-form="club-edit">
          <input type="hidden" name="id" value="${esc(c.id)}">
          <label>Club name <input name="name" maxlength="60" required value="${esc(c.name)}"></label>
          <label>What it's about <textarea name="description" maxlength="500" rows="2">${esc(c.description)}</textarea></label>
          <button class="btn primary">Save</button>
        </form>
      </details>` : ''}
      <p class="club-leave"><button class="btn ghost danger sm" data-action="club-leave" data-id="${esc(c.id)}" data-owner="${owner ? 1 : ''}" data-n="${members.length}">Leave this club</button></p>
    </section>`;
}

function viewJoin(code) {
  const st = Cloud?.getStatus();
  if (!Cloud) { loadCloud().then(render); return clubHead(' ') + '<p class="muted">Opening your invite…</p>'; }
  if (!st.configured) {
    return clubHead('You\'ve been invited to a book club.') + `<section class="card section">
      <p>This copy of Bibliophile isn't connected to a book club server yet, so it can't open the invite.</p>
      <p class="muted small">Ask the person who invited you to send the link from their copy of the app, or set up sync yourself in Settings.</p>
      <a class="btn" href="#/settings">Settings</a></section>`;
  }
  const key = 'join:' + code;
  const f = clubFetch[key] ||= { at: 0, busy: false, err: '', data: undefined };
  if (!f.busy && f.data === undefined && !f.err) {
    f.busy = true;
    loadClubs().then(() => Clubs.preview(code, st.signedIn)).then((d) => { f.data = d; }).catch((e) => { f.err = e.message; })
      .finally(() => { f.busy = false; if (location.hash === '#/join/' + code) render(); });
  }
  if (f.busy || f.data === undefined && !f.err) return clubHead(' ') + '<p class="muted">Opening your invite…</p>';
  if (f.err || !f.data) return clubHead(' ') + `<section class="card section"><p>${f.err ? esc(f.err) : 'This invite link doesn\'t work any more. Ask for a new one.'}</p><a class="btn" href="#/clubs">Book clubs</a></section>`;
  const c = f.data;
  const intro = `<section class="card section join-card">
      <span class="club-mark">❧</span>
      <p class="muted small">You've been invited to join</p>
      <h2>${esc(c.name)}</h2>
      ${c.description ? `<p class="muted">${esc(c.description)}</p>` : ''}
      <p class="club-meta">${plural(Number(c.members), 'member')} so far · up to 10</p>`;
  if (c.member) return clubHead(' ') + intro + `<a class="btn primary" href="#/club/${esc(c.id)}">You're in — open the club</a></section>`;
  if (Number(c.members) >= 10) return clubHead(' ') + intro + '<p>Sorry, this club is full.</p></section>';
  if (!st.signedIn) {
    return clubHead(' ') + intro + `
      <p class="muted small">To join, sign in first. Your own library stays private; only what you choose to share is shared with the club.</p>
      <button class="btn primary" data-action="club-signin-to-join" data-code="${esc(code)}">Sign in to join</button></section>`;
  }
  return clubHead(' ') + intro + `
    <form class="form" data-form="club-join">
      <input type="hidden" name="code" value="${esc(code)}">
      <label>Your name in book clubs <input name="me" maxlength="40" required value="${esc(Clubs?.cachedName() || db.settings.name || '')}" placeholder="How friends will see you"></label>
      <button class="btn primary">Join the club</button>
    </form>
    <p class="muted small">Members see your name, your progress in the club's book, and the passages you share. Nothing else from your library.</p>
  </section>`;
}

// ---------- reading together ----------
const normTitle = (s) => String(s || '').toLowerCase().replace(/^(the|a|an)\s+/, '').replace(/[^a-z0-9]/g, '');
const linkedBook = (cb) => db.books.find((b) => b.clubLinks?.some((l) => l.cb === cb));
const matchBook = (cur) => db.books.find((b) => (cur.isbn && b.isbn && b.isbn.replace(/\D/g, '') === cur.isbn.replace(/\D/g, ''))
  || (normTitle(b.title) === normTitle(cur.title) && (!cur.author || !b.author || normTitle(b.author).includes(normTitle(cur.author).slice(0, 6)) || normTitle(cur.author).includes(normTitle(b.author).slice(0, 6)))));
function daysUntil(d) { return Math.round((new Date(d + 'T12:00:00') - new Date(today() + 'T12:00:00')) / 864e5); }
function dueText(d) {
  const n = daysUntil(d);
  return n === 0 ? 'due today' : n === 1 ? 'due tomorrow' : n > 1 ? `in ${n} days` : n === -1 ? '1 day late' : `${-n} days late`;
}
const reached = (p, g, pages) => p.status === 'finished' || (g.target_page ? p.page >= g.target_page : false);

function chooseBookForm(c, cur) {
  const options = db.books.filter((b) => b.status !== 'abandoned').sort((a, b) => (a.status === 'want' ? 0 : 1) - (b.status === 'want' ? 0 : 1) || a.title.localeCompare(b.title));
  return `<form class="form" data-form="club-book">
      <input type="hidden" name="club" value="${esc(c.id)}">
      ${options.length ? `<label>From your library
        <select name="local"><option value="">— choose a book —</option>${options.map((b) => `<option value="${b.id}">${esc(b.title)}${b.author ? ' — ' + esc(b.author) : ''}${b.status === 'want' ? ' (want to read)' : ''}</option>`).join('')}</select>
      </label><p class="muted small or-line">or type it in</p>` : ''}
      <div class="row gap wrap">
        <label class="grow">Title <input name="title" maxlength="300"></label>
        <label class="grow">Author <input name="author" maxlength="300"></label>
        <label>Pages <input name="pages" type="number" min="0" max="100000" style="max-width:7rem"></label>
      </div>
      <button class="btn primary">${cur ? 'Start this book instead' : 'Start reading together'}</button>
      ${cur ? `<p class="muted small">“${esc(cur.title)}” moves to the books you've read together.</p>` : ''}
    </form>`;
}

function readingTogether(c) {
  const f = freshen('reading:' + c.id, () => Clubs.refreshReading(c.id));
  const R = Clubs.cachedReading(c.id);
  if (!R) return `<section class="card section"><h2>Reading together</h2><p class="muted">${f.err ? esc(f.err) : 'Loading…'}</p></section>`;
  const owner = c.role === 'owner';
  const cur = R.current;
  const ownerName = (c.members || []).find((m) => m.role === 'owner')?.name || 'the person who runs the club';
  const past = R.past?.length ? `<section class="card section"><h2>Read together</h2><ul class="past-books">${R.past.map((b) => `<li><b>${esc(b.title)}</b>${b.author ? ` <span class="muted">· ${esc(b.author)}</span>` : ''} <span class="muted small">${fmtDate(b.started_at)} – ${fmtDate(b.finished_at)}</span></li>`).join('')}</ul></section>` : '';
  if (!cur) {
    return `<section class="card section"><h2>Reading together</h2>
      ${owner ? `<p class="muted">Choose a book for the club to read. Everyone can then follow each other's progress, share passages and set deadlines.</p>${chooseBookForm(c, null)}`
        : `<p class="muted">Waiting for ${esc(ownerName)} to choose ${R.past?.length ? 'the next' : 'the first'} book.</p>`}
    </section>` + past;
  }
  const pages = cur.pages || 0;
  const mine = linkedBook(cur.id);
  const match = !mine && matchBook(cur);
  const meIn = (R.progress || []).find((p) => p.user_id === c.me);
  const yourBook = mine
    ? `<p class="club-you">In your library${mine.pages ? ` · p. ${mine.currentPage || 0} of ${mine.pages}` : ''} · <a href="#/book/${mine.id}">Open</a></p>
       <p class="muted small">Your progress is shared with the club automatically as you log pages or use the timer. Passages stay private unless you share them.</p>`
    : match
      ? `<p class="club-you">“${esc(match.title)}” is already in your library.</p><button class="btn primary" data-action="club-link" data-id="${esc(c.id)}" data-local="${match.id}">Use it for the club</button>
         <p class="muted small">Your progress in it will be shared with the club. Passages stay private unless you share them.</p>`
      : `<button class="btn primary" data-action="club-add-book" data-id="${esc(c.id)}">Add to my library</button>
         <p class="muted small">Adds it as “Reading”. Your progress will be shared with the club; passages stay private unless you share them.</p>`;
  const goals = R.goals || [];
  const progress = (R.progress || []).map((p) => {
    const pct = pages ? Math.min(100, Math.round(((p.status === 'finished' ? pages : p.page) / pages) * 100)) : 0;
    const label = p.status === 'finished' ? 'Finished' : !p.status ? 'Not started yet' : p.status === 'abandoned' ? 'Stopped' : p.status === 'paused' ? `Paused · p. ${p.page}` : `p. ${p.page}${pages ? ` · ${pct}%` : ''}`;
    return `<li class="${p.user_id === c.me ? 'me' : ''}">
      <span class="avatar">${initials(p.name)}</span>
      <div class="grow">
        <div class="row between"><span class="m-name">${esc(p.name)}${p.user_id === c.me ? ' <span class="muted small">(you)</span>' : ''}</span><span class="muted small">${label}${p.updated_at ? ` · ${ago(p.updated_at)}` : ''}</span></div>
        ${pages ? `<div class="progress club-bar"><span style="width:${pct}%"></span>${goals.filter((g) => g.target_page && g.target_page < pages).map((g) => `<i class="goal-tick" style="left:${(g.target_page / pages) * 100}%" title="${esc(g.title)}"></i>`).join('')}</div>` : ''}
      </div></li>`;
  }).join('');
  const goalRows = goals.map((g) => {
    const late = daysUntil(g.due) < 0;
    const done = (R.progress || []).filter((p) => reached(p, g, pages));
    const canRemove = owner || g.created_by === c.me;
    return `<li class="goal ${late ? 'late' : ''}">
      <div class="grow">
        <b>${esc(g.title)}</b>${g.target_page ? ` <span class="muted">· to p. ${g.target_page}</span>` : ''}
        <div class="muted small">${fmtDate(g.due)} · <span class="${late ? 'sync-err' : ''}">${dueText(g.due)}</span>${g.target_page ? ` · ${done.length} of ${(R.progress || []).length} there${done.length ? ': ' + done.map((p) => esc(p.name)).join(', ') : ''}` : ''}</div>
      </div>
      ${canRemove ? `<button class="link-btn small danger" data-action="club-goal-remove" data-id="${esc(c.id)}" data-goal="${esc(g.id)}">Remove</button>` : ''}
    </li>`;
  }).join('');
  const passages = (R.passages || []).map((x) => {
    const own = x.user_id === c.me;
    return `<article class="item club-passage kind-${esc(x.kind)}">
      <div class="item-top"><span class="kind-badge">${esc(KINDS[x.kind]?.label || 'Highlight')}</span>${x.page ? `<span class="muted small">${/^\d/.test(x.page) ? 'p. ' : ''}${esc(x.page)}</span>` : ''}</div>
      <blockquote>${nl2br(x.text)}</blockquote>
      ${x.note ? `<div class="note"><span class="note-label">${own ? 'My note' : esc(x.name) + '’s note'}</span>${nl2br(x.note)}</div>` : ''}
      <div class="attribution">— shared by ${own ? 'you' : esc(x.name)} · ${ago(x.shared_at)}</div>
      <div class="item-actions">${own
        ? `<button class="link-btn small" data-action="club-unshare" data-cb="${esc(cur.id)}" data-item="${esc(x.item_id)}">Stop sharing</button>`
        : `<button class="link-btn small" data-action="club-save-passage" data-id="${esc(c.id)}" data-passage="${esc(x.id)}">Save to my notebook</button>`}</div>
    </article>`;
  }).join('');
  return `
    <section class="card section club-book">
      <h2>Reading together</h2>
      <div class="club-book-row">
        ${cur.cover ? `<img class="club-cover" src="${esc(cur.cover)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : `<div class="club-cover blank">${esc(cur.title.slice(0, 1))}</div>`}
        <div class="grow">
          <h3>${esc(cur.title)}</h3>
          <p class="muted">${esc(cur.author)}${pages ? ` · ${pages} pages` : ''}</p>
          <p class="muted small">Started ${fmtDate(cur.started_at)}</p>
          ${yourBook}
        </div>
      </div>
      ${owner ? `<details class="advanced"><summary>Change or finish the book</summary>
        <button class="btn" data-action="club-finish" data-id="${esc(c.id)}">We've finished “${esc(cur.title)}”</button>
        ${chooseBookForm(c, cur)}
      </details>` : ''}
    </section>
    <section class="card section">
      <h2>Progress</h2>
      <ul class="club-progress">${progress}</ul>
      ${!meIn?.status && !mine ? '<p class="muted small">Add the book to your library above to show your progress.</p>' : ''}
    </section>
    <section class="card section">
      <h2>Goals & deadlines</h2>
      ${goals.length ? `<ul class="goal-list">${goalRows}</ul>` : '<p class="muted">No deadlines yet. Agree one together, like “Part one by Sunday”.</p>'}
      <details class="advanced"><summary>Add a goal</summary>
        <form class="form" data-form="club-goal">
          <input type="hidden" name="club" value="${esc(c.id)}">
          <label>Goal <input name="title" maxlength="120" required placeholder="e.g. Finish part one"></label>
          <div class="row gap wrap">
            <label class="grow">Up to page <span class="muted small">optional</span><input name="page" type="number" min="1" max="${pages || 100000}" placeholder="${pages ? `1–${pages}` : ''}"></label>
            <label class="grow">By <input name="due" type="date" required min="${today()}"></label>
          </div>
          <button class="btn primary">Add goal</button>
        </form>
      </details>
    </section>
    <section class="card section">
      <div class="section-head"><h2>Shared passages <span class="muted small">${(R.passages || []).length}</span></h2>
        ${mine ? `<button class="btn sm" data-action="club-new-passage" data-book="${mine.id}">+ Share a passage</button>` : ''}</div>
      <p class="muted small">Everything in your notebook is private. To share a passage from this book, tap <b>❧ Share</b> on it, or tick “Share with the club” when you save it.</p>
      ${passages ? `<div class="items club-passages">${passages}</div>` : '<p class="empty">Nothing shared yet.</p>'}
    </section>
    ${past}`;
}

// Club links for a library book, and whether you're signed in to use them.
const clubLinksOf = (b) => (b && signedInLocally() ? b.clubLinks || [] : []);

// Send your progress and shared passages to your clubs a moment after things change.
let clubPushTimer = null;
function scheduleClubPush(delay = 2000) {
  if (!signedInLocally() || !db.books.some((b) => b.clubLinks?.length)) return;
  clearTimeout(clubPushTimer);
  clubPushTimer = setTimeout(async () => {
    try {
      const C = await loadClubs();
      if (await C.reconcile(db)) {
        const id = location.hash.match(/^#\/club\/([^/]+)/)?.[1];
        if (id) { refetch('reading:' + id); render(); }
      }
    } catch { /* offline: try again on the next change or when the app opens */ }
  }, delay);
}
onSave(() => scheduleClubPush());

// After signing in from an invite, go back to it.
function afterSignIn() {
  const code = localStorage.getItem('bibliophile:pending-join');
  if (!code) return;
  localStorage.removeItem('bibliophile:pending-join');
  delete clubFetch['join:' + code];
  location.hash = '#/join/' + code;
}
function clearClubData() {
  localStorage.removeItem('bibliophile:clubs-cache');
  localStorage.removeItem('bibliophile:club-pushed');
  Clubs?.clearCache();
  for (const k of Object.keys(clubFetch)) delete clubFetch[k];
}

// ============ BRIEFS ============
// Upload a non-fiction book (PDF or EPUB): it's read on this device, then Gemini writes a 15-minute
// summary, chapter cards, key ideas and quotes (every quote checked against the book's own text).
let Briefs = null;
const briefJob = { stage: '', book: null, err: '', wait: 0, bookId: '', title: '', author: '' };
const BRIEF_STEPS = [['read', 'Reading the file on this device'], ['chapters', 'Writing the chapters in depth'], ['summary', 'Writing the 15-minute summary'], ['plan', 'Building your action plan'], ['quotes', 'Checking quotes against the book']];
const briefMinutes = (br) => Math.max(5, Math.round(br.summary.reduce((n, s) => n + s.ps.join(' ').split(/\s+/).length, 0) / 200));
const listenMinutes = (br) => Math.round(briefMinutes(br) * 200 / 160);

async function startBriefFile(file) {
  Object.assign(briefJob, { stage: 'read', book: null, err: '', wait: 0 });
  if (location.hash !== '#/briefs') location.hash = '#/briefs'; else render();
  try {
    Briefs ||= await import('./briefs.js');
    const book = await Briefs.readBook(file, () => {});
    const norm = (x) => String(x || '').toLowerCase().replace(/^(the|a|an)\s+/, '').replace(/[^a-z0-9]/g, '');
    const fromName = file.name.replace(/\.(pdf|epub)$/i, '').replace(/[_]+/g, ' ').trim();
    const title = book.title || fromName;
    const match = db.books.find((b) => norm(b.title) && (norm(b.title) === norm(title) || norm(fromName).includes(norm(b.title))));
    Object.assign(briefJob, { stage: 'confirm', book, title: match?.title || title, author: match?.author || book.author || '', bookId: match?.id || '' });
  } catch (e) {
    Object.assign(briefJob, { stage: 'error', err: e.message || 'That file couldn’t be read.' });
  }
  render();
}

async function runBrief(fd) {
  const title = (fd.title || '').trim(), author = (fd.author || '').trim();
  Object.assign(briefJob, { stage: 'chapters', title, author, err: '', wait: 0 });
  render();
  try {
    const brief = await Briefs.makeBrief(briefJob.book, { title, author }, ({ stage, seconds, done, total }) => {
      if (stage === 'chapters' && total) briefJob.chProgress = `${done} of ${total}`;
      if (stage === 'wait') { briefJob.wait = seconds; const t0 = Date.now(); const iv = setInterval(() => { briefJob.wait = Math.max(0, seconds - Math.round((Date.now() - t0) / 1000)); if (!briefJob.wait) clearInterval(iv); if (location.hash === '#/briefs') render(); }, 1000); }
      else { briefJob.stage = stage; briefJob.wait = 0; }
      if (location.hash === '#/briefs') render();
    });
    if (!brief.summary.length || !brief.chapters.length) throw new Error('The AI didn’t return a complete brief. Try again.');
    let b = fd.bookId ? getBook(fd.bookId) : null;
    if (!b) b = upsertBook({ title: title || brief.detected.title || 'Untitled', author: author || brief.detected.author || '', status: 'want', pages: briefJob.book.pageCount || 0, isbn: briefJob.book.isbn || '', tags: [] });
    else if (!b.isbn && briefJob.book.isbn) b.isbn = briefJob.book.isbn;
    coverForBrief(b, briefJob.book.coverBlob);
    b.brief = brief;
    Briefs.saveBookText(b.id, briefJob.book);
    b.updatedAt = new Date().toISOString();
    save();
    Object.assign(briefJob, { stage: '', book: null });
    toast(`Your brief of “${b.title}” is ready`);
    if (location.hash === '#/briefs') location.hash = '#/brief/' + b.id; else render();
  } catch (e) {
    const raw = e.message || '';
    Object.assign(briefJob, { stage: 'error', err: /JSON|token|Unexpected/i.test(raw) ? 'The AI’s answer came back garbled. This happens now and then; please try again in a minute.' : raw || 'Something went wrong. Try again.' });
    render();
  }
}

// Covers for briefs: online first (by ISBN, then title), which also syncs to your other devices;
// if nothing is found, the cover inside the file (EPUB) or its first page (PDF).
async function coverForBrief(b, fileCover) {
  if (hasSavedCover(b.id)) return;
  try {
    const r = await ensureCover(b, { force: true });
    if (r === 'none' && fileCover) { await useUploadedCover(b, fileCover); delete b.coverMissingAt; save({ quiet: true }); }
  } catch { /* the cloth cover stays; "Choose a cover" is always there */ }
}
let briefCoversChecked = false;
function briefCoverSweep() {
  if (briefCoversChecked) return;
  briefCoversChecked = true;
  const todo = db.books.filter((b) => b.brief && !hasSavedCover(b.id));
  (async () => { for (const b of todo) { await coverForBrief(b); await new Promise((r) => setTimeout(r, 200)); } })();
}

function briefJobCard() {
  const j = briefJob;
  if (!j.stage) return '';
  if (j.stage === 'error') return `<section class="card section brief-job"><p class="sync-err">${esc(j.err)}</p><button class="btn" data-action="brief-reset">OK</button>${j.book ? ' <button class="btn primary" data-action="brief-retry">Try again</button>' : ''}</section>`;
  if (j.stage === 'confirm') {
    const b = j.book;
    const opts = db.books.slice().sort((x, y) => x.title.localeCompare(y.title));
    return `<section class="card section brief-job">
      <h2>Ready to make the brief</h2>
      <p class="muted small">Read ${b.words.toLocaleString()} words${b.pageCount ? ` from ${b.pageCount} pages` : ''}${b.structured ? ` in ${b.chapters.filter((c) => !c.front).length} chapters` : '; the chapters will be found by the AI'}.</p>
      <form class="form" data-form="brief-start">
        <div class="row gap wrap"><label class="grow">Title <input name="title" value="${esc(j.title)}" required></label><label class="grow">Author <input name="author" value="${esc(j.author)}"></label></div>
        <label>Keep it with <select name="bookId"><option value="">A new book in my library (Want to read)</option>${opts.map((x) => `<option value="${x.id}" ${x.id === j.bookId ? 'selected' : ''}>${esc(x.title)}${x.author ? ' — ' + esc(x.author) : ''}${x.brief ? ' (replace its brief)' : ''}</option>`).join('')}</select></label>
        <p class="muted small">The book's text will be sent to Google's Gemini with your key to write the brief. On the free plan, Google may use it to improve its products. The file itself isn't uploaded or kept.</p>
        <div class="row gap wrap"><button class="btn primary">Make the brief</button><button type="button" class="btn ghost" data-action="brief-reset">Cancel</button></div>
      </form>
    </section>`;
  }
  const at = BRIEF_STEPS.findIndex(([k]) => k === j.stage);
  return `<section class="card section brief-job" aria-live="polite">
    <h2>${esc(j.title || 'Your book')}</h2>
    <p class="muted small">${j.wait ? `Waiting ${j.wait}s for Google's free per-minute limit, then carrying on…` : 'Making your brief. A whole book takes a minute or two; keep the app open.'}</p>
    <div class="progress brief-bar"><span style="width:${Math.round(((at + 0.5) / BRIEF_STEPS.length) * 100)}%"></span></div>
    <ol class="brief-steps">${BRIEF_STEPS.map(([k, label], i) => `<li class="${i < at ? 'done' : i === at ? 'now' : ''}">${label}${k === 'chapters' && i === at && j.chProgress ? ` · ${j.chProgress} done` : ''}</li>`).join('')}</ol>
  </section>`;
}

function viewBriefs() {
  briefCoverSweep();
  const withBriefs = db.books.filter((b) => b.brief).sort((a, b) => (b.brief.createdAt || '').localeCompare(a.brief.createdAt || ''));
  const busy = briefJob.stage && briefJob.stage !== 'error' && briefJob.stage !== 'confirm';
  return `
    <header class="page-head"><h1>Briefs</h1></header>
    <p class="lede muted briefs-lede">Upload a non-fiction book and get a 15-minute summary, chapter-by-chapter cards, the key ideas and its best quotes. Read it, or listen.</p>
    ${briefJobCard()}
    ${busy || briefJob.stage === 'confirm' ? '' : withBriefs.length ? `
    <div class="brief-upload-bar">${hasAI()
      ? '<label class="btn primary">⇪ Upload a book<input type="file" accept=".pdf,.epub,application/pdf,application/epub+zip" data-brief-file hidden></label><span class="muted small">PDF or EPUB without copy protection, read on this device.</span>'
      : '<a class="btn primary" href="#/settings">Add your Gemini key to make more</a>'}</div>` : `
    <section class="brief-upload">
      <div class="bu-icon" aria-hidden="true">⇪</div>
      <div><h2>Upload a book</h2><p class="muted small">A PDF or EPUB without copy protection (Kindle and Apple Books purchases are protected). It's read on this device.</p></div>
      <div class="bu-actions">${hasAI()
        ? '<label class="btn primary">Choose a file<input type="file" accept=".pdf,.epub,application/pdf,application/epub+zip" data-brief-file hidden></label>'
        : '<a class="btn primary" href="#/settings">Add your free Gemini key first</a><span class="muted small">Briefs are written by Gemini, using your own key (Settings → AI assistant).</span>'}</div>
    </section>`}
    ${withBriefs.length ? briefLibrary(withBriefs) : briefJob.stage ? '' : '<p class="empty">Your briefs will appear here.</p>'}`;
}

// Where you've got to in a brief: chapters read, as a fraction.
const briefProgress = (br) => (br.chapters.length ? (br.read || []).length / br.chapters.length : 0);
// Everything searchable in a brief, as one list of [where, text].
function briefTexts(b) {
  const br = b.brief;
  return [['title', `${b.title} ${b.author}`],
    ...br.summary.flatMap((x) => [['summary', x.h], ...x.ps.map((t) => ['summary', t])]),
    ...br.chapters.map((c, i) => [`chapter ${i + 1}`, [c.title, c.summary, ...(c.points || []).map((x) => `${x.title}. ${x.text}`), ...(c.stories || []).map((x) => `${x.title}. ${x.text} ${x.shows}`), c.outcome, ...(c.actions || []), c.keep].filter(Boolean).join(' ')]),
    ...(br.plan || []).map((x) => ['action plan', `${x.text} ${x.why}`]),
    ...br.ideas.map((x) => ['key idea', `${x.title}. ${x.text} ${x.try}`]),
    ...br.quotes.map((q) => ['quote', q.text])];
}
function briefSnippet(text, q) {
  const i = text.toLowerCase().indexOf(q);
  if (i < 0) return '';
  const a = Math.max(0, text.lastIndexOf(' ', Math.max(0, i - 50))), z = Math.min(text.length, i + q.length + 70);
  return (a > 0 ? '…' : '') + esc(text.slice(a, i)) + '<mark>' + esc(text.slice(i, i + q.length)) + '</mark>' + esc(text.slice(i + q.length, z)) + (z < text.length ? '…' : '');
}

function briefLibrary(all) {
  const view = ui.briefsView || 'briefs';
  const q = (ui.briefQ || '').trim().toLowerCase();
  const counts = { all: all.length, fav: all.filter((b) => b.brief.fav).length, unfinished: all.filter((b) => briefProgress(b.brief) < 1).length, finished: all.filter((b) => briefProgress(b.brief) >= 1).length };
  const quoteCount = all.reduce((n, b) => n + b.brief.quotes.length, 0);
  const tabs = `<div class="seg-tabs" role="tablist"><button role="tab" aria-selected="${view === 'briefs'}" data-action="briefs-view" data-value="briefs">Briefs <span class="count">${all.length}</span></button><button role="tab" aria-selected="${view === 'quotes'}" data-action="briefs-view" data-value="quotes">Quotes <span class="count">${quoteCount}</span></button></div>`;
  const search = `<input type="search" class="grow" id="brief-q" placeholder="${view === 'quotes' ? 'Search quotes…' : 'Search every summary, chapter, idea and quote…'}" value="${esc(ui.briefQ || '')}" data-input="briefQ">`;

  if (view === 'quotes') {
    const rows = all.flatMap((b) => b.brief.quotes.map((x, i) => ({ b, x, i }))).filter(({ b, x }) => !q || `${x.text} ${b.title} ${b.author}`.toLowerCase().includes(q));
    const unsaved = rows.filter(({ b, x }) => !db.items.some((it) => it.bookId === b.id && it.text === x.text));
    return `<section class="brief-lib">
      ${tabs}
      <div class="toolbar brief-tools">${search}${unsaved.length ? `<button class="btn" data-action="brief-save-all" data-scope="all">Save all ${unsaved.length} to notebook</button>` : ''}</div>
      <p class="muted small">Quotes the AI picked from your briefs, each checked word for word against the book. Saved quotes come back in your daily review.</p>
      ${rows.length ? `<div class="brief-quotes all-quotes">${rows.map(({ b, x, i }) => {
        const saved = db.items.some((it) => it.bookId === b.id && it.text === x.text);
        return `<div class="brief-quote"><blockquote>“${q ? briefSnippet(x.text, q).replace(/^…|…$/g, '') || esc(x.text) : esc(x.text)}”</blockquote>
          <div class="bq-foot"><a class="bq-book" href="#/brief/${b.id}">${cover(b, 'sm')}<span><b>${esc(b.title)}</b><span class="muted small">${x.page ? 'p. ' + x.page : esc(x.chapter || '')}</span></span></a>
          <span>${saved ? '<span class="muted small">Saved ✓</span>' : `<button class="link-btn small" data-action="brief-save-quote" data-id="${b.id}" data-q="${i}">Save to notebook</button>`}</span></div></div>`;
      }).join('')}</div>` : '<p class="empty">No quotes match that.</p>'}
    </section>`;
  }

  let list = all.filter((b) => {
    const p = briefProgress(b.brief), f = ui.briefFilter || 'all';
    return f === 'all' || (f === 'fav' && b.brief.fav) || (f === 'unfinished' && p < 1) || (f === 'finished' && p >= 1);
  });
  const hits = {};
  if (q) list = list.filter((b) => { const hit = briefTexts(b).find(([, t]) => (t || '').toLowerCase().includes(q)); if (hit) hits[b.id] = hit; return !!hit; });
  const sort = ui.briefSort || 'new';
  list.sort(sort === 'title' ? (a, b) => a.title.localeCompare(b.title)
    : sort === 'progress' ? (a, b) => briefProgress(b.brief) - briefProgress(a.brief)
    : (a, b) => (b.brief.createdAt || '').localeCompare(a.brief.createdAt || ''));
  const sel = ui.briefSelect;
  const chip = (k, label) => `<button class="chip ${(ui.briefFilter || 'all') === k ? 'on' : ''}" data-action="briefs-filter" data-value="${k}">${label} <span class="count">${counts[k]}</span></button>`;
  return `<section class="brief-lib">
    ${tabs}
    <div class="toolbar brief-tools">${search}
      <select data-change="briefSort" aria-label="Sort briefs">${[['new', 'Newest'], ['title', 'Title'], ['progress', 'Most read']].map(([k, v]) => `<option value="${k}" ${sort === k ? 'selected' : ''}>${v}</option>`).join('')}</select>
      <button class="btn ${sel ? 'primary' : ''}" data-action="briefs-select">${sel ? 'Done' : 'Select'}</button>
    </div>
    <div class="chips">${chip('all', 'All')}${chip('fav', '♥ Favourites')}${chip('unfinished', 'Not finished')}${chip('finished', 'Finished')}</div>
    ${sel ? `<div class="select-bar"><span>${sel.size ? plural(sel.size, 'brief') + ' selected' : 'Tap briefs to select them'}</span>
      <button class="link-btn small" data-action="briefs-select-all">Select all ${list.length}</button>
      <button class="btn ghost danger sm" data-action="briefs-delete-selected" ${sel.size ? '' : 'disabled'}>Delete ${sel.size || ''}</button></div>` : ''}
    ${list.length ? `<div class="brief-shelf">${list.map((b) => {
      const br = b.brief, read = (br.read || []).length, pct = Math.round(briefProgress(br) * 100);
      const picked = sel?.has(b.id);
      const hit = hits[b.id];
      return `<div class="brief-tile ${picked ? 'picked' : ''} ${sel ? 'selecting' : ''}">
        <a class="bt-link" href="#/brief/${b.id}" ${sel ? `data-action="briefs-pick" data-id="${b.id}"` : ''}>
          <div class="bt-cover">${cover(b)}</div>
          <div class="bt-text">
            <h3>${esc(b.title)}</h3><div class="muted small">${esc(b.author)}</div>
            ${hit ? `<p class="bt-hit"><span class="muted">${esc(hit[0])}:</span> ${briefSnippet(hit[1], q)}</p>` : `<div class="brief-meta"><span>${briefMinutes(br)} min</span><span>${plural(br.chapters.length, 'chapter')}</span><span>🎧 ${listenMinutes(br)} min</span></div>`}
            <div class="progress brief-bar"><span style="width:${pct}%"></span></div>
            <div class="muted small">${read === br.chapters.length ? 'Finished ✓' : read ? `${read} of ${br.chapters.length} chapters read` : 'Not started'}${getListen(b.id) ? ' · 🎧 paused part-way' : ''}</div>
            ${!sel && !hasSavedCover(b.id) ? `<button class="link-btn small bt-cover-link" data-action="change-cover" data-id="${b.id}">Choose a cover</button>` : ''}
          </div>
        </a>
        ${sel ? `<span class="bt-check" aria-hidden="true">${picked ? '✓' : ''}</span>` : `<button class="bt-fav ${br.fav ? 'on' : ''}" data-action="brief-fav" data-id="${b.id}" aria-pressed="${!!br.fav}" title="${br.fav ? 'Remove from favourites' : 'Add to favourites'}">${br.fav ? '♥' : '♡'}</button>`}
      </div>`;
    }).join('')}</div>` : `<p class="empty">${q ? 'Nothing in your briefs matches that.' : 'No briefs here yet.'}</p>`}
  </section>`;
}

// Marks you made in a brief: highlights or underlines. They live with the brief (so they sync); a mark goes
// to your notebook only if you choose "Save to notebook".
function briefMarks(b) {
  const br = b.brief;
  if (br.highlights?.length) { // highlights made before marks existed: they were saved to the notebook
    br.marks = [...(br.marks || []), ...br.highlights.filter((h) => getItem(h.item)).map((h) => ({ text: h.text, style: 'hl', item: h.item, where: getItem(h.item)?.chapter || '', page: getItem(h.item)?.page || '' }))];
    delete br.highlights;
  }
  return br.marks || [];
}
function briefHL(b, text) {
  const marks = briefMarks(b);
  if (!marks.length) return esc(text);
  const parts = new Map();
  marks.forEach((m, k) => m.text.split(/\n+/).map((t) => t.trim()).filter((t) => t.length > 2).forEach((t) => parts.set(t.toLowerCase(), k)));
  return clozeParts(text, [...parts.keys()]).map((x) => {
    if (!x.hit) return esc(x.t);
    const k = parts.get(x.t.toLowerCase()), m = marks[k];
    const saved = m?.item && getItem(m.item);
    return `<mark class="${m?.style === 'ul' ? 'brief-ul' : 'brief-hl'}${m?.color && m.color !== 'yellow' ? ' c-' + m.color : ''}${saved ? ' saved' : ''}" data-action="brief-mark" data-id="${b.id}" data-k="${k}" title="${saved ? 'In your notebook' : 'Tap for options'}">${esc(x.t)}</mark>`;
  }).join('');
}

function viewBrief(id) {
  const b = getBook(id), br = b?.brief;
  if (!br) return `<a href="#/briefs" class="back">← Briefs</a><p class="empty">No brief here. <a href="#/briefs">Make one</a></p>`;
  const tab = ui.briefTab || 'summary';
  const read = new Set(br.read || []);
  const firstUnread = br.chapters.findIndex((_, i) => !read.has(i));
  const done = br.done || {};
  const planDone = (br.plan || []).filter((_, k) => done['p' + k]).length;
  const tabs = [['summary', 'Summary'], ['chapters', `Chapters ${read.size}/${br.chapters.length}`], ['plan', br.plan?.length ? `Action plan ${planDone}/${br.plan.length}` : 'Action plan'], ['ideas', 'Key ideas'], ['quotes', `Quotes ${br.quotes.length}`], ['ask', 'Ask']];
  const shallow = !br.chapters.some((c) => c.deep);
  const older = !shallow && !br.chapters.some((c) => c.v >= 3);
  let body = '';
  if (tab === 'summary') body = `<article class="brief-prose" id="readable">${br.summary.map((s) => `${s.h ? `<h2>${esc(s.h)}</h2>` : ''}${s.ps.map((p) => `<p>${briefHL(b, p)}</p>`).join('')}`).join('')}${br.forWhom ? `<p class="for-whom"><b>Read the whole book if…</b> ${esc(br.forWhom)}</p>` : ''}</article>`;
  if (tab === 'chapters') body = `${shallow || older ? deepenCard(b, older) : ''}<div class="progress brief-bar ch-bar"><span style="width:${(read.size / br.chapters.length) * 100}%"></span></div>
    <div class="brief-chapters" id="readable">${br.chapters.map((c, i) => chapterCard(b, c, i, read, firstUnread)).join('')}</div>`;
  if (tab === 'ask') body = askTab(b);
  if (tab === 'plan') body = br.plan?.length ? actionPlan(b) : shallow ? deepenCard(b) : '<p class="empty">This book doesn’t recommend anything specific to do. Its ideas are in Key ideas.</p>';
  if (tab === 'ideas') body = `<div class="brief-ideas" id="readable">${br.ideas.map((x, k) => `<div class="brief-idea">${br.ideaRv?.[k]?.tried?.length ? `<span class="tried-pill">✓ Tried${br.ideaRv[k].tried.length > 1 ? ` ${br.ideaRv[k].tried.length}×` : ''} · ${fmtDate(br.ideaRv[k].tried.at(-1))}</span>` : ''}<h3>${esc(x.title)}</h3><p>${briefHL(b, x.text)}</p>${x.try ? `<div class="try"><b>Try this:</b> ${briefHL(b, x.try)}</div>` : ''}</div>`).join('')}</div>`;
  const unsavedQuotes = br.quotes.filter((q) => !db.items.some((it) => it.bookId === b.id && it.text === q.text)).length;
  if (tab === 'quotes') body = br.quotes.length ? `${unsavedQuotes ? `<div class="row end save-all-row"><button class="btn" data-action="brief-save-all" data-id="${b.id}">Save all ${unsavedQuotes} to notebook</button></div>` : '<p class="muted small save-all-row">All these quotes are in your notebook ✓</p>'}<div class="brief-quotes" id="readable">${br.quotes.map((q, i) => {
    const saved = db.items.some((it) => it.bookId === b.id && it.text === q.text);
    return `<div class="brief-quote"><blockquote>“${esc(q.text)}”</blockquote>
      <div class="bq-foot"><span class="verified" title="This exact sentence was found in your copy of the book">✓ In the book${q.page ? ` · p. ${q.page}` : q.chapter ? ` · ${esc(q.chapter)}` : ''}</span>
      <span>${saved ? '<span class="muted small">Saved ✓</span>' : `<button class="link-btn small" data-action="brief-save-quote" data-id="${b.id}" data-q="${i}">Save to notebook</button>`} <button class="link-btn small" data-action="brief-blank-quote" data-id="${b.id}" data-q="${i}">Make a fill-in card</button></span></div></div>`;
  }).join('')}</div>` : '<p class="empty">None of the suggested quotes could be found word for word in the book, so none are shown.</p>';
  return `
    <a href="#/briefs" class="back">← Briefs</a>
    <header class="brief-head"><div class="brief-cover">${cover(b, 'md')}${hasSavedCover(b.id) ? '' : `<button class="link-btn small" data-action="change-cover" data-id="${b.id}">Choose a cover</button>`}</div>
      <div class="grow"><span class="eyebrow">Brief</span><h1>${esc(b.title)}</h1><p class="author">${esc(b.author)}${br.source?.pages ? ` <span class="muted">· ${br.source.pages} pages</span>` : ''}</p>
        <div class="brief-chips"><span>◷ ${briefMinutes(br)}-min read</span><span>${plural(br.chapters.length, 'chapter')}</span><span>🎧 ≈ ${listenMinutes(br)} min</span></div>
        <div class="row gap wrap brief-start"><button class="btn primary" data-action="brief-listen">${getListen(b.id)?.tab === 'summary' ? `▶ Resume listening (${getListen(b.id).i + 1} of ${getListen(b.id).total})` : '▶ Listen to the summary'}</button>
          <button class="btn ${br.fav ? 'fav-on' : ''}" data-action="brief-fav" data-id="${b.id}" aria-pressed="${!!br.fav}">${br.fav ? '♥ Favourite' : '♡ Favourite'}</button>${firstUnread >= 0 ? `<button class="btn" data-action="brief-continue">Continue: chapter ${firstUnread + 1}</button>` : ''}<a class="btn ghost" href="#/book/${b.id}">The book</a></div>
      </div>
    </header>
    <div class="brief-tabs" role="tablist">${tabs.map(([k, l]) => `<button role="tab" aria-selected="${tab === k}" data-action="brief-tab" data-tab="${k}">${l}</button>`).join('')}</div>
    ${['summary', 'chapters', 'ideas'].includes(tab) ? '<p class="hl-hint muted small">Draw over words with Apple Pencil, or select them, to highlight. Tap a mark for colours, underline or to save it to your notebook.</p>' : ''}
    ${body}
    <p class="brief-made muted small">Made by Gemini from your copy of the book${br.source?.file ? ` (${esc(br.source.file)})` : ''} on ${fmtDate(br.createdAt)}. Summaries can miss nuance; quotes are checked word for word against the text. <button class="link-btn small danger" data-action="brief-delete" data-id="${b.id}">Delete this brief</button></p>
    <div class="brief-player" id="brief-player">
      <button class="bp-play" data-action="brief-play" aria-label="${speech.playing ? 'Pause' : 'Listen'}">${speech.playing ? '❚❚' : '▶'}</button>
      <div class="bp-now"><div class="bp-what">${esc(speech.playing ? speech.label : getListen(b.id) ? 'Carry on where you stopped' : 'Listen to this brief')}</div><div class="bp-sub muted small">${esc(speech.playing ? speech.sub : getListen(b.id) ? `${{ summary: 'Summary', chapters: 'Chapter', ideas: 'Key idea', quotes: 'Quote' }[getListen(b.id).tab]} · ${getListen(b.id).tab === 'chapters' ? getListen(b.id).i + 1 : `part ${getListen(b.id).i + 1} of ${getListen(b.id).total}`}` : 'Read aloud by your device’s voice · free, works offline')}</div></div>
      <button class="bp-speed" data-action="brief-speed" aria-label="Reading speed">${SPEEDS[speech.speed]}×</button>
    </div>`;
}

// Today's brief on Home: the next chapter of a brief you haven't finished (a different one each day),
// or, when every brief is finished, one of its key ideas.
function briefOfTheDay() {
  const open = db.books.filter((b) => b.brief?.chapters?.length && (b.brief.read || []).length < b.brief.chapters.length)
    .sort((a, b) => (a.brief.createdAt || '').localeCompare(b.brief.createdAt || ''));
  const head = (title) => `<div class="section-head"><h2>${title}</h2><a href="#/briefs" class="more">All briefs →</a></div>`;
  if (open.length) {
    const b = open[(hashHue(today()) + (ui.briefDayOffset || 0)) % open.length];
    const br = b.brief;
    const i = br.chapters.findIndex((_, k) => !(br.read || []).includes(k));
    const c = br.chapters[i];
    return `<section class="section brief-day">${head('Today’s brief')}
      <div class="bd-card">
        <a class="bd-cover" href="#/brief/${b.id}">${cover(b, 'md')}</a>
        <div class="bd-text">
          <span class="eyebrow">${esc(b.title)} · chapter ${i + 1} of ${br.chapters.length} · 2 min</span>
          <h3>${esc(c.title)}</h3>
          <p class="bd-summary">${esc(c.summary)}</p>
          ${c.keep ? `<div class="ch-keep"><b>One idea to keep</b>${esc(c.keep)}</div>` : ''}
          <div class="row gap wrap bd-actions">
            <button class="btn primary" data-action="brief-day-read" data-id="${b.id}" data-ch="${i}">Mark as read</button>
            <button class="btn" data-action="brief-day-listen" data-id="${b.id}" data-ch="${i}">▶ Listen</button>
            ${open.length > 1 ? '<button class="btn ghost" data-action="brief-day-other">Another book</button>' : ''}
          </div>
        </div>
      </div>
    </section>`;
  }
  const ideas = allIdeas().filter((t) => !t.st?.retired);
  if (!ideas.length) return '';
  const t = ideas[(hashHue(today()) + (ui.briefDayOffset || 0)) % ideas.length];
  return `<section class="section brief-day">${head('An idea to try today')}
    <div class="bd-card">
      <a class="bd-cover" href="#/brief/${t.b.id}">${cover(t.b, 'md')}</a>
      <div class="bd-text">
        <span class="eyebrow">From your brief of ${esc(t.b.title)}</span>
        <h3>${esc(t.x.title)}</h3>
        <p class="bd-summary">${esc(t.x.text)}</p>
        ${t.x.try ? `<div class="ch-keep"><b>Try this</b>${esc(t.x.try)}</div>` : ''}
        ${ideas.length > 1 ? '<div class="row gap wrap bd-actions"><button class="btn ghost" data-action="brief-day-other">Another idea</button></div>' : ''}
      </div>
    </div>
  </section>`;
}

// ---------- highlighting inside a brief ----------
// Select words on a brief's page and a Highlight button appears; one tap saves them to your notebook.
let hlPending = null, hlHideTimer = null;
const hlBtn = document.createElement('div');
hlBtn.className = 'hl-bar'; hlBtn.hidden = true;
hlBtn.innerHTML = '<button type="button" data-style="hl"><span class="sw-hl">A</span> Highlight</button><button type="button" data-style="ul"><span class="sw-ul">A</span> Underline</button>';
document.body.appendChild(hlBtn);
function briefSelection() {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount || !location.hash.startsWith('#/brief/')) return null;
  const range = sel.getRangeAt(0);
  const host = (n) => (n.nodeType === 1 ? n : n.parentElement)?.closest('#readable');
  if (!host(range.startContainer) || !host(range.endContainer)) return null;
  const text = sel.toString().replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim();
  if (text.length < 3) return null;
  // Where in the brief it is: the summary section, chapter, or key idea.
  const start = (range.startContainer.nodeType === 1 ? range.startContainer : range.startContainer.parentElement);
  const bookId = location.hash.split('/')[2];
  const b = getBook(bookId); if (!b?.brief) return null;
  let where = 'Brief', page = '';
  const ch = start.closest('.brief-ch'), idea = start.closest('.brief-idea');
  if (ch) { const i = $$('.brief-ch').indexOf(ch); const c = b.brief.chapters[i]; if (c) { where = `Brief · Chapter ${i + 1}: ${c.title}`; page = c.page ? String(c.page) : ''; } }
  else if (idea) { where = `Brief · Key idea: ${$('h3', idea)?.textContent || ''}`; }
  else {
    let h = start.closest('p'); while (h && h.tagName !== 'H2') h = h.previousElementSibling;
    where = `Brief · ${h ? h.textContent : 'Summary'}`;
  }
  return { b, text, where, page, rect: range.getBoundingClientRect() };
}
document.addEventListener('selectionchange', () => {
  if (pen) { hlBtn.hidden = true; return; }
  const s2 = briefSelection();
  clearTimeout(hlHideTimer);
  if (!s2) { hlHideTimer = setTimeout(() => { hlBtn.hidden = true; hlPending = null; }, 400); return; } // a moment's grace so a tap on the button still counts
  hlPending = s2;
  // Below the selection, or above it if that would cover the listening bar and bottom menu.
  const limit = innerHeight - (parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--navh')) || 0) - 140;
  let top = s2.rect.bottom + 10;
  if (top > limit) top = s2.rect.top - 52;
  top = Math.max(10, Math.min(limit, top)); // always on screen
  const left = Math.max(125, Math.min(innerWidth - 125, s2.rect.left + s2.rect.width / 2));
  hlBtn.style.top = top + 'px'; hlBtn.style.left = left + 'px';
  hlBtn.hidden = false;
});
function addBriefMark(style, { quiet = false } = {}) {
  const s2 = hlPending; if (!s2) return -1;
  const marks = briefMarks(s2.b);
  const color = db.settings.markColor || 'yellow';
  s2.b.brief.marks = [...marks, { text: s2.text, style, color, where: s2.where, page: s2.page, at: new Date().toISOString() }];
  hlPending = null; hlBtn.hidden = true;
  window.getSelection()?.removeAllRanges();
  save();
  if (!quiet) toast(`${style === 'ul' ? 'Underlined' : 'Highlighted'} · tap it to save it to your notebook`);
  return s2.b.brief.marks.length - 1;
}

// ---------- Apple Pencil (or any pen): draw over the text to highlight it, like in Apple Books ----------
// A finger still scrolls and selects as usual. The pen highlights as it slides; a pen tap on a mark opens its menu.
const MARK_COLORS = { yellow: '#ffd23f', green: '#7ed08a', blue: '#7fb6f0', pink: '#f28bb3', purple: '#b79cf0' };
let pen = null;
const penOn = () => db.settings.penHighlight !== false;
const penZone = (t) => location.hash.startsWith('#/brief/') && t?.closest?.('#readable') && !t.closest('button, a, input, label, summary, .ch-actions, textarea');
function caretAt(x, y) {
  if (document.caretRangeFromPoint) return document.caretRangeFromPoint(x, y);
  const p = document.caretPositionFromPoint?.(x, y); if (!p) return null;
  const r = document.createRange(); r.setStart(p.offsetNode, p.offset); return r;
}
// grow a range to whole words, so a quick stroke doesn't cut a word in half
function snapWords(r) {
  const s = r.startContainer, e = r.endContainer;
  if (s.nodeType === 3) { let o = r.startOffset; while (o > 0 && /\S/.test(s.data[o - 1])) o--; r.setStart(s, o); }
  if (e.nodeType === 3) { let o = r.endOffset; while (o < e.data.length && /[\w’'-]/.test(e.data[o])) o++; r.setEnd(e, o); }
  return r;
}
function penStart(x, y, target) {
  const c = caretAt(x, y);
  pen = { x, y, moved: false, start: c, target };
}
function penMove(x, y) {
  if (!pen?.start) return;
  if (!pen.moved && Math.hypot(x - pen.x, y - pen.y) < 6) return;
  pen.moved = true;
  document.body.classList.add('penning');
  const c = caretAt(x, y); if (!c || !document.getElementById('readable')?.contains(c.startContainer)) return;
  const r = document.createRange();
  const a = pen.start, before = a.compareBoundaryPoints(Range.START_TO_START, c) <= 0;
  r.setStart(before ? a.startContainer : c.startContainer, before ? a.startOffset : c.startOffset);
  r.setEnd(before ? c.startContainer : a.startContainer, before ? c.startOffset : a.startOffset);
  snapWords(r);
  const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(r);
}
function penEnd() {
  const p = pen; pen = null;
  document.body.classList.remove('penning');
  if (!p) return;
  if (!p.moved) { // a pen tap: open a mark's menu, as a finger tap would
    const m = p.target?.closest?.('[data-action=brief-mark]');
    if (m) openMarkMenu(m, m.dataset.id, Number(m.dataset.k));
    return;
  }
  const s2 = briefSelection();
  if (!s2) { window.getSelection()?.removeAllRanges(); return; }
  hlPending = s2;
  const k = addBriefMark(db.settings.markStyle || 'hl', { quiet: true });
  const el = k >= 0 && document.querySelector(`#readable [data-action=brief-mark][data-k="${k}"]`);
  if (el) openMarkMenu(el, s2.b.id, k, { fresh: true });
}
// Safari on iPad: the Pencil's touches say touchType "stylus". Stopping them keeps the page still while you draw.
document.addEventListener('touchstart', (e) => {
  const t = [...e.changedTouches].find((x) => x.touchType === 'stylus');
  if (!t || !penOn() || !penZone(e.target)) return;
  e.preventDefault();
  if (!pen) penStart(t.clientX, t.clientY, e.target);
}, { passive: false });
document.addEventListener('touchmove', (e) => {
  if (!pen) return;
  const t = [...e.changedTouches].find((x) => x.touchType === 'stylus'); if (!t) return;
  e.preventDefault(); penMove(t.clientX, t.clientY);
}, { passive: false });
document.addEventListener('touchend', (e) => { if (pen && [...e.changedTouches].some((x) => x.touchType === 'stylus')) { e.preventDefault(); penEnd(); } }, { passive: false });
document.addEventListener('touchcancel', () => { if (pen) { pen = null; document.body.classList.remove('penning'); } });
// Other pens (Windows, Android, a graphics tablet): pointer events.
document.addEventListener('pointerdown', (e) => {
  if (e.pointerType !== 'pen' || !penOn() || !penZone(e.target) || pen) return;
  e.preventDefault(); penStart(e.clientX, e.clientY, e.target); pen.ptr = true;
});
document.addEventListener('pointermove', (e) => { if (e.pointerType === 'pen' && pen?.ptr) { e.preventDefault(); penMove(e.clientX, e.clientY); } });
document.addEventListener('pointerup', (e) => { if (e.pointerType === 'pen' && pen?.ptr) { e.preventDefault(); penEnd(); } });
hlBtn.addEventListener('pointerdown', (e) => { const b2 = e.target.closest('button'); if (!b2) return; e.preventDefault(); addBriefMark(b2.dataset.style); }); // before the tap clears the selection
hlBtn.addEventListener('click', (e) => { e.preventDefault(); const b2 = e.target.closest('button'); if (b2) addBriefMark(b2.dataset.style); });

// Tapping a mark: a small menu to save it to the notebook, switch highlight/underline, or remove it.
const markPop = document.createElement('div');
markPop.className = 'mark-pop'; markPop.hidden = true;
document.body.appendChild(markPop);
function openMarkMenu(el, bookId, k, { fresh = false } = {}) {
  const b = getBook(bookId), m = briefMarks(b)[k]; if (!m) return;
  const saved = m.item && getItem(m.item);
  const col = m.color || 'yellow';
  markPop.innerHTML = `
    <div class="mp-row" role="group" aria-label="Colour and style">
      ${Object.entries(MARK_COLORS).map(([c, hex]) => `<button type="button" class="mp-sw${col === c ? ' on' : ''}" style="--sw:${hex}" data-action="mark-color" data-id="${bookId}" data-k="${k}" data-c="${c}" aria-label="${c}" aria-pressed="${col === c}"></button>`).join('')}
      <button type="button" class="mp-ul${m.style === 'ul' ? ' on' : ''}" data-action="mark-style" data-id="${bookId}" data-k="${k}" aria-pressed="${m.style === 'ul'}" title="Underline">U</button>
    </div>
    ${saved ? `<span class="mp-saved">✓ In your notebook</span><button type="button" data-action="mark-unsave" data-id="${bookId}" data-k="${k}">Remove from notebook</button>`
      : `<button type="button" class="mp-main" data-action="mark-save" data-id="${bookId}" data-k="${k}">＋ Save to notebook</button>`}
    <button type="button" class="mp-danger" data-action="mark-remove" data-id="${bookId}" data-k="${k}">${fresh ? 'Undo' : 'Remove mark'}</button>
    ${fresh ? `<button type="button" class="mp-pen" data-action="pen-toggle">✎ Pencil highlights as you draw · Turn off</button>` : ''}`;
  markPop.hidden = false;
  const r2 = el.getBoundingClientRect();
  const w = Math.min(260, innerWidth - 24);
  markPop.style.width = w + 'px';
  markPop.style.left = Math.max(12, Math.min(innerWidth - w - 12, r2.left + r2.width / 2 - w / 2)) + 'px';
  const below = r2.bottom + 8, h = markPop.offsetHeight;
  markPop.style.top = (below + h < innerHeight - 150 ? below : Math.max(10, r2.top - h - 8)) + 'px';
}
function closeMarkMenu() { markPop.hidden = true; }
document.addEventListener('click', (e) => { if (!markPop.hidden && !e.target.closest('.mark-pop, [data-action=brief-mark]')) closeMarkMenu(); }, true);
addEventListener('scroll', () => { if (!markPop.hidden) closeMarkMenu(); }, { passive: true });

// ---------- reading aloud with the device's own voice ----------
const SPEEDS = [1, 1.25, 1.5, 0.85];
const speech = { playing: false, queue: [], label: '', sub: '', speed: Number(localStorage.getItem('bibliophile:speech-speed') || 0) % SPEEDS.length };
function paintPlayer() {
  const el = $('#brief-player'); if (!el) return;
  $('.bp-play', el).textContent = speech.playing ? '❚❚' : '▶';
  $('.bp-what', el).textContent = speech.label || 'Listen to this brief';
  $('.bp-sub', el).textContent = speech.sub || 'Read aloud by your device’s voice · free, works offline';
  $('.bp-speed', el).textContent = SPEEDS[speech.speed] + '×';
}
// Where you stopped listening, per brief (kept on this device).
const LISTEN_KEY = 'bibliophile:listen';
function getListen(bookId) { try { return (JSON.parse(localStorage.getItem(LISTEN_KEY) || '{}'))[bookId] || null; } catch { return null; } }
function setListen(bookId, v) {
  try { const all = JSON.parse(localStorage.getItem(LISTEN_KEY) || '{}'); if (v) all[bookId] = v; else delete all[bookId]; localStorage.setItem(LISTEN_KEY, JSON.stringify(all)); } catch {}
}
function speak(items, label, pos = null) {
  stopSpeaking();
  if (!window.speechSynthesis || !window.SpeechSynthesisUtterance) { toast('This browser can’t read aloud. Try Chrome or Safari.'); return; }
  const from = pos?.from || 0;
  Object.assign(speech, { queue: items.slice(from).map((it, k) => ({ ...it, i: from + k })), label, playing: true, pos: pos ? { ...pos, total: items.length } : null });
  speakNext();
}
function speakNext() {
  $$('.speaking').forEach((e) => e.classList.remove('speaking'));
  const it = speech.queue.shift();
  if (!it) {
    if (speech.playing && speech.pos) setListen(speech.pos.book, null); // listened to the end
    speech.playing = false; speech.sub = 'Finished'; paintPlayer(); return;
  }
  if (speech.pos) setListen(speech.pos.book, { tab: speech.pos.tab, i: it.i, total: speech.pos.total });
  const el = it.sel ? $(it.sel) : null;
  if (el) { el.classList.add('speaking'); el.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' }); }
  const u = new SpeechSynthesisUtterance(it.text);
  u.rate = SPEEDS[speech.speed]; u.lang = 'en-GB';
  u.onend = () => { if (speech.playing) speakNext(); };
  u.onerror = (e) => { if (e.error !== 'interrupted' && e.error !== 'canceled') { speech.playing = false; paintPlayer(); } };
  speechSynthesis.speak(u);
  speech.sub = it.text.length > 90 ? it.text.slice(0, 90) + '…' : it.text;
  paintPlayer();
}
function stopSpeaking() {
  if (!speech.playing && !speech.queue.length) return;
  speech.playing = false; speech.queue = [];
  try { speechSynthesis.cancel(); } catch {}
  $$('.speaking').forEach((e) => e.classList.remove('speaking'));
  paintPlayer();
}
function listenToBrief(b) {
  const br = b.brief, tab = ui.briefTab || 'summary';
  const saved = getListen(b.id);
  const pos = (n) => ({ book: b.id, tab, from: saved?.tab === tab && saved.i < n ? saved.i : 0 });
  if (tab === 'chapters') {
    const next = Math.max(0, br.chapters.findIndex((_, i) => !(br.read || []).includes(i)));
    return listenChapter(b, saved?.tab === 'chapters' && saved.i < br.chapters.length ? saved.i : next);
  }
  if (tab === 'plan' && br.plan?.length) return speak([...(br.planStart ? [{ sel: '.ap-start', text: 'Start here. ' + br.planStart }] : []), ...br.plan.map((x) => ({ sel: '.action-plan', text: `${x.text}. ${x.why || ''}` }))], `${b.title} · action plan`, pos(br.plan.length + (br.planStart ? 1 : 0)));
  if (tab === 'ideas') return speak(br.ideas.map((x, i) => ({ sel: `.brief-idea:nth-child(${i + 1})`, text: `${x.title}. ${x.text} ${x.try ? 'Try this: ' + x.try : ''}` })), `${b.title} · key ideas`, pos(br.ideas.length));
  if (tab === 'quotes') return speak(br.quotes.map((q, i) => ({ sel: `.brief-quote:nth-child(${i + 1})`, text: q.text })), `${b.title} · quotes`, pos(br.quotes.length));
  const els = $$('#readable h2, #readable p');
  els.forEach((el, i) => { el.dataset.say = i; });
  speak(els.map((el, i) => ({ sel: `#readable [data-say="${i}"]`, text: el.textContent })), `${b.title} · summary`, pos(els.length));
}
// One chapter: in short, then (for in-depth briefs) the argument, the best stories, the real outcome,
// actions to tick, the idea to keep, and what was left out as filler.
function chapterCard(b, c, i, read, firstUnread) {
  const done = b.brief.done || {};
  const words = [c.summary, ...(c.points || []).map((x) => x.text), ...(c.stories || []).map((x) => x.text), c.outcome].join(' ').split(/\s+/).length;
  const mins = Math.max(1, Math.round(words / 200));
  return `
      <details class="brief-ch ${read.has(i) ? 'read' : ''}" ${i === ui.briefOpenCh || (ui.briefOpenCh == null && i === firstUnread) ? 'open' : ''}>
        <summary><span class="ch-num">${i + 1}</span><h3>${esc(c.title)}</h3><span class="muted small">${c.page ? `p. ${c.page} · ` : ''}${mins} min</span></summary>
        ${c.deep ? '<div class="ch-label">In short</div>' : ''}
        <p class="ch-body">${briefHL(b, c.summary)}</p>
        ${c.points?.length ? `<div class="ch-label">The argument</div><ol class="ch-points">${c.points.map((x) => `<li><b>${esc(x.title)}</b> ${briefHL(b, x.text)}</li>`).join('')}</ol>` : ''}
        ${c.stories?.length ? `<div class="ch-label">${c.stories.length === 1 ? 'The story that makes the point' : 'Stories and examples'}</div>${c.stories.map((x) => `<div class="ch-story"><h4>${esc(x.title)}</h4><p>${briefHL(b, x.text)}</p>${x.shows ? `<p class="ch-shows"><b>What it shows:</b> ${briefHL(b, x.shows)}</p>` : ''}</div>`).join('')}` : ''}
        ${c.outcome ? `<div class="ch-outcome"><b>What you really get</b>${briefHL(b, c.outcome)}</div>` : ''}
        ${c.actions?.length ? `<div class="ch-label">Do this</div><ul class="checklist">${c.actions.map((x, k) => {
          const key = `c${i}-${k}`;
          return `<li><label class="${done[key] ? 'ticked' : ''}"><input type="checkbox" data-tick="${key}" data-id="${b.id}" ${done[key] ? 'checked' : ''}> <span>${esc(x)}</span></label></li>`;
        }).join('')}</ul>` : ''}
        ${c.keep ? `<div class="ch-keep"><b>One idea to keep</b>${briefHL(b, c.keep)}</div>` : ''}
        ${c.leftOut ? `<p class="ch-left muted small">${c.v >= 3 ? 'Shortened' : 'Left out as filler'}: ${esc(c.leftOut)}</p>` : ''}
        <div class="row gap wrap ch-actions"><button class="btn sm" data-action="brief-listen-ch" data-ch="${i}">▶ Listen</button><button class="btn sm ${read.has(i) ? '' : 'primary'}" data-action="brief-read" data-id="${b.id}" data-ch="${i}">${read.has(i) ? 'Mark as unread' : 'Mark as read'}</button></div>
      </details>`;
}

// Ask the book: questions answered from the book's own text (kept on this device), with checked quotes.
const askJob = { bookId: '', busy: false, err: '', wait: 0 };
function askTab(b) {
  const br = b.brief, asks = br.asks || [];
  const busy = askJob.bookId === b.id && askJob.busy;
  const have = hasBookText(b.id);
  const first = br.chapters.find((c) => c.title && c.title.length < 50)?.title;
  const suggestions = ['What’s the single most useful idea, and how do I start?', 'If I only have 10 minutes a day, what should I do?', 'What does the book say I should stop doing?', ...(first ? [`Explain “${first}” with an example`] : [])];
  const answerHTML = (x) => x.a.split(/\n\n+/).map((para) => `<p>${esc(para)}</p>`).join('');
  return `<section class="ask">
    ${!hasAI() ? '<p class="muted">Add your Gemini key in Settings to ask questions.</p>'
      : have === false ? `<div class="deepen-card"><b>Ask questions about this book</b><p class="muted small">To answer from the book itself, the app needs its text on this device. Choose the same PDF or EPUB you made the brief from (it's read here and kept on this device only).</p><label class="btn primary">Choose the book file<input type="file" accept=".pdf,.epub,application/pdf,application/epub+zip" data-askfile="${b.id}" hidden></label></div>`
      : `<form class="ask-form" data-form="ask-book"><input type="hidden" name="id" value="${b.id}">
          <textarea name="q" id="ask-q" rows="2" maxlength="500" placeholder="Ask anything about this book…" required ${busy ? 'disabled' : ''}></textarea>
          <button class="btn primary" ${busy || have !== true ? 'disabled' : ''}>${busy ? 'Reading the book…' : 'Ask'}</button></form>
        ${busy && askJob.wait ? `<p class="muted small">Waiting ${askJob.wait}s for Google's free per-minute limit…</p>` : ''}
        ${askJob.bookId === b.id && askJob.err ? `<p class="sync-err small">${esc(askJob.err)}</p>` : ''}
        ${!asks.length && !busy ? `<div class="ask-ideas">${suggestions.map((q) => `<button class="chip" data-action="ask-suggest" data-q="${esc(q)}">${esc(q)}</button>`).join('')}</div>` : ''}`}
    <p class="muted small ask-note">Answers come only from the book's text, found on this device; the matching passages are sent to Gemini with your key.</p>
    ${asks.map((x, k) => `<article class="ask-item">
      <div class="ask-q"><span>${esc(x.q)}</span><button class="icon-btn" data-action="ask-delete" data-id="${b.id}" data-k="${k}" title="Delete">✕</button></div>
      <div class="ask-a ${x.found === false ? 'not-found' : ''}">${answerHTML(x)}</div>
      ${x.quotes?.length ? `<div class="ask-quotes">${x.quotes.map((q, qi) => {
        const saved = db.items.some((it) => it.bookId === b.id && it.text === q.text);
        return `<blockquote>“${esc(q.text)}”<span class="verified">✓ In the book${q.page ? ` · p. ${q.page}` : q.chapter ? ` · ${esc(q.chapter)}` : ''}</span>${saved ? '<span class="muted small">Saved ✓</span>' : `<button class="link-btn small" data-action="ask-save-quote" data-id="${b.id}" data-k="${k}" data-q="${qi}">Save to notebook</button>`}</blockquote>`;
      }).join('')}</div>` : ''}
      <div class="muted small">${fmtDate(x.at)}</div>
    </article>`).join('')}
  </section>`;
}
async function runAsk(b, q) {
  Object.assign(askJob, { bookId: b.id, busy: true, err: '', wait: 0 }); render();
  try {
    Briefs ||= await import('./briefs.js');
    const book = await Briefs.loadBookText(b.id);
    if (!book) { textKnown[b.id] = false; throw new Error('The book’s text isn’t on this device. Choose its file below.'); }
    const res = await Briefs.askBook(book, b.brief, q, { title: b.title, author: b.author }, (sec) => { askJob.wait = sec; render(); });
    if (!res.answer) throw new Error('No answer came back. Try asking another way.');
    b.brief.asks = [{ q, a: res.answer, found: res.found, quotes: res.quotes, at: new Date().toISOString() }, ...(b.brief.asks || [])].slice(0, 60);
    Object.assign(askJob, { busy: false, wait: 0 });
    save();
  } catch (e) {
    Object.assign(askJob, { busy: false, wait: 0, err: /JSON|token|Unexpected/i.test(e.message || '') ? 'The answer came back garbled. Please try again.' : e.message });
    render();
  }
}

// 30-day plan: the action plan's habits as a daily check-in, on the brief and on Home.
const PLAN_DAYS = 30;
const planDay = (ch) => 1 - daysUntil(ch.start); // day 1 is the start date
function planStats(ch) {
  const n = ch.habits.length, days = Math.min(PLAN_DAYS, planDay(ch));
  let full = 0, streak = 0;
  for (let d = 0; d < days; d++) { if ((ch.checks?.[addDays(ch.start, d)] || []).length >= n) full++; }
  for (let d = days - 1; d >= 0; d--) {
    const got = (ch.checks?.[addDays(ch.start, d)] || []).length;
    if (got) streak++; else if (d !== days - 1) break; // today not done yet doesn't break it
  }
  return { full, streak, days };
}
function planGrid(ch) {
  const n = ch.habits.length, day = planDay(ch);
  return `<div class="plan-grid" aria-label="Days of the plan">${Array.from({ length: PLAN_DAYS }, (_, d) => {
    const got = (ch.checks?.[addDays(ch.start, d)] || []).length;
    const cls = d + 1 > day ? 'future' : got >= n ? 'full' : got ? 'part' : d + 1 === day ? 'today' : 'missed';
    return `<i class="${cls}" title="Day ${d + 1}"></i>`;
  }).join('')}</div>`;
}
function planCheckin(b, compact = false) {
  const br = b.brief, ch = br.challenge, day = planDay(ch);
  const todays = ch.checks?.[today()] || [];
  const st = planStats(ch);
  if (day > PLAN_DAYS) {
    return `<div class="plan-card done">${compact ? `<a class="plan-cover" href="#/brief/${b.id}">${cover(b, 'sm')}</a>` : ''}<div>
      <b>30 days done${compact ? ` · ${esc(b.title)}` : ''}</b>
      <p class="muted small">You kept every habit on ${plural(st.full, 'day')} of ${PLAN_DAYS}.</p>${planGrid(ch)}
      <div class="row gap wrap"><button class="btn sm primary" data-action="plan-again" data-id="${b.id}">Another 30 days</button><button class="btn sm ghost" data-action="plan-end" data-id="${b.id}">Finish the plan</button></div></div></div>`;
  }
  return `<div class="plan-card">${compact ? `<a class="plan-cover" href="#/brief/${b.id}">${cover(b, 'sm')}</a>` : ''}<div class="grow">
    <div class="plan-top"><b>Day ${day} of ${PLAN_DAYS}${compact ? ` · ${esc(b.title)}` : ''}</b><span class="muted small">${st.streak ? `${plural(st.streak, 'day')} in a row` : 'Start your streak today'}</span></div>
    <ul class="checklist">${ch.habits.map((k) => {
      const x = br.plan[k]; if (!x) return '';
      const on = todays.includes(k);
      return `<li><label class="${on ? 'ticked' : ''}"><input type="checkbox" data-habit="${b.id}|${k}" ${on ? 'checked' : ''}> <span>${esc(x.text)}</span></label></li>`;
    }).join('')}</ul>
    ${planGrid(ch)}
  </div></div>`;
}
function plansOnHome() {
  const active = db.books.filter((b) => b.brief?.challenge && !b.brief.challenge.ended && planDay(b.brief.challenge) >= 1);
  if (!active.length) return '';
  return `<section class="section plans-home"><div class="section-head"><h2>Your ${active.length > 1 ? '30-day plans' : '30-day plan'}</h2><span class="muted small">today’s check-in</span></div>${active.map((b) => planCheckin(b, true)).join('')}</section>`;
}

// The whole book as one checklist: start here, today, this week, habits.
function actionPlan(b) {
  const br = b.brief, done = br.done || {};
  const groups = [['today', 'Do once: today'], ['week', 'Do once: this week'], ['habit', 'Habits to keep']];
  const n = br.plan.filter((_, k) => done['p' + k]).length;
  const row = (x, k) => `<li><label class="${done['p' + k] ? 'ticked' : ''}"><input type="checkbox" data-tick="p${k}" data-id="${b.id}" ${done['p' + k] ? 'checked' : ''}>
      <span>${esc(x.text)}${x.why ? `<small>${esc(x.why)}</small>` : ''}</span></label>
      ${x.chapter && br.chapters[x.chapter - 1] ? `<button class="link-btn small" data-action="brief-goto-ch" data-ch="${x.chapter - 1}">Ch. ${x.chapter}</button>` : ''}</li>`;
  const ch = br.challenge && !br.challenge.ended ? br.challenge : null;
  const habitIdx = br.plan.map((x, k) => [x, k]).filter(([x]) => x.when === 'habit').map(([, k]) => k);
  const starter = habitIdx.length ? habitIdx : br.plan.map((_, k) => k).slice(0, 4);
  const picked = habitIdx.slice(0, 5);
  const order = [...habitIdx, ...br.plan.map((_, k) => k).filter((k) => !habitIdx.includes(k))];
  const planBox = ch ? `<div class="plan-box"><h3 class="ap-group">Your 30-day plan</h3><p class="muted small plan-explain">Today's habits · tick the ones you did. The boxes start fresh each day.</p>${planCheckin(b)}<button class="link-btn small" data-action="plan-end" data-id="${b.id}">End the plan</button></div>`
    : `<form class="plan-box plan-start" data-form="plan-start"><input type="hidden" name="id" value="${b.id}">
        <h3 class="ap-group">Make it stick: a 30-day plan</h3>
        <p class="muted small plan-explain">Pick up to 5 things to <b>repeat every day</b> for 30 days. Each day you'll tick them off on Home, and see your streak. The book's habits are picked for you; tap to change.</p>
        <div class="pick-chips">${order.map((k) => `<label class="pick-chip ${habitIdx.includes(k) ? '' : 'other'}"><input type="checkbox" name="h" value="${k}" ${picked.includes(k) ? 'checked' : ''}><span class="pc-mark" aria-hidden="true"></span><span>${esc(br.plan[k].text)}</span></label>`).join('')}</div>
        <div class="row gap wrap center-v"><button class="btn primary">Start the 30-day plan</button><span class="muted small pick-count">${picked.length} of 5 picked</span></div></form>`;
  return `<div class="action-plan">
    ${planBox}
    <h3 class="ap-group ap-all">All the book's actions</h3>
    <p class="muted small plan-explain">Tick each one once it's done. It stays ticked.</p>
    <div class="ap-head"><div class="progress brief-bar"><span style="width:${(n / br.plan.length) * 100}%"></span></div><span class="muted small">${n} of ${br.plan.length} done</span></div>
    ${br.planStart ? `<div class="ap-start"><b>Start here</b>${esc(br.planStart)}</div>` : ''}
    ${groups.map(([w, label]) => {
      const items = br.plan.map((x, k) => [x, k]).filter(([x]) => x.when === w);
      return items.length ? `<h3 class="ap-group">${label}</h3><ul class="checklist">${items.map(([x, k]) => row(x, k)).join('')}</ul>` : '';
    }).join('')}
    <p class="muted small">Ticks are saved with the brief and sync to your other devices.</p>
  </div>`;
}

// Briefs made before chapters went in depth can be deepened: from the text kept on this device, or by
// choosing the book file again.
const deepJob = { bookId: '', stage: '', err: '', wait: 0, progress: '' };
// Whether the book's text is kept on this device (looked up once, so a tap can open the file picker directly).
const textKnown = {};
function hasBookText(id) {
  if (id in textKnown) return textKnown[id];
  textKnown[id] = undefined;
  (async () => { Briefs ||= await import('./briefs.js'); textKnown[id] = !!(await Briefs.loadBookText(id)); render(); })();
  return undefined;
}
function deepenCard(b, older = false) {
  const j = deepJob.bookId === b.id ? deepJob : null;
  if (j?.stage && j.stage !== 'error') {
    return `<section class="deepen-card" aria-live="polite"><b>${older ? 'Redoing the chapters…' : 'Making the chapters deeper…'}</b>
      <p class="muted small">${j.wait ? `Waiting ${j.wait}s for Google's free per-minute limit…` : j.stage === 'plan' ? 'Building your action plan…' : j.stage === 'read' ? 'Reading the book file…' : `Writing the chapters in depth${j.progress ? ` · ${j.progress} done` : ''}…`} Keep the app open.</p>
      <div class="progress brief-bar"><span style="width:${j.stage === 'plan' ? 90 : j.stage === 'read' ? 5 : 15 + (parseInt(j.progress) / (parseInt((j.progress || '').split(' of ')[1]) || 1)) * 70 || 15}%"></span></div></section>`;
  }
  const label = older ? 'Redo the chapters' : 'Make the chapters deeper';
  return `<section class="deepen-card">
    <b>${older ? 'Fuller chapters are ready for this brief' : 'Make the chapters deeper'}</b>
    <p class="muted small">${older ? `Chapters now follow the book's own chapters one by one (${b.brief.chapters.length} cards here now), cover every idea in each, and only shorten repetition, keeping one example where the author gives several. Your summary, quotes and marks stay; chapters marked read start fresh if the count changes.`
      : 'This brief was made before chapters went in depth. Get each chapter\'s argument step by step, its best stories retold properly, what you really get from it, actions to tick off, and an action plan for the whole book. Your summary, marks and progress stay.'}</p>
    ${j?.err ? `<p class="sync-err small">${esc(j.err)}</p>` : ''}
    ${!hasAI() ? '<a class="btn" href="#/settings">Add your Gemini key first</a>'
      : hasBookText(b.id) === true ? `<button class="btn primary" data-action="brief-deepen" data-id="${b.id}">${label}</button>`
      : hasBookText(b.id) === false ? `<label class="btn primary">Choose the book file<input type="file" accept=".pdf,.epub,application/pdf,application/epub+zip" data-deepen-file="${b.id}" hidden></label><span class="muted small deepen-note">The same PDF or EPUB you made the brief from. It's read on this device.</span>`
      : '<span class="muted small">Checking this device…</span>'}
  </section>`;
}
async function runDeepen(b, book) {
  Object.assign(deepJob, { bookId: b.id, stage: 'chapters', err: '', wait: 0, progress: '' }); render();
  const here = () => location.hash === '#/brief/' + b.id;
  try {
    const res = await Briefs.deepenBrief(book, { title: b.title, author: b.author }, ({ stage, seconds, done, total }) => {
      if (stage === 'wait') deepJob.wait = seconds; else { deepJob.stage = stage; deepJob.wait = 0; }
      if (total) deepJob.progress = `${done} of ${total}`;
      if (here()) render();
    });
    if (!res.chapters.length) throw new Error('The AI didn’t return the chapters. Try again.');
    const old = b.brief.chapters.length;
    b.brief.chapters = res.chapters;
    b.brief.plan = res.plan; b.brief.planStart = res.planStart;
    if (res.chapters.length !== old) b.brief.read = (b.brief.read || []).filter((i) => i < res.chapters.length);
    b.brief.v = 2;
    Briefs.saveBookText(b.id, book); textKnown[b.id] = true;
    Object.assign(deepJob, { bookId: '', stage: '' });
    save();
    toast(`${plural(res.chapters.length, 'chapter')}, each in full, with an action plan`);
  } catch (e) {
    Object.assign(deepJob, { stage: 'error', err: /JSON|token|Unexpected/i.test(e.message || '') ? 'The AI’s answer came back garbled. Please try again in a minute.' : e.message || 'Something went wrong. Try again.' });
    render();
  }
}

function listenChapter(b, i) {
  const c = b.brief.chapters[i]; if (!c) return;
  ui.briefOpenCh = i;
  if ((ui.briefTab || 'summary') !== 'chapters') { ui.briefTab = 'chapters'; render(); }
  const d = $$('.brief-ch')[i]; if (d) d.open = true;
  const said = [`Chapter ${i + 1}. ${c.title}.`, c.summary,
    ...(c.points || []).map((x) => `${x.title}. ${x.text}`),
    ...(c.stories || []).map((x) => `${x.title}. ${x.text} ${x.shows ? 'What it shows: ' + x.shows : ''}`),
    c.outcome ? `What you really get: ${c.outcome}` : '',
    c.actions?.length ? `Things to do: ${c.actions.join('. ')}` : '',
    c.keep ? `One idea to keep: ${c.keep}` : ''].filter(Boolean);
  speak(said.map((text) => ({ sel: `.brief-ch:nth-child(${i + 1})`, text })), `Chapter ${i + 1} · ${c.title}`);
  setListen(b.id, { tab: 'chapters', i, total: b.brief.chapters.length });
}

// ============ COMPANION (for novels) ============
// A spoiler-proof companion: the book fills with your progress, an optional portrait comes into colour,
// and recaps, who's who, threads and chapter moods are written only from chapters you've finished.
let Comp = null;
const compJob = { bookId: '', busy: false, err: '', wait: 0, missingText: false };
const readFraction = (b) => (b.status === 'finished' ? 1 : b.pages ? Math.min(1, (b.currentPage || 0) / b.pages) : 0);
const EPS = 0.002;

async function setupCompanion(b, file) {
  Object.assign(compJob, { bookId: b.id, busy: true, err: '', missingText: false }); render();
  try {
    Comp ||= await import('./companion.js');
    const book = await Comp.readBook(file);
    await Comp.saveBookText(b.id, book);
    const old = b.companion || {};
    const chs = Comp.structure(book);
    b.companion = { on: old.on !== false, character: old.character || '', chapters: [...chs], unit: chs.unit, v: 2, analysedTo: 0, cast: [], threads: [], recaps: [], file: book.fileName };
    if (!b.pages && book.pageCount) b.pages = book.pageCount;
    save();
    compJob.busy = false;
    const n = b.companion.chapters.length, base = new Set(b.companion.chapters.map((c) => c.title.replace(/ · part \d+$/, ''))).size;
    toast(b.companion.unit === 'part' ? `No chapters in this book, so it's split into ${n} parts of about 15 pages. Your companion is ready`
      : base === n ? `Found ${plural(n, 'chapter')}. Your companion is ready` : `Found ${plural(base, 'chapter')} (long ones split, ${n} sections in all). Your companion is ready`);
    render();
  } catch (e) { Object.assign(compJob, { busy: false, err: e.message || 'That file couldn’t be read.' }); render(); }
}

// Catch up on chapters you've finished (only those), in the background.
async function catchUpCompanion(b) {
  const comp = b.companion; if (!comp || compJob.busy || !hasAI()) return;
  if (compJob.bookId === b.id && (compJob.missingText || (compJob.failedAt && Date.now() - compJob.failedAt < 120000))) return; // don't retry in a loop
  const p = readFraction(b);
  const finished = comp.chapters.filter((c) => c.end <= p + EPS).length;
  if ((comp.analysedTo || 0) >= finished && comp.v === 2) return;
  Object.assign(compJob, { bookId: b.id, busy: true, err: '', wait: 0, missingText: false, failedAt: 0 });
  const here = () => location.hash === '#/companion/' + b.id || onHome();
  if (here()) render();
  try {
    Comp ||= await import('./companion.js');
    const book = await Comp.loadBookText(b.id);
    if (!book) { Object.assign(compJob, { busy: false, missingText: true }); if (here()) render(); return; }
    if (comp.v !== 2) { // set up before sections existed: re-split, keeping what's still valid
      const chs = Comp.structure(book);
      const keep = (comp.analysedTo || 0) === 0;
      Object.assign(comp, { chapters: [...chs], unit: chs.unit, v: 2 }, keep ? {} : { analysedTo: 0, cast: [], threads: [], recaps: [] });
      save({ quiet: true });
      const fin = comp.chapters.filter((c) => c.end <= p + EPS).length;
      if (fin === 0) { compJob.busy = false; if (here()) render(); return; }
      return Comp.analyse(book, comp, fin, { title: b.title, author: b.author }, {
        onBatch: () => { save({ quiet: true }); if (here()) render(); },
        onWait: (sec) => { compJob.wait = sec; if (here()) render(); },
      }).then(() => { compJob.busy = false; compJob.wait = 0; save(); });
    }
    await Comp.analyse(book, comp, finished, { title: b.title, author: b.author }, {
      onBatch: () => { save({ quiet: true }); if (here()) render(); },
      onWait: (sec) => { compJob.wait = sec; if (here()) render(); },
    });
    compJob.busy = false; compJob.wait = 0;
    save();
  } catch (e) {
    Object.assign(compJob, { busy: false, wait: 0, failedAt: Date.now(), err: /JSON|token|Unexpected/i.test(e.message || '') ? 'The AI’s answer came back garbled. It will try again in a couple of minutes.' : e.message });
    if (here()) render();
  }
}

const onHome = () => { const r = location.hash.replace(/^#\/?/, '').split('/')[0]; return !routes[r] || routes[r] === viewHome; };

// Moments: one key moment for each part you've finished, in the colour of its mood.
function momentsSection(b, comp, p) {
  const unit = comp.unit || 'chapter';
  const done = comp.chapters.map((c, i) => ({ c, i })).filter(({ c }) => c.end <= p + EPS);
  const faces = (c) => (comp.cast || []).filter((x) => Math.abs(x.at - c.end) < 1e-9);
  const rows = done.filter(({ c }) => c.moment || faces(c).length);
  const shown = ui.momentsAll || rows.length <= 6 ? rows : rows.slice(-6);
  const label = ({ c, i }) => (unit === 'part' ? `Part ${i + 1}` : `Chapter ${i + 1}${/^(chapter|part)\s/i.test(c.title) ? '' : ` · ${esc(c.title)}`}`);
  return `<section class="card section">
    <h2>Moments</h2>
    <p class="cmp-gate">One moment from each ${unit} you've finished</p>
    ${rows.length ? `${shown.length < rows.length ? `<button class="link-btn small mo-more" data-action="cmp-moments-all">Show all ${rows.length} moments</button>` : ''}
      <ol class="mo-list">${shown.map((r) => `<li style="--m:${Comp.MOODS[r.c.mood] || 'var(--rule-strong)'}">
        <div class="mo-when">${label(r)}${r.c.mood ? ` · <span>${esc(r.c.mood)}</span>` : ''}</div>
        ${r.c.moment ? `<p>${esc(r.c.moment)}</p>` : ''}
        ${faces(r.c).length ? `<div class="mo-met">${faces(r.c).map((x) => `<span>Met ${esc(x.name)}</span>`).join('')}</div>` : ''}
      </li>`).join('')}</ol>
      ${ui.momentsAll && rows.length > 6 ? '<button class="link-btn small" data-action="cmp-moments-all">Show only the latest</button>' : ''}`
      : `<p class="muted">${done.length ? 'Moments are kept from your next update onwards.' : `Your first moment arrives when you finish the first ${unit}.`}</p>`}
  </section>`;
}

// The relationship web: who's connected to whom, so far.
function webSection(b, comp, p, chosen) {
  const { met, edges } = Comp.ties(comp, p, EPS);
  if (met.length < 2) return '';
  const n = met.length;
  const W = 400, H = n <= 2 ? 220 : 380, cx = W / 2, cy = H / 2;
  const R = n <= 2 ? 110 : Math.min(140, 70 + n * 10), r = n > 9 ? 22 : 28;
  const pos = new Map(met.map((c, i) => {
    const a = n <= 2 ? Math.PI * i : -Math.PI / 2 + (2 * Math.PI * i) / n;
    return [c.id, { x: cx + R * Math.cos(a), y: cy + R * Math.sin(a) * (n <= 2 ? 0 : 0.88) }];
  }));
  const linked = (id) => edges.some((e) => e.a === id || e.b === id);
  const sel = met.find((c) => c.id === ui.webSel?.[b.id]) || (chosen && linked(chosen.id) ? chosen : null)
    || met.slice().sort((x, y) => edges.filter((e) => e.a === y.id || e.b === y.id).length - edges.filter((e) => e.a === x.id || e.b === x.id).length)[0];
  const mine = edges.filter((e) => e.a === sel.id || e.b === sel.id);
  const s = (2 * r) / 84;
  const name = (id) => met.find((c) => c.id === id)?.name || '';
  const lines = edges.map((e) => {
    const A = pos.get(e.a), B = pos.get(e.b), on = e.a === sel.id || e.b === sel.id;
    return `<line x1="${A.x.toFixed(1)}" y1="${A.y.toFixed(1)}" x2="${B.x.toFixed(1)}" y2="${B.y.toFixed(1)}" class="${on ? 'on' : ''}"/>`;
  }).join('');
  const nodes = met.map((c, i) => {
    const { x, y } = pos.get(c.id), on = c.id === sel.id;
    const near = on || mine.some((e) => e.a === c.id || e.b === c.id);
    const face = Comp.portraitSVG(c, p, { small: true, key: '-w' })
      .replace('<svg ', `<svg x="${(x - 100 * s).toFixed(1)}" y="${(y - 100 * s).toFixed(1)}" width="${(200 * s).toFixed(1)}" height="${(240 * s).toFixed(1)}" `);
    const ty = y > cy + 20 ? y + r + 16 : y - r - 8;
    return `<g class="web-node${on ? ' on' : ''}${near ? '' : ' far'}" data-action="cmp-web" data-id="${b.id}" data-c="${esc(c.id)}">
      <title>${esc(c.name)}</title>
      <circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${r}" class="bg"/>
      <g clip-path="url(#wc-${i})">${face}</g>
      <circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${r}" class="ring"/>
      <text x="${x.toFixed(1)}" y="${ty.toFixed(1)}" text-anchor="middle">${esc(c.name.length > 16 ? c.name.split(' ')[0] : c.name)}</text>
    </g>`;
  }).join('');
  const defs = met.map((c, i) => { const { x, y } = pos.get(c.id); return `<clipPath id="wc-${i}"><circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${r}"/></clipPath>`; }).join('');
  return `<section class="card section">
    <h2>How they connect</h2>
    <p class="cmp-gate">Only the ties you know about so far</p>
    <div class="web-wrap"><svg class="web" viewBox="0 0 ${W} ${H}" role="img" aria-label="How the characters you've met are connected"><defs>${defs}</defs><g class="web-lines">${lines}</g>${nodes}</svg></div>
    <div class="cmp-pick web-pick">${met.map((c) => `<button data-action="cmp-web" data-id="${b.id}" data-c="${esc(c.id)}" aria-pressed="${c.id === sel.id}">${esc(c.name)}</button>`).join('')}</div>
    <div class="web-ties">${mine.length ? `<h3>${esc(sel.name)}</h3><ul>${mine.map((e) => {
      const other = e.a === sel.id ? e.b : e.a;
      return `<li><b>${esc(name(other))}</b><span>${e.labels.map((l) => esc(l.text)).join(' · ')}</span></li>`;
    }).join('')}</ul>` : `<p class="muted small">No ties for ${esc(sel.name)} yet. They appear as the story reveals them.</p>`}</div>
  </section>`;
}

// Home: the novel you're reading, with what's new since you last looked.
let compLoading = false;
function companionOnHome() {
  const list = db.books.filter((b) => b.companion?.chapters?.length && b.status !== 'finished' && readFraction(b) < 1)
    .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  if (!list.length) return '';
  if (!Comp) {
    if (!compLoading) { compLoading = true; import('./companion.js').then((m) => { Comp = m; if (onHome()) render(); }); }
    return '';
  }
  const b = list[0], comp = b.companion, chs = comp.chapters, p = readFraction(b), unit = comp.unit || 'chapter';
  setTimeout(() => catchUpCompanion(b), 0);
  let cur = chs.findIndex((c) => c.end > p + EPS); if (cur < 0) cur = chs.length - 1;
  const c0 = chs[cur], into = Math.max(0, Math.min(1, (p - c0.start) / Math.max(1e-6, c0.end - c0.start)));
  const toNext = b.pages ? Math.max(1, Math.round((c0.end - p) * b.pages)) : 0;
  const met = (comp.cast || []).filter((c) => c.at <= p + EPS);
  const who = comp.on !== false ? met.find((c) => c.id === comp.character) || met[0] : null;
  const recap = [...(comp.recaps || [])].reverse().find((x) => x.at <= p + EPS);
  // what's new since you last opened the companion
  if (comp.seenTo == null) comp.seenTo = p;
  const fresh = (at) => at > comp.seenTo + EPS && at <= p + EPS;
  const news = [];
  const newParts = chs.map((c, i) => ({ c, i })).filter(({ c }) => fresh(c.end));
  const label = (i) => (unit === 'part' ? `part ${i + 1}` : `chapter ${i + 1}`);
  if (newParts.length && (comp.recaps || []).some((x) => fresh(x.at))) news.push(`Recap to the end of ${label(newParts.at(-1).i)}`);
  const newMoments = newParts.filter(({ c }) => c.moment).length;
  if (newMoments) news.push(plural(newMoments, 'new moment'));
  for (const c of (comp.cast || []).filter((x) => fresh(x.at))) news.push(`New face: ${c.name}`);
  if (who) for (const d of (who.details || []).filter((x) => fresh(x.at))) news.push(`${who.name.split(' ')[0]}’s portrait: ${d.label.toLowerCase()}`);
  const catching = newParts.length && (comp.analysedTo || 0) < chs.filter((c) => c.end <= p + EPS).length && hasAI() && !(compJob.bookId === b.id && compJob.missingText);
  const C = 2 * Math.PI * 15;
  const ring = `<svg class="cc-ring" viewBox="0 0 38 38" aria-hidden="true"><circle cx="19" cy="19" r="15" class="t"/><circle cx="19" cy="19" r="15" class="f" stroke-dasharray="${(into * C).toFixed(1)} ${C.toFixed(1)}" transform="rotate(-90 19 19)"/></svg>`;
  const short = (t) => (t.length > 150 ? t.slice(0, 150).replace(/\s+\S*$/, '') + '…' : t);
  const more = list.length - 1;
  return `<section class="cc${news.length ? ' has-news' : ''}">
    ${news.length ? '<span class="cc-flag">New since you last read</span>' : ''}
    <a class="cmp-bottle mini cc-bottle" href="#/companion/${b.id}" style="--fill:${(p * 100).toFixed(1)}%" aria-label="Open the companion"><div class="cmp-faint">${cover(b)}</div><div class="cmp-full">${cover(b)}</div></a>
    <div class="cc-mid">
      <span class="eyebrow">Your companion · reading now</span>
      <h2 class="cc-title"><a href="#/companion/${b.id}">${esc(b.title)}</a></h2>
      <div class="cc-meta">${Math.round(p * 100)}%${b.pages ? ` · page ${b.currentPage || 0} of ${b.pages}` : ''} · ${unit} ${cur + 1} of ${chs.length}</div>
      ${toNext ? `<div class="cc-next">${ring}<span><b>${plural(toNext, 'page')}</b> to the next update${who ? `. ${esc(who.name.split(' ')[0])} gets a little more colour.` : '.'}</span></div>` : ''}
      ${recap ? `<p class="cc-line"><i>Previously on…</i> ${esc(short(recap.text))}</p>` : `<p class="cc-line muted">Your first recap arrives when you finish the first ${unit}.</p>`}
    </div>
    ${who ? `<a class="cc-face" href="#/companion/${b.id}" title="${esc(who.name)}">${Comp.portraitSVG(who, p, { small: true, key: '-h' })}</a>` : ''}
    ${news.length ? `<div class="cc-news"><b>Unlocked:</b>${news.slice(0, 4).map((x) => `<span>${esc(x)}</span>`).join('')}${news.length > 4 ? `<span>+${news.length - 4} more</span>` : ''}</div>`
      : catching ? '<div class="cc-news quiet">Your companion is catching up on what you’ve read…</div>' : ''}
    <div class="cc-actions">
      <button class="btn primary sm" data-action="timer-start" data-id="${b.id}">Carry on reading</button>
      <button class="btn sm" data-action="log-session" data-id="${b.id}">Log pages</button>
      <a class="cc-open" href="#/companion/${b.id}">Open companion →</a>
      ${more ? `<a class="cc-all muted small" href="#/companions">${more} more companion${more > 1 ? 's' : ''} →</a>` : ''}
    </div>
  </section>`;
}

// All your companions, and novels you're reading that could have one.
function viewCompanions() {
  if (!Comp) { import('./companion.js').then((m) => { Comp = m; render(); }); return '<p class="muted">Opening your companions…</p>'; }
  const withComp = db.books.filter((b) => b.companion?.chapters?.length).sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  const active = withComp.filter((b) => readFraction(b) < 1), done = withComp.filter((b) => readFraction(b) >= 1);
  const candidates = db.books.filter((b) => !b.companion && (b.status === 'reading' || b.status === 'paused'));
  const card = (b) => {
    const comp = b.companion, p = readFraction(b), chs = comp.chapters;
    let cur = chs.findIndex((c) => c.end > p + EPS); if (cur < 0) cur = chs.length - 1;
    const met = (comp.cast || []).filter((c) => c.at <= p + EPS);
    const who = comp.on !== false ? met.find((c) => c.id === comp.character) || met[0] : null;
    const recap = [...(comp.recaps || [])].reverse().find((x) => x.at <= p + EPS);
    const unit = comp.unit || 'chapter';
    return `<a class="cmp-tile" href="#/companion/${b.id}">
      <div class="cmp-bottle mini" style="--fill:${(p * 100).toFixed(1)}%"><div class="cmp-faint">${cover(b)}</div><div class="cmp-full">${cover(b)}</div></div>
      <div class="cmp-tile-text">
        <h3>${esc(b.title)}</h3><div class="muted small">${esc(b.author)}</div>
        <div class="cmp-tile-pct">${Math.round(p * 100)}%<span class="muted small"> · ${p >= 1 ? 'finished' : `${unit === 'part' ? 'part' : 'chapter'} ${cur + 1} of ${chs.length}${b.pages ? ` · ${Math.max(1, Math.round((chs[cur].end - p) * b.pages))} pages to the next update` : ''}`}</span></div>
        ${recap ? `<p class="cmp-tile-recap">${esc(recap.text.length > 170 ? recap.text.slice(0, 170).replace(/\s+\S*$/, '') + '…' : recap.text)}</p>` : '<p class="muted small">Your first recap arrives when you finish the first ' + unit + '.</p>'}
      </div>
      ${who ? `<div class="cmp-tile-face" title="${esc(who.name)}">${Comp.portraitSVG(who, p, { small: true })}</div>` : ''}
    </a>`;
  };
  return `<header class="page-head"><h1>Companion</h1></header>
    <p class="lede muted briefs-lede">A spoiler-proof companion for the novels you're reading: the book fills with colour as you go, with a character portrait, Previously on…, who's who and the book's colour story.</p>
    ${active.length ? `<div class="cmp-tiles">${active.map(card).join('')}</div>` : ''}
    ${candidates.length ? `<section class="section"><div class="section-head"><h2>${active.length ? 'Add a companion' : 'Start with a book you’re reading'}</h2></div>
      <div class="cmp-cands">${candidates.map((b) => `<a class="cmp-cand" href="#/companion/${b.id}">${cover(b, 'sm')}<span><b>${esc(b.title)}</b><span class="muted small">${esc(b.author)}${b.pages ? ` · ${Math.round(readFraction(b) * 100)}%` : ''}</span></span><span class="btn sm">Set up</span></a>`).join('')}</div></section>` : ''}
    ${!withComp.length && !candidates.length ? '<p class="empty">Mark a novel as “Reading” in your library, then set up its companion here.</p>' : ''}
    ${done.length ? `<section class="section"><div class="section-head"><h2>Finished</h2></div><div class="cmp-tiles">${done.map(card).join('')}</div></section>` : ''}`;
}

function viewCompanion(id) {
  if (!Comp) { import('./companion.js').then((m) => { Comp = m; render(); }); return '<p class="muted">Opening your companion…</p>'; }
  const b = getBook(id);
  if (!b) return '<a href="#/library" class="back">← Library</a><p class="empty">Book not found.</p>';
  const comp = b.companion;
  const p = readFraction(b);
  const pctTxt = `${Math.round(p * 100)}%`;
  const job = compJob.bookId === b.id ? compJob : {};
  const fileInput = `<input type="file" accept=".pdf,.epub,application/pdf,application/epub+zip" data-companion-file="${b.id}" hidden>`;
  const progressBtns = `<div class="row gap wrap cmp-actions"><button class="btn primary" data-action="timer-start" data-id="${b.id}">Start reading</button><button class="btn" data-action="log-session" data-id="${b.id}">Log pages</button></div>`;
  const bottle = `<div class="cmp-bottle" style="--fill:${(p * 100).toFixed(1)}%">
      <div class="cmp-faint">${cover(b, 'lg')}</div>
      <div class="cmp-full">${cover(b, 'lg')}</div>
      ${p > 0 && p < 1 ? '<svg class="cmp-surface" viewBox="0 0 400 12" preserveAspectRatio="none"><path class="cmp-wave" d="M0 6 q25 -6 50 0 t50 0 t50 0 t50 0 t50 0 t50 0 t50 0 t50 0" fill="none" stroke="rgba(255,255,255,.75)" stroke-width="2"/></svg>' : ''}
    </div>`;
  if (!comp) {
    return `<a href="#/book/${b.id}" class="back">← ${esc(b.title)}</a>
      <section class="cmp-head card">${bottle}
        <div class="grow"><span class="eyebrow">Companion</span><h1>${esc(b.title)}</h1><p class="author">${esc(b.author)}</p>
          <div class="cmp-pct">${pctTxt}${b.pages ? `<small> · page ${b.currentPage || 0} of ${b.pages}</small>` : ''}</div>
          ${progressBtns}</div></section>
      <section class="card section cmp-setup">
        <h2>Set up your companion</h2>
        <p>A companion for this novel that keeps you reading, without spoilers:</p>
        <ul class="club-points">
          <li>The book fills with colour as you read, and a character you choose comes into colour with it.</li>
          <li><b>Previously on…</b>, <b>Moments</b>, <b>Who's who</b> and a <b>web</b> of how the characters connect, written only from chapters you've finished.</li>
          <li><b>Next time on…</b>: the next chapter's title and first line, and the book's <b>colour story</b>, chapter by chapter.</li>
        </ul>
        <p class="muted small">Choose the book's file (PDF or EPUB without copy protection). It's read on this device. Gemini, with your key, only ever sees chapters you've already finished, so it can't spoil what comes next.</p>
        ${job.err ? `<p class="sync-err small">${esc(job.err)}</p>` : ''}
        <label class="btn primary">${job.busy ? 'Reading the book…' : 'Choose the book file'}${fileInput}</label>
        ${!hasAI() ? '<p class="muted small">You’ll also need your free Gemini key (Settings → AI assistant) for the recaps and portraits. The book filling up works without it.</p>' : ''}
      </section>`;
  }
  // keep up with the chapters you've finished; what's new is now seen
  setTimeout(() => catchUpCompanion(b), 0);
  if (!(comp.seenTo >= p)) setTimeout(() => { comp.seenTo = readFraction(b); save({ quiet: true }); }, 0);
  const chs = comp.chapters;
  let cur = chs.findIndex((c) => c.end > p + EPS); if (cur < 0) cur = chs.length - 1;
  const finished = chs.filter((c) => c.end <= p + EPS).length;
  const seg = (c) => Math.max(0, Math.min(p, c.end) - c.start);
  const stripe = chs.map((c) => (seg(c) > 0 ? `<i style="flex-grow:${seg(c).toFixed(4)};background:${Comp?.MOODS?.[c.mood] || (c.mood ? '#9fb7b9' : 'var(--rule-strong)')}" title="${esc(c.title)}${c.mood ? ' · ' + c.mood : ''}"></i>` : '')).join('') + (p < 1 ? `<i class="unread" style="flex-grow:${(1 - p).toFixed(4)}"></i>` : '');
  const met = (comp.cast || []).filter((c) => c.at <= p + EPS);
  const chosen = met.find((c) => c.id === comp.character) || met[0];
  const recap = [...(comp.recaps || [])].reverse().find((x) => x.at <= p + EPS);
  const threads = (comp.threads || []).filter((t) => t.at <= p + EPS);
  const open = threads.filter((t) => !(t.answeredAt != null && t.answeredAt <= p + EPS));
  const answered = threads.filter((t) => t.answeredAt != null && t.answeredAt <= p + EPS);
  const next = chs[cur + 1] && chs[cur].end > p + EPS ? chs[cur + 1] : chs.find((c) => c.start >= p + EPS);
  const moodsSeen = [...new Set(chs.filter((c) => seg(c) > 0 && c.mood).map((c) => c.mood))];
  const status = job.busy ? `<p class="cmp-status muted small">${job.wait ? `Waiting ${job.wait}s for Google’s free per-minute limit…` : `Catching up on what you've read (${comp.unit || 'chapter'} ${(comp.analysedTo || 0) + 1} of ${finished})…`}</p>`
    : job.missingText ? `<div class="deepen-card"><b>Your companion needs the book again</b><p class="muted small">The book's text isn't on this device. Choose the same file to carry on.</p><label class="btn primary">Choose the book file${fileInput}</label></div>`
    : job.err ? `<p class="sync-err small">${esc(job.err)}</p>`
    : !hasAI() ? '<p class="muted small">Add your free Gemini key (Settings → AI assistant) for recaps, who’s who and portraits.</p>' : '';
  const L = (c) => [...(c.roles || [])].reverse().find((x) => x.at <= p + EPS)?.text || '';
  const unit = comp.unit || 'chapter';
  const pagesPer = b.pages ? Math.max(5, Math.round(b.pages / chs.length)) : 15;
  return `
    <a href="#/companions" class="back">← Companions</a>
    <section class="cmp-head card">${bottle}
      <div class="grow">
        <span class="eyebrow">Companion · <a href="#/book/${b.id}">the book</a></span><h1>${esc(b.title)}</h1><p class="author">${esc(b.author)}</p>
        <div class="cmp-pct">${pctTxt}${b.pages ? `<small> · page ${b.currentPage || 0} of ${b.pages}</small>` : ''}</div>
        <div class="muted small">${p >= 1 ? 'Finished' : `${unit === 'part' ? 'Part' : 'Episode'} ${cur + 1} of ${chs.length}${unit === 'part' ? '' : `: ${esc(chs[cur].title)}`}${b.pages ? ` · ${Math.max(1, Math.round((chs[cur].end - p) * b.pages))} pages to the next update` : ''}`}</div>
        <div class="cmp-stripe" title="The book's colour story so far">${stripe}</div>
        ${progressBtns}
      </div>
    </section>
    ${status}

    <section class="card section">
      <div class="cmp-card-head"><h2>Your companion</h2><button class="cmp-switch" data-action="cmp-toggle" data-id="${b.id}" aria-pressed="${comp.on !== false}"><span class="track"></span>${comp.on !== false ? 'Portrait on' : 'Portrait off'}</button></div>
      ${comp.on === false ? '<p class="muted">The portrait is off. Turn it on to choose a character and watch them come into colour as you read.</p>'
        : !chosen ? `<p class="muted">${!hasAI() ? 'Add your Gemini key to meet the characters.' : job.busy ? 'Getting to know the characters you’ve met…' : `Finish the first ${unit} (about ${pagesPer} pages) to meet the characters. Then choose one to keep you company.`}</p>`
        : (() => {
          const lv = Comp.portraitLevel(chosen, p);
          return `<div class="cmp-companion">
            <div class="cmp-portrait">${Comp.portraitSVG(chosen, p)}</div>
            <div>
              <div class="cmp-stage">${Comp.stageName(lv)} · ${Math.round(lv * 100)}%</div>
              <h3 class="cmp-name">${esc(chosen.name)}</h3>
              <p class="muted">${esc(L(chosen))}</p>
              <div class="cmp-details">${(chosen.details || []).filter((x) => x.at <= p + EPS).map((x) => `<span>✓ ${esc(x.label)}</span>`).join('') || '<span class="locked">Details are drawn in as the story mentions them</span>'}</div>
              <div class="eyebrow" style="margin-top:1rem">Choose who keeps you company</div>
              <div class="cmp-pick">${met.map((c) => `<button data-action="cmp-pick" data-id="${b.id}" data-c="${esc(c.id)}" aria-pressed="${c.id === chosen.id}">${esc(c.name)}</button>`).join('')}</div>
            </div>
          </div>`;
        })()}
    </section>

    <section class="card section">
      <h2>Previously on…</h2>
      <p class="cmp-gate">Only what happens in the ${unit}s you've finished.</p>
      <p class="cmp-recap">${recap ? esc(recap.text) : finished ? 'Getting to know what you’ve read…' : `Finish the first ${unit} (about ${pagesPer} pages) to unlock the first recap.`}</p>
    </section>


    ${next && p < 1 ? `<section class="cmp-next"><span class="eyebrow">Next time on…</span><h3>${unit === 'part' ? 'The next part' : esc(next.title)}</h3>${next.opening ? `<p>“${esc(next.opening)}”</p>` : ''}<div class="small">Only its first line, the one you'd read on turning the page.</div></section>` : ''}

    ${momentsSection(b, comp, p)}

    <section class="card section">
      <h2>Who's who</h2>
      <p class="cmp-gate">${plural(met.length, 'character')} met so far</p>
      ${met.length ? `<div class="cmp-cast">${met.map((c) => `<div class="cmp-who"><div class="face">${Comp.portraitSVG(c, p, { small: true })}</div><div>
        <h3>${esc(c.name)}</h3><p>${esc(L(c))}</p>
        <div class="links">${(c.links || []).filter((x) => x.at <= p + EPS).map((x) => `<span>${esc(x.text)}</span>`).join('')}</div></div></div>`).join('')}</div>`
        : '<p class="muted">Characters appear here as you meet them.</p>'}
    </section>

    ${webSection(b, comp, p, chosen)}

    <section class="card section">
      <h2>The book's colour story</h2>
      <p class="cmp-gate">Each ${unit} you read adds its mood. Finish the book for its whole journey in colour.</p>
      <div class="cmp-story">${stripe}</div>
      <div class="cmp-moods">${moodsSeen.map((m) => `<span><b style="background:${Comp?.MOODS?.[m] || '#999'}"></b>${esc(m)}</span>`).join('') || `<span class="muted">The first colour arrives when you finish a ${unit}.</span>`}</div>
    </section>
    <p class="muted small cmp-foot">Gemini has read ${comp.analysedTo ? `up to the end of ${unit} ${comp.analysedTo} (the last one you've finished)` : 'nothing yet'}. Made from ${esc(comp.file || 'your copy')}. <button class="link-btn small danger" data-action="cmp-reset" data-id="${b.id}">Remove the companion</button></p>`;
}

// ============ READING TIMER ============
// The timer is stored as timestamps, so it keeps counting if you close the app or lock your phone.
function timerMs() {
  const t = db.timer;
  if (!t) return 0;
  return t.elapsed + (t.startedAt ? Date.now() - t.startedAt : 0);
}
function fmtClock(ms) {
  const s = Math.floor(ms / 1000), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const z = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${z(m)}:${z(sec)}` : `${z(m)}:${z(sec)}`;
}
function tickTimer() {
  const t = db.timer;
  focusTick();
  const clock = t ? fmtClock(timerMs()) : '';
  $$('.timer-clock').forEach((el) => { el.textContent = clock; });
  const f = t?.focus;
  if (f) {
    const left = focusLeft();
    $$('.focus-left').forEach((el) => { el.textContent = fmtClock(Math.max(0, left)); });
    $$('.focus-bar span').forEach((el) => { el.style.width = `${Math.min(100, 100 - (left / (f.work * 60000)) * 100)}%`; });
  }
  document.title = f?.phase === 'break' ? `Break ${fmtClock(Math.max(0, focusLeft()))} · Bibliophile`
    : t && t.startedAt ? `${clock} · ${getBook(t.bookId)?.title || 'Reading'}` : 'Bibliophile';
}

// ============ FOCUS BLOCKS (Pomodoro) ============
// Read for a set time, a bell rings, take a short break (every few blocks a longer one).
// Break time is never counted as reading: the reading clock is stopped during breaks.
const FOCUS_PRESETS = { '25/5': { work: 25, brk: 5 }, '50/10': { work: 50, brk: 10 }, '90/15': { work: 90, brk: 15 } };
const focusCfg = () => ({ on: false, work: 25, brk: 5, longBrk: 15, every: 4, auto: true, ...(db.settings.focus || {}) });
function newFocus() { const c = focusCfg(); return { work: c.work, brk: c.brk, longBrk: c.longBrk, every: c.every, auto: c.auto, round: 1, phase: 'read', blockStart: timerMs() }; }
// Time left in the current reading block, or in the break.
function focusLeft() {
  const f = db.timer?.focus;
  if (!f) return 0;
  if (f.phase === 'break') return f.breakEndsAt - Date.now();
  if (f.phase === 'breakover') return 0;
  return f.work * 60000 - (timerMs() - f.blockStart);
}
function notify(title, body) {
  try { navigator.vibrate?.([180, 90, 180]); } catch {}
  if (document.hidden && 'Notification' in window && Notification.permission === 'granted') {
    try { new Notification(title, { body, icon: 'icons/icon-192.png', silent: true, tag: 'bibliophile-focus' }); } catch {}
  }
}
function focusTick() {
  const t = db.timer, f = t?.focus;
  if (!f) return;
  if (f.phase === 'read' && t.startedAt && focusLeft() <= 0) {
    // Block finished. If the phone was locked past the bell, only count the block itself as reading.
    const over = -focusLeft();
    t.elapsed += Date.now() - t.startedAt - over; t.startedAt = null;
    const long = f.round % f.every === 0;
    f.breakLen = long ? f.longBrk : f.brk;
    f.phase = 'break'; f.breakEndsAt = Date.now() - over + f.breakLen * 60000;
    save({ quiet: true });
    Sound.onTimerPause(); Sound.bell(3);
    notify('Time for a break', `${f.breakLen}-minute ${long ? 'long ' : ''}break — stretch, look away, have some water.`);
    render();
  } else if (f.phase === 'break' && focusLeft() <= 0) {
    Sound.bell(1, 0);
    notify('Break’s over', f.auto ? 'Back to your book.' : 'Start your next block when you’re ready.');
    if (f.auto) startNextBlock();                       // counts the next block
    else { f.round += 1; f.phase = 'breakover'; save({ quiet: true }); render(); }
  }
}
function startNextBlock() {
  const t = db.timer, f = t?.focus;
  if (!f) return;
  if (f.phase === 'break') f.round += 1;      // leaving a break (on time or skipped) starts the next block
  f.phase = 'read'; delete f.breakEndsAt;
  if (!t.startedAt) t.startedAt = Date.now();
  f.blockStart = timerMs();
  save({ quiet: true });
  Sound.onTimerResume();
  render();
}
function focusPanel(t) {
  const c = focusCfg(), f = t?.focus;
  const on = f ? true : c.on;
  const preset = Object.entries(FOCUS_PRESETS).find(([, v]) => v.work === c.work && v.brk === c.brk)?.[0];
  return `
    <section class="focus-card ${on ? 'on' : ''}">
      <div class="focus-head">
        <label class="switch"><input type="checkbox" data-focus="toggle" ${on ? 'checked' : ''}><span></span></label>
        <div><b>Focus blocks</b><small>${on ? `${c.work} min reading · ${c.brk} min breaks · ${c.longBrk} min every ${c.every}` : 'Read in blocks with a bell for short breaks'}</small></div>
      </div>
      ${on ? `
      <div class="chips focus-presets">${Object.keys(FOCUS_PRESETS).map((k) => `<button class="chip sm ${preset === k ? 'on' : ''}" data-action="focus-preset" data-v="${k}">${k.replace('/', ' / ')}</button>`).join('')}
        <button class="chip sm ${preset ? '' : 'on'}" data-action="focus-custom">Custom</button></div>
      ${!preset || ui.focusCustom ? `<div class="focus-custom">
        <label>Read <input type="number" min="5" max="180" data-focus="work" value="${c.work}"> min</label>
        <label>Break <input type="number" min="1" max="60" data-focus="brk" value="${c.brk}"> min</label>
        <label>Long break <input type="number" min="1" max="90" data-focus="longBrk" value="${c.longBrk}"> min every <input type="number" min="2" max="10" data-focus="every" value="${c.every}"> blocks</label>
      </div>` : ''}
      <label class="focus-auto"><input type="checkbox" data-focus="auto" ${c.auto ? 'checked' : ''}> Start the next block by itself after a break</label>` : ''}
    </section>`;
}

function renderTimerBar(route) {
  const bar = $('#timer-bar');
  const t = db.timer;
  const book = t && getBook(t.bookId);
  if (!book || route === 'timer') { bar.hidden = true; return; }
  bar.hidden = false;
  bar.innerHTML = `
    <a href="#/timer" class="tb-main"><span class="tb-dot ${t.startedAt ? 'live' : ''}"></span><span class="tb-title">${t.focus?.phase === 'break' ? 'Break' : esc(book.title)}</span><span class="${t.focus?.phase === 'break' ? 'focus-left' : 'timer-clock'}">${t.focus?.phase === 'break' ? fmtClock(Math.max(0, focusLeft())) : fmtClock(timerMs())}</span></a>
    ${t.focus && t.focus.phase !== 'read' ? '<button class="link-btn" data-action="focus-skip">Keep reading</button>'
      : t.startedAt ? '<button class="link-btn" data-action="timer-pause">Pause</button>' : '<button class="link-btn" data-action="timer-resume">Resume</button>'}
    <button class="link-btn" data-action="timer-stop">Done</button>`;
}

// ============ CHOOSE A COVER ============
function coverPicker(book) {
  if (!book) return;
  const search = encodeURIComponent(`${book.title} ${book.author || ''} book cover`);
  openModal(`
    <h2>Choose a cover</h2>
    <p class="muted small">${esc(book.title)}${book.author ? ` — ${esc(book.author)}` : ''}. Pick one and it's saved in this app, so it works offline.</p>
    <div class="cp-actions">
      <button type="button" class="btn sm" data-action="cp-auto" data-id="${esc(book.id)}">Look for it automatically</button>
      <a class="btn sm ghost" target="_blank" rel="noopener" href="https://www.google.com/search?tbm=isch&q=${search}">Search Google Images ↗</a>
    </div>
    <h3 class="cp-h">Editions on Open Library</h3>
    <div class="cp-grid" id="cp-ol"><p class="muted small">Looking…</p></div>
    <h3 class="cp-h">Google Books</h3>
    <div class="cp-grid" id="cp-gb"><p class="muted small">Looking…</p></div>
    <form class="cp-url" data-form="cover-url">
      <input type="hidden" name="id" value="${esc(book.id)}">
      <label>Or paste a picture's address <input name="url" type="url" placeholder="https://…" required></label>
      <button class="btn sm">Use this picture</button>
    </form>
    <label class="cp-up">Or upload a photo of your copy
      <input type="file" accept="image/*" data-cover-upload="${esc(book.id)}">
    </label>`, (root) => {
    const tile = (url, thumb, label) => `<button type="button" class="cp-opt" data-action="cp-pick" data-id="${esc(book.id)}" data-url="${esc(url)}" title="${esc(label)}">
      <img src="${esc(thumb)}" alt="" loading="lazy" onerror="this.closest('.cp-opt').remove()"><small>${esc(label || 'Cover')}</small></button>`;
    const olBox = $('#cp-ol', root), gbBox = $('#cp-gb', root);
    editionCovers(book).then((list) => {
      olBox.innerHTML = list.length ? list.map((c) => tile(c.large, c.thumb, c.label)).join('') : '<p class="muted small">No other editions found on Open Library.</p>';
    });
    googleCoverOptions(book).then((list) => {
      gbBox.innerHTML = list.length ? list.map((c) => tile(c.url, c.url, c.label)).join('') : '<p class="muted small">Nothing on Google Books for this title.</p>';
    });
  });
}

async function saveChosenCover(book, url) {
  if (!book || !url) return;
  toast('Saving the cover…');
  try {
    await coverFromUrl(book, url);
    closeModal();
    toast('Cover saved');
  } catch {
    toast('That picture couldn’t be used — try another');
  }
}

function viewTimer() {
  const t = db.timer;
  const book = t && getBook(t.bookId);
  if (!book) {
    const reading = db.books.filter((b) => b.status === 'reading');
    const others = db.books.filter((b) => b.status !== 'reading' && b.status !== 'finished').sort((a, b) => a.title.localeCompare(b.title));
    return `
      <header class="page-head"><h1>Reading room</h1></header>
      <p class="lede-sm">Start a timer when you sit down to read. It keeps running if you lock your phone or close the app, and logs the session when you're done.</p>
      ${reading.length ? `<div class="pick-grid">${reading.map((b) => `
        <button class="pick" data-action="timer-start" data-id="${b.id}">${cover(b, 'md')}<span><b>${esc(b.title)}</b><span class="byline">${esc(b.author)}</span><span class="eyebrow">Begin reading →</span></span></button>`).join('')}</div>`
        : '<p class="muted">Nothing marked as currently reading.</p>'}
      ${others.length ? `<p class="small muted">Or start something else:
        <select data-timer-pick class="pick-select">
          <option value="">Choose a book…</option>${others.map((b) => `<option value="${b.id}">${esc(b.title)}</option>`).join('')}
        </select></p>` : ''}
      ${focusPanel(null)}`;
  }
  const running = !!t.startedAt;
  const f = t.focus;
  if (f && (f.phase === 'break' || f.phase === 'breakover')) {
    const over = f.phase === 'breakover';
    return `
    <section class="reading-room on-break">
      <div class="eyebrow center">${over ? 'Break’s over' : `${f.breakLen >= f.longBrk && f.round % f.every === 0 ? 'Long break' : 'Break'} · after block ${f.round}`}</div>
      <div class="break-ring">${cover(book, 'md')}</div>
      <h1>${over ? 'Ready when you are' : 'Rest your eyes'}</h1>
      <p class="byline">${over ? `${esc(book.title)} is waiting.` : 'Stand up, stretch, look at something far away, have some water.'}</p>
      ${over ? '' : `<div class="focus-clock big focus-left">${fmtClock(Math.max(0, focusLeft()))}</div>`}
      <p class="muted small">Read so far: <span class="timer-clock">${fmtClock(timerMs())}</span> · breaks aren’t counted</p>
      <div class="row gap center wrap">
        <button class="btn primary" data-action="focus-skip">${over ? 'Start reading' : 'Skip break — keep reading'}</button>
        <button class="btn" data-action="timer-stop">Finish &amp; log</button>
      </div>
    </section>${focusPanel(t)}`;
  }
  return `
    <section class="reading-room">
      <div class="eyebrow center">${running ? (f ? `Now reading · block ${f.round}` : 'Now reading') : 'Paused'}</div>
      <a href="#/book/${book.id}">${cover(book, 'lg')}</a>
      <h1>${esc(book.title)}</h1>
      <p class="byline">${esc(book.author)}${book.pages ? ` · from p. ${book.currentPage || 0}` : ''}</p>
      <div class="timer-clock big ${running ? '' : 'paused'}">${fmtClock(timerMs())}</div>
      ${f ? `<div class="focus-status"><div class="focus-bar"><span style="width:${Math.min(100, 100 - (focusLeft() / (f.work * 60000)) * 100)}%"></span></div>
        <p class="muted small"><span class="focus-left">${fmtClock(Math.max(0, focusLeft()))}</span> until a ${f.round % f.every === 0 ? f.longBrk : f.brk}-minute ${f.round % f.every === 0 ? 'long ' : ''}break</p></div>` : ''}
      <div class="row gap center wrap">
        ${running ? '<button class="btn" data-action="timer-pause">Pause</button>' : '<button class="btn" data-action="timer-resume">Resume</button>'}
        <button class="btn primary" data-action="timer-stop">Finish &amp; log</button>
      </div>
      <div class="row center gap room-links">
        <button class="link-btn" data-action="add-item" data-book="${book.id}">Save a passage</button>
        <button class="link-btn" data-action="timer-discard">Discard</button>
      </div>
    </section>${focusPanel(t)}`;
}

// Focus settings: remembered for next time, and applied to the session that's running.
function focusSetting(el) {
  const c = focusCfg();
  const k = el.dataset.focus;
  if (k === 'toggle') {
    c.on = el.checked;
    if (c.on && 'Notification' in window && Notification.permission === 'default') Notification.requestPermission().catch(() => {});
    const t = db.timer;
    if (t) {
      if (c.on && !t.focus) { t.focus = newFocus(); if (!t.startedAt) { t.startedAt = Date.now(); t.focus.blockStart = timerMs(); } }
      if (!c.on && t.focus) { const wasBreak = t.focus.phase !== 'read'; delete t.focus; if (wasBreak) { t.startedAt = Date.now(); Sound.onTimerResume(); } }
    }
  } else if (k === 'auto') c.auto = el.checked;
  else {
    const n = Math.round(Number(el.value));
    const lim = { work: [5, 180], brk: [1, 60], longBrk: [1, 90], every: [2, 10] }[k];
    if (!n || !lim) return;
    c[k] = Math.min(lim[1], Math.max(lim[0], n));
  }
  db.settings.focus = c;
  if (db.timer?.focus && k !== 'toggle') { const f = db.timer.focus; f.work = c.work; f.brk = c.brk; f.longBrk = c.longBrk; f.every = c.every; f.auto = c.auto; }
  save();
}

// ============ VOICE DICTATION ============
// Uses the browser's built-in speech recognition (Chrome, Edge, Safari, Android). Free, no key needed.
const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
let rec = null;
function micButton(target, label = 'Dictate', mode = 'note') {
  if (!SpeechRec) return '';
  return `<button type="button" class="link-btn mic" data-action="dictate" data-target="${target}" data-mode="${mode}"><span class="mic-dot"></span>${label}</button>`;
}
const joinText = (before, added) => before + (before && !/\s$/.test(before) ? ' ' : '') + added;
let lastTidy = null; // so "Undo" can put back exactly what was said

function toggleDictation(btn) {
  if (rec) { rec.stop(); return; }
  const scope = btn.closest('dialog') || document;
  let target = $(btn.dataset.target, scope);
  if (!target) return;
  // The page can redraw while you speak (e.g. a cover finishing downloading): always write into the live box.
  const liveBox = () => (target.isConnected ? target : (target = $(btn.dataset.target, btn.closest('dialog') || document) || target));
  const status = btn.parentElement.querySelector('.interim');
  const label = btn.innerHTML;
  const before = target.value;   // what was already in the box
  let spoken = '';               // only what's said this time gets tidied
  rec = new SpeechRec();
  rec.lang = navigator.language || 'en-US';
  rec.continuous = true;
  rec.interimResults = true;
  rec.onresult = (ev) => {
    let live = '';
    for (let i = ev.resultIndex; i < ev.results.length; i++) {
      const r = ev.results[i];
      if (r.isFinal) {
        spoken = joinText(spoken, r[0].transcript.trim());
        liveBox().value = joinText(before, spoken);
        target.dispatchEvent(new Event('input', { bubbles: true })); // keeps the draft current
      }
      else live += r[0].transcript;
    }
    if (status) status.textContent = live;
  };
  rec.onerror = (ev) => { if (ev.error === 'not-allowed') toast('Microphone permission was blocked'); };
  rec.onend = () => {
    rec = null; btn.classList.remove('on'); btn.innerHTML = label;
    if (status) status.textContent = '';
    liveBox().dispatchEvent(new Event('input', { bubbles: true }));
    const liveStatus = status?.isConnected ? status : target.closest('form, .review-box')?.querySelector('.interim') || status;
    if (spoken.trim() && db.settings.autoTidy !== false) tidyAfterDictation(target, before, spoken, btn.dataset.mode || 'note', liveStatus);
  };
  rec.start();
  btn.classList.add('on');
  btn.innerHTML = '<span class="mic-dot"></span>Listening… tap to stop';
}

async function tidyAfterDictation(target, before, spoken, mode, status) {
  const targetId = target.id, targetName = target.name;
  const form = target.closest('form');
  const bookId = form?.bookId?.value || target.dataset.book || '';
  const bookTitle = getBook(bookId)?.title || '';
  if (status) status.textContent = mode === 'passage' ? 'Adding punctuation…' : 'Tidying…';
  const { text, via, reason } = await tidyDictation(spoken, mode, bookTitle);
  // If the page was redrawn meanwhile, the box is a new element — find it again.
  if (!target.isConnected) target = (targetId && document.getElementById(targetId)) || (targetName && $(`dialog [name="${targetName}"]`)) || target;
  if (status && !status.isConnected) status = target.closest('form, .review-box')?.querySelector('.interim') || null;
  // If you kept typing meanwhile, don't overwrite anything.
  if (target.value !== joinText(before, spoken) || !text) { if (status) status.textContent = ''; return; }
  target.value = joinText(before, text);
  target.dispatchEvent(new Event('input', { bubbles: true }));
  if (target.tagName === 'TEXTAREA') target.rows = Math.min(12, Math.max(target.rows, target.value.split('\n').length + 1, Math.ceil(target.value.length / 70) + 1));
  lastTidy = { target, before, spoken, text };
  const how = via === 'ai' ? 'Tidied with AI' : via === 'device' ? 'Tidied on this device' : mode === 'passage' ? 'Punctuation added' : 'Basic tidy';
  if (status) status.innerHTML = `<span class="tidy-done">✓ ${how}</span> <button type="button" class="link-btn" data-action="undo-tidy">Undo</button>${reason && via !== 'ai' ? ` <span class="ai-why" title="${esc(reason)}">· AI not used: ${esc(reason.split(/(?<=\.)\s/)[0])}</span>` : ''}${via === 'basic' && !hasAI() && mode !== 'passage' && !target.closest('dialog') ? ' <a href="#/settings" class="small">Better tidying →</a>' : ''}`;
}

// ============ TIDY A REVIEW ============
async function tidyFlow(book, btn) {
  const original = $('#review-text').value.trim();
  if (!original) { toast('Write or speak a review first'); return; }
  let tidied, viaAI = hasAI();
  if (viaAI) {
    const label = btn.textContent;
    btn.disabled = true; btn.textContent = 'Tidying…';
    try { tidied = await tidyReview(original, book); }
    catch (err) { toast(`${err.message} — did a basic tidy instead`); viaAI = false; }
    btn.disabled = false; btn.textContent = label;
  }
  if (!tidied) tidied = tidyLocally(original);
  openModal(`
    <h2>Tidied review</h2>
    <p class="muted small">${viaAI ? 'Edited by AI from your words. Change anything before using it.' : 'Basic clean-up: filler words removed, sentences capitalised. Add a free AI key in Settings for a proper edit.'}</p>
    <div class="compare">
      <div><div class="eyebrow">Your words</div><div class="compare-orig">${nl2br(original)}</div></div>
      <div><div class="eyebrow">Tidied</div><textarea id="tidied" rows="10">${esc(tidied)}</textarea></div>
    </div>
    <div class="row gap end">
      <button class="btn ghost" data-action="close">Keep mine</button>
      <button class="btn primary" id="use-tidied">Use tidied version</button>
    </div>`, (root) => {
    $('#use-tidied', root).onclick = () => {
      book.review = $('#tidied', root).value.trim();
      book.reviewUpdatedAt = new Date().toISOString();
      setReviewDraft(book.id, null);
      closeModal(); save(); toast('Review updated');
    };
  });
}

// ============ CAPTION / REEL SCRIPT ============
function socialModal(book) {
  const quotes = itemsForBook(book.id).filter((i) => i.kind !== 'word').length;
  const drafts = { caption: captionTemplate(book), reel: reelTemplate(book) };
  let tab = 'caption';
  openModal(`
    <h2>Create a post</h2>
    <p class="muted small">From ${plural(quotes, 'saved passage')}${book.review ? ', your review' : ''}${book.rating ? ' and your rating' : ''}. ${quotes ? '' : 'Save a few quotes first for a better result.'}</p>
    <div class="chips social-tabs">
      <button class="chip on" data-tab="caption">Caption</button>
      <button class="chip" data-tab="reel">Reel script</button>
    </div>
    <textarea id="social-text" rows="14"></textarea>
    <div class="row gap between wrap">
      ${hasAI() ? '<button class="btn" id="social-ai">✦ Write with AI</button>' : '<span class="muted small">Templates are free and offline. <a href="#/settings" data-action="close">Add an AI key</a> for richer drafts.</span>'}
      <div class="row gap">
        <button class="btn ghost" id="social-reset">Reset</button>
        <button class="btn primary" id="social-copy">Copy</button>
      </div>
    </div>`, (root) => {
    const ta = $('#social-text', root);
    const show = () => { ta.value = drafts[tab]; };
    show();
    ta.addEventListener('input', () => { drafts[tab] = ta.value; });
    $$('[data-tab]', root).forEach((b) => b.addEventListener('click', () => {
      tab = b.dataset.tab;
      $$('[data-tab]', root).forEach((x) => x.classList.toggle('on', x === b));
      show();
    }));
    $('#social-reset', root).onclick = () => { drafts[tab] = tab === 'caption' ? captionTemplate(book) : reelTemplate(book); show(); };
    $('#social-copy', root).onclick = async () => { await navigator.clipboard?.writeText(ta.value).catch(() => {}); toast('Copied — paste it into Instagram, TikTok or Threads'); };
    const ai = $('#social-ai', root);
    if (ai) ai.onclick = async () => {
      ai.disabled = true; ai.textContent = 'Writing…';
      try { drafts[tab] = await (tab === 'caption' ? aiCaption(book) : aiReel(book)); show(); }
      catch (err) { alert('AI request failed: ' + err.message); }
      ai.disabled = false; ai.textContent = '✦ Write with AI';
    };
  });
}

// ============ YEAR IN BOOKS IMAGE ============
async function yearModal() {
  const years = yearsWithReading();
  let year = years[0], theme = db.settings.theme === 'dark' ? 'night' : 'ivory', blob = null;
  const names = { ivory: 'Soft Ivory', night: 'Night Reading', oxblood: 'Oxblood' };
  openModal(`
    <h2>Your year in books</h2>
    <div class="row gap wrap between center-v year-controls">
      <select id="yc-year">${years.map((y) => `<option>${y}</option>`).join('')}</select>
      <div class="chips">${YEAR_THEMES.map((t) => `<button class="chip ${t === theme ? 'on' : ''}" data-yt="${t}">${names[t]}</button>`).join('')}</div>
    </div>
    <div class="year-preview"><p class="muted">Composing…</p></div>
    <div class="row gap end">
      ${navigator.canShare ? '<button class="btn" id="yc-share">Share…</button>' : ''}
      <button class="btn primary" id="yc-dl">Download</button>
    </div>`, (root) => {
    const preview = $('.year-preview', root);
    const draw = async () => {
      preview.innerHTML = '<p class="muted">Composing…</p>';
      blob = await yearCard(year, theme);
      preview.innerHTML = `<img src="${URL.createObjectURL(blob)}" alt="My ${year} in books">`;
    };
    $('#yc-year', root).onchange = (e) => { year = e.target.value; draw(); };
    $$('[data-yt]', root).forEach((b) => b.addEventListener('click', () => {
      theme = b.dataset.yt; $$('[data-yt]', root).forEach((x) => x.classList.toggle('on', x === b)); draw();
    }));
    $('#yc-dl', root).onclick = () => blob && download(`my-${year}-in-books.png`, blob);
    const sh = $('#yc-share', root);
    if (sh) sh.onclick = async () => {
      if (!blob) return;
      const file = new File([blob], `my-${year}-in-books.png`, { type: 'image/png' });
      try { if (navigator.canShare({ files: [file] })) await navigator.share({ files: [file], title: `My ${year} in books` }); else download(file.name, blob); } catch {}
    };
    draw();
  });
}

// ============ FOR YOU (recommendations) ============
// Everything is worked out on this device from your own library; the only thing sent anywhere is
// book searches to Open Library. No AI, no key, no limits.
Object.assign(ui, { recFilter: 'all', recData: null, recLoading: false, recProgress: '', recError: '', recAsk: {}, recRemoved: {}, recAdded: {}, recOpen: new Set() });

function startRecs(force = false) {
  if (ui.recLoading) return;
  ui.recLoading = true; ui.recError = ''; ui.recProgress = 'Starting…';
  if (force) ui.recData = null;
  if (location.hash.startsWith('#/foryou')) render();
  Recs.buildRecommendations((msg) => {
    ui.recProgress = msg;
    const el = $('.rec-progress'); if (el) el.textContent = msg;
  }).then((d) => { ui.recData = d; ui.recRemoved = {}; ui.recAsk = {}; })
    .catch((e) => { ui.recError = e.message || 'Something went wrong'; })
    .finally(() => { ui.recLoading = false; if (location.hash.startsWith('#/foryou') || location.hash === '#/' || location.hash === '') render(); });
}
const recCard = (key) => { for (const s of ui.recData?.sections || []) { const c = s.items.find((x) => x.key === key); if (c) return c; } return null; };
const recCover = (c) => {
  const byId = c.cover ? `https://covers.openlibrary.org/b/id/${c.cover}-M.jpg` : '';
  const english = c.enIsbn ? `https://covers.openlibrary.org/b/isbn/${c.enIsbn}-M.jpg?default=false` : '';
  return { id: 'rec:' + c.key, title: c.title, author: c.author, cover: english || byId, coverAlt: english && byId ? [byId] : [] };
};
const recFilterOk = (c) => ui.recFilter === 'all' || (ui.recFilter === 'fiction' && c.fiction) || (ui.recFilter === 'nonfiction' && !c.fiction) || (ui.recFilter === 'short' && c.pages && c.pages < 300);

function viewForYou() {
  if (!ui.recData) ui.recData = Recs.cached();
  const data = ui.recData;
  if (!ui.recLoading && !ui.recError && Recs.isStale(data)) setTimeout(() => startRecs(), 0);
  const head = `
    <header class="page-head">
      <div>
        <div class="eyebrow">Picked for you</div>
        <h1>Recommendations</h1>
      </div>
      <button class="btn" data-action="rec-refresh" ${ui.recLoading ? 'disabled' : ''}>${ui.recLoading ? 'Updating…' : 'Refresh'}</button>
    </header>
    <p class="lede-sm">Picked from your ratings, what you finished or abandoned, and the themes in your reviews and notes — matched against how books are described and shelved by other readers on Open Library. It's free and works it out on this device; the more you rate and write, the better it gets.</p>`;
  if (!db.books.length) return head + `<p class="empty">Add and rate a few books you've read — recommendations start from what you love.</p>`;
  if (ui.recError && !data) return head + `<p class="empty">Couldn't reach Open Library (${esc(ui.recError)}). <a href="#" data-action="rec-refresh">Try again</a></p>`;
  if (!data || (ui.recLoading && !data.sections?.length)) {
    return head + `<div class="rec-loading"><div class="ornament">❦</div><p class="rec-progress">${esc(ui.recProgress || 'Reading your library…')}</p><p class="muted small">The first time takes a little longer — it looks up the subjects of each of your books once.</p></div>`;
  }
  if (!data.sections.length) {
    return head + `<p class="empty">${data.ratedCount < 2 ? 'Rate a few books you’ve finished — especially ones you loved — and come back.' : 'No good matches yet. Try rating a few more books or writing a line or two of review.'}</p>`;
  }
  const filters = { all: 'All', fiction: 'Fiction', nonfiction: 'Non-fiction', short: 'Under 300 pages' };
  return head + `
    <div class="chips rec-filters">${Object.entries(filters).map(([k, v]) => `<button class="chip ${ui.recFilter === k ? 'on' : ''}" data-action="rec-filter" data-value="${k}">${v}</button>`).join('')}</div>
    ${ui.recLoading ? `<p class="muted small rec-progress">${esc(ui.recProgress)}</p>` : ''}
    ${data.sections.map((s) => {
      const items = s.items.filter(recFilterOk);
      if (!items.length) return '';
      return `<section class="section rec-section">
        <div class="section-head"><h2>${esc(s.title)}</h2></div>
        <div class="rec-grid">${items.map(recCardHTML).join('')}</div>
      </section>`;
    }).join('')}
    <p class="muted small rec-foot">Updated ${new Date(data.at).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })} · refreshes daily and whenever your library changes · book data from <a href="https://openlibrary.org" target="_blank" rel="noopener">Open Library</a></p>`;
}

function recCardHTML(c) {
  const removed = ui.recRemoved[c.key];
  if (removed) {
    return `<article class="rec-card removed"><p>Removed <i>${esc(c.title)}</i>${removed === 'genre' || removed === 'similar' ? ' — you’ll see fewer like it' : removed === 'long' ? ' — you’ll see fewer long books' : ''}.</p><button class="link-btn" data-action="rec-undo" data-key="${esc(c.key)}">Undo</button></article>`;
  }
  const added = ui.recAdded[c.key];
  const book = added && getBook(added.id);
  const meta = [c.year, c.pages ? `${c.pages} pages` : ''].filter(Boolean).join(' · ');
  let actions;
  if (book && added.status === 'want') actions = `<p class="rec-state">✓ On your Want to read shelf · <a href="#/book/${book.id}">Open</a></p>`;
  else if (book) actions = `<div class="rec-state">Added to your library. How was it? ${stars(book.rating, book.id)}</div>`;
  else if (ui.recAsk[c.key]) {
    actions = `<div class="rec-why-not"><span class="muted small">What’s off?</span>
      ${[['genre', 'Not my kind of book'], ['similar', 'Read enough like it'], ['long', 'Too long'], ['meh', 'Just not interested']].map(([k, v]) => `<button class="chip sm" data-action="rec-dismiss" data-key="${esc(c.key)}" data-reason="${k}">${v}</button>`).join('')}
      <button class="link-btn" data-action="rec-cancel" data-key="${esc(c.key)}">Cancel</button></div>`;
  } else {
    actions = `<div class="rec-actions">
      <button class="btn sm primary" data-action="rec-want" data-key="${esc(c.key)}">Want to read</button>
      <button class="btn sm" data-action="rec-read" data-key="${esc(c.key)}">Already read</button>
      <button class="link-btn" data-action="rec-no" data-key="${esc(c.key)}">Not for me</button></div>`;
  }
  return `<article class="rec-card">
    <a href="https://openlibrary.org${esc(c.key)}" target="_blank" rel="noopener" class="rec-cover">${cover(recCover(c), 'md')}</a>
    <div class="rec-body">
      <h3>${esc(c.title)}</h3>
      <p class="byline">${esc(c.author)}${meta ? ` <span class="muted small">· ${meta}</span>` : ''}</p>
      <p class="rec-reason">${esc(c.reason)}</p>
      ${c.readers ? `<p class="muted small rec-readers">${esc(c.readers)}</p>` : ''}
      ${(() => { const open = ui.recOpen.has(c.key); const d = Recs.describedAlready(c.key); return `<details class="rec-about" data-key="${esc(c.key)}" ${open ? 'open' : ''} ${d != null ? 'data-loaded="1"' : ''}><summary>About this book</summary><div class="rec-desc muted">${d == null ? 'Loading…' : d ? nl2br(d.length > 900 ? d.slice(0, 900).replace(/\s+\S*$/, '') + '…' : d) : 'No description on Open Library.'}</div>`; })()}${c.tags?.length ? `<p class="rec-tags">${c.tags.map((t) => `<span class="tag">${esc(t)}</span>`).join(' ')}</p>` : ''}</details>
      ${actions}
    </div>
  </article>`;
}

function homePicks() {
  const data = ui.recData || Recs.cached();
  const first = data?.sections?.[0];
  if (!first?.items?.length) return '';
  const picks = first.items.filter((c) => !ui.recRemoved[c.key] && !ui.recAdded[c.key]).slice(0, 5);
  if (!picks.length) return '';
  return `<section class="section">
    <div class="section-head"><h2>Recommended for you</h2><a href="#/foryou" class="more">All recommendations →</a></div>
    <div class="pick-row">${picks.map((c) => `<a href="#/foryou" class="pick-mini" title="${esc(c.reason)}">${cover(recCover(c))}<span class="shelf-title">${esc(c.title)}</span><span class="muted small">${esc(c.author)}</span></a>`).join('')}</div>
  </section>`;
}

// Load a book's description the first time its "About this book" is opened.
document.addEventListener('toggle', async (e) => {
  const d = e.target;
  if (!d.matches?.('.rec-about')) return;
  d.open ? ui.recOpen.add(d.dataset.key) : ui.recOpen.delete(d.dataset.key);
  if (!d.open || d.dataset.loaded) return;
  d.dataset.loaded = '1';
  const text = await Recs.describe(d.dataset.key);
  const box = (d.isConnected ? d : document.querySelector(`.rec-about[data-key="${CSS.escape(d.dataset.key)}"]`))?.querySelector('.rec-desc');
  if (box) box.innerHTML = text ? nl2br(text.length > 900 ? text.slice(0, 900).replace(/\s+\S*$/, '') + '…' : text) : 'No description on Open Library.';
}, true);

// ============ FORMS ============

function bookForm(book = {}, opts = {}) {
  const isNew = !book.id;
  openModal(`
    <h2>${isNew ? 'Add a book' : 'Edit book'}</h2>
    ${isNew ? `
      <div class="lookup">
        <input type="search" id="ol-q" placeholder="Search by title, author or ISBN to auto-fill…" autofocus>
        <div id="ol-results" class="ol-results"></div>
      </div>` : ''}
    <form class="form" data-form="book">
      <input type="hidden" name="id" value="${esc(book.id || '')}">
      <div class="row gap">
        <div id="form-cover">${cover({ id: book.id, title: book.title || '', author: book.author || '', cover: book.cover }, 'sm')}</div>
        <div class="grow col gap-sm">
          <label>Title <input name="title" required value="${esc(book.title || '')}" ${isNew ? '' : 'autofocus'}></label>
          <label>Author <input name="author" value="${esc(book.author || '')}"></label>
        </div>
      </div>
      <div class="row gap">
        <label class="grow">Status
          <select name="status">${Object.entries(STATUSES).map(([k, v]) => `<option value="${k}" ${(book.status || 'reading') === k ? 'selected' : ''}>${v}</option>`).join('')}</select>
        </label>
        <label class="grow">Format
          <select name="format">${['print', 'ebook', 'audiobook'].map((f) => `<option ${book.format === f ? 'selected' : ''}>${f}</option>`).join('')}</select>
        </label>
      </div>
      <div class="row gap">
        <label class="grow">Pages <input name="pages" type="number" min="0" value="${book.pages || ''}"></label>
        <label class="grow">Published <input name="year" value="${esc(book.year || '')}"></label>
        <label class="grow">ISBN <input name="isbn" value="${esc(book.isbn || '')}"></label>
      </div>
      <div class="row gap">
        <label class="grow">Started <input name="startedAt" type="date" value="${esc(book.startedAt || '')}"></label>
        <label class="grow">Finished <input name="finishedAt" type="date" value="${esc(book.finishedAt || '')}"></label>
      </div>
      <label>Tags <input name="tags" value="${esc((book.tags || []).join(', '))}" placeholder="fiction, philosophy, book-club"></label>
      <div class="row gap">
        <label class="grow">Cover image URL <input name="cover" value="${esc(book.cover || '')}" placeholder="filled in automatically"></label>
        <label class="grow">Or a photo of your copy <input name="coverFile" type="file" accept="image/*"></label>
      </div>
      <p class="muted small form-hint">Leave both empty and the cover is found for you (Open Library, then Google Books).</p>
      <div class="row gap end">
        <button type="button" class="btn ghost" data-action="close">Cancel</button>
        <button class="btn primary">${isNew ? 'Add book' : 'Save'}</button>
      </div>
    </form>`, (root) => {
    const fileInput = $('[name=coverFile]', root);
    fileInput?.addEventListener('change', () => {
      const f = fileInput.files?.[0];
      if (f) $('#form-cover', root).innerHTML = `<div class="cover sm"><img src="${URL.createObjectURL(f)}" alt=""></div>`;
    });
    const q = $('#ol-q', root);
    if (!q) return;
    let timer, ctl;
    q.addEventListener('input', () => {
      clearTimeout(timer);
      timer = setTimeout(async () => {
        const term = q.value.trim();
        const out = $('#ol-results', root);
        if (term.length < 3) { out.innerHTML = ''; return; }
        out.innerHTML = '<p class="muted small">Searching Open Library…</p>';
        ctl?.abort(); ctl = new AbortController();
        try {
          const isIsbn = /^[\d-]{10,17}x?$/i.test(term);
          const url = `https://openlibrary.org/search.json?${isIsbn ? 'isbn' : 'q'}=${encodeURIComponent(term)}&limit=8&fields=title,author_name,cover_i,number_of_pages_median,first_publish_year,isbn`;
          const res = await fetch(url, { signal: ctl.signal });
          const data = await res.json();
          if (!data.docs?.length) { out.innerHTML = '<p class="muted small">No matches — just fill in the details below.</p>'; return; }
          out.innerHTML = data.docs.map((d, i) => `
            <button type="button" class="ol-hit" data-i="${i}">
              ${d.cover_i ? `<img src="https://covers.openlibrary.org/b/id/${d.cover_i}-S.jpg" alt="">` : '<span class="ol-nocover"></span>'}
              <span><b>${esc(d.title)}</b><br><span class="muted small">${esc((d.author_name || []).join(', '))}${d.first_publish_year ? ' · ' + d.first_publish_year : ''}</span></span>
            </button>`).join('');
          $$('.ol-hit', out).forEach((btn) => btn.addEventListener('click', () => {
            const d = data.docs[btn.dataset.i];
            const f = $('form', root);
            f.title.value = d.title || '';
            f.author.value = (d.author_name || []).slice(0, 2).join(' & ');
            f.pages.value = d.number_of_pages_median || '';
            f.year.value = d.first_publish_year || '';
            f.isbn.value = (d.isbn || []).find((x) => x.length === 13) || (d.isbn || [])[0] || '';
            f.cover.value = d.cover_i ? `https://covers.openlibrary.org/b/id/${d.cover_i}-L.jpg` : '';
            $('#form-cover', root).innerHTML = cover({ title: f.title.value, author: f.author.value, cover: f.cover.value }, 'sm');
            out.innerHTML = '';
            q.value = '';
          }));
        } catch (e) {
          if (e.name !== 'AbortError') out.innerHTML = '<p class="muted small">Couldn\'t reach Open Library (offline?). Fill in manually.</p>';
        }
      }, 350);
    });
  }, book.id ? {} : { draft: 'book', restore: opts.restore !== false });
}

// ============ SCAN A PAGE ============
// Photograph a page, tap the lines you want, and they're saved as highlights. Read on your device.
let Scan = null;
const scanState = {};
function scanModal(bookId = '') {
  const books = db.books.slice().sort((a, b) => (b.status === 'reading') - (a.status === 'reading') || a.title.localeCompare(b.title));
  Object.assign(scanState, { bookId: bookId || books.find((b) => b.status === 'reading')?.id || '', result: null, picked: new Set(), saved: new Set() });
  openModal(`
    <h2>Scan a page</h2>
    <div class="scan">
      <label>From book
        <select class="scan-book">${books.map((b) => `<option value="${b.id}" ${scanState.bookId === b.id ? 'selected' : ''}>${esc(b.title)}${b.author ? ' — ' + esc(b.author) : ''}</option>`).join('')}<option value="" ${scanState.bookId ? '' : 'selected'}>— Not a book —</option></select>
      </label>
      <div class="scan-pick">
        <p class="muted small">Take a photo of the page, straight on and in good light. The text is read on this device; the photo isn't uploaded or kept.</p>
        <div class="row gap wrap">
          <label class="btn primary">📷 Take a photo<input type="file" accept="image/*" capture="environment" data-scan-file hidden></label>
          <label class="btn">Choose a photo<input type="file" accept="image/*" data-scan-file hidden></label>
        </div>
      </div>
      <div class="scan-progress" hidden><p class="scan-status muted">Reading the page…</p><div class="progress"><span style="width:0%"></span></div></div>
      <div class="scan-result" hidden></div>
    </div>`, (root) => {
    $('.scan-book', root).addEventListener('change', (e) => { scanState.bookId = e.target.value; });
  });
}

async function runScan(file) {
  const root = $('#modal-body');
  $('.scan-pick', root).hidden = true;
  $('.scan-result', root).hidden = true;
  const prog = $('.scan-progress', root); prog.hidden = false;
  const bar = $('span', prog), status = $('.scan-status', prog);
  try {
    Scan ||= await import('./scan.js');
    const res = await Scan.readPage(file, ({ stage, p }) => {
      status.textContent = stage === 'load' ? 'Getting the page reader ready (the first time takes a little longer)…' : 'Reading the page…';
      bar.style.width = Math.round((stage === 'load' ? p * 0.3 : 0.3 + p * 0.7) * 100) + '%';
    });
    Object.assign(scanState, { result: res, picked: new Set(), saved: new Set(), page: res.page });
    prog.hidden = true;
    renderScanResult();
  } catch (e) {
    prog.hidden = true; $('.scan-pick', root).hidden = false;
    toast(e.message || 'Couldn’t read that photo — try another');
  }
}

function renderScanResult() {
  const root = $('#modal-body .scan-result');
  if (!root) return;
  const { result: res, picked, saved } = scanState;
  root.hidden = false;
  if (!res.lines.length) {
    root.innerHTML = `<p>No text found in that photo. Try again closer, straight on, and in brighter light.</p>
      <label class="btn">📷 Try again<input type="file" accept="image/*" capture="environment" data-scan-file hidden></label>`;
    return;
  }
  const chosen = res.lines.filter((_, i) => picked.has(i));
  root.innerHTML = `
    <p class="muted small">Tap the lines you want to keep${res.lines.length > 3 ? ', or tap the first and then use <b>To here</b> on the last' : ''}.</p>
    <div class="scan-page" style="aspect-ratio:${1 / res.ratio}">
      <img src="${res.image}" alt="Your photo of the page">
      ${res.lines.map((l, i) => `<button type="button" class="scan-line ${picked.has(i) ? 'on' : ''} ${saved.has(i) ? 'saved' : ''}" data-line="${i}" style="left:${(l.x * 100).toFixed(2)}%;top:${(l.y * 100).toFixed(2)}%;width:${(l.w * 100).toFixed(2)}%;height:${(l.h * 100).toFixed(2)}%" title="${esc(l.text)}"></button>`).join('')}
    </div>
    <div class="row gap wrap scan-tools">
      <button type="button" class="btn sm" data-scan="all">Select all</button>
      <button type="button" class="btn sm" data-scan="range" ${picked.size ? '' : 'disabled'}>To here…</button>
      <button type="button" class="btn sm ghost" data-scan="clear" ${picked.size ? '' : 'disabled'}>Clear</button>
    </div>
    <label>Passage <span class="muted small">check it against the page; you can correct anything</span>
      <textarea class="scan-text" rows="4" placeholder="Tap lines on the photo above">${esc(chosen.length ? Scan.joinLines(chosen) : '')}</textarea>
    </label>
    <div class="row gap">
      <label class="grow">Page <input class="scan-page-no" value="${esc(scanState.page || '')}" inputmode="numeric"></label>
      <label class="grow">Save as <select class="scan-kind">${['highlight', 'quote', 'idea'].map((k) => `<option value="${k}">${KINDS[k].label}</option>`).join('')}</select></label>
    </div>
    <div class="row gap wrap end">
      <label class="btn ghost">New photo<input type="file" accept="image/*" capture="environment" data-scan-file hidden></label>
      <button type="button" class="btn" data-scan="edit" ${picked.size ? '' : 'disabled'}>Add a note first…</button>
      <button type="button" class="btn primary" data-scan="save" ${picked.size ? '' : 'disabled'}>Save highlight</button>
    </div>
    ${saved.size ? `<p class="muted small">Saved ${plural(saved.size, 'line')} from this page. Pick more lines, or close when you're done.</p>` : ''}`;
}

document.addEventListener('click', (e) => {
  const line = e.target.closest('.scan-line');
  const tool = e.target.closest('[data-scan]');
  if (!line && !tool) return;
  const st = scanState;
  if (line) {
    const i = Number(line.dataset.line);
    if (st.rangeFrom != null) { // "To here": select everything between the two taps
      const [a, b] = [Math.min(st.rangeFrom, i), Math.max(st.rangeFrom, i)];
      for (let k = a; k <= b; k++) st.picked.add(k);
      st.rangeFrom = null;
    } else if (st.picked.has(i)) st.picked.delete(i); else st.picked.add(i);
    st.lastTapped = i;
  } else {
    const t = tool.dataset.scan;
    const text = ($('#modal-body .scan-text')?.value || '').trim();
    const page = ($('#modal-body .scan-page-no')?.value || '').trim();
    const kind = $('#modal-body .scan-kind')?.value || 'highlight';
    if (t === 'all') st.result.lines.forEach((_, i) => st.picked.add(i));
    else if (t === 'clear') st.picked.clear();
    else if (t === 'range') { st.rangeFrom = st.lastTapped ?? Math.min(...st.picked); toast('Now tap the last line you want'); return; }
    else if (t === 'save') {
      if (!text) return;
      upsertItem({ kind, text, bookId: st.bookId, source: st.bookId ? '' : 'Scanned page', page, tags: [] });
      st.picked.forEach((i) => st.saved.add(i)); st.picked.clear(); st.page = page;
      toast('Saved to your notebook');
    } else if (t === 'edit') {
      if (!text) return;
      itemForm({ kind, text, bookId: st.bookId, page }, st.bookId);
      return;
    }
  }
  renderScanResult();
});

function itemForm(item = {}, presetBook = '', opts = {}) {
  const isNew = !item.id;
  const bookId = item.bookId ?? presetBook;
  const books = db.books.slice().sort((a, b) => (b.status === 'reading') - (a.status === 'reading') || a.title.localeCompare(b.title));
  const kind = item.kind || 'highlight';
  const isWord = kind === 'word';
  const heading = (k, isNewItem) => (isNewItem ? (k === 'word' ? 'Save a word' : 'Save a passage') : 'Edit');
  openModal(`
    <h2 class="item-heading">${heading(kind, isNew)}</h2>
    <form class="form" data-form="item">
      <input type="hidden" name="id" value="${esc(item.id || '')}">
      <div class="kind-picker">
        ${Object.entries(KINDS).map(([k, v]) => `<label><input type="radio" name="kind" value="${k}" ${kind === k ? 'checked' : ''}><span>${v.label}</span></label>`).join('')}
      </div>

      <div class="passage-fields" ${isWord ? 'hidden' : ''}>
        <label>Text
          <textarea name="text" rows="5" ${isWord ? '' : 'required autofocus'} placeholder="Type, paste or dictate the passage…">${esc(isWord ? '' : item.text || '')}</textarea>
        </label>
        ${SpeechRec ? `<div class="voice-row">${micButton('[name=text]', 'Read a passage aloud', 'passage')}${micButton('[name=note]', 'Dictate note', 'note')}<span class="interim muted"></span></div>` : ''}
        ${isNew ? '<button type="button" class="link-btn small scan-link" data-action="scan-from-form">📷 Scan it from a photo of the page</button>' : ''}
        <label>My note (optional)
          <textarea name="note" rows="2" placeholder="Why it mattered, what it reminds you of…">${esc(isWord ? '' : item.note || '')}</textarea>
        </label>
        <label>Fill in the blank <span class="muted small">optional · words from the passage to hide in review; separate several with ;</span>
          <input name="cloze" value="${esc((item.cloze || []).join('; '))}" placeholder="e.g. a narrow mind" autocomplete="off">
        </label>
      </div>

      <div class="word-fields" ${isWord ? '' : 'hidden'}>
        <label>Word
          <div class="row gap center-v">
            <input name="word" class="word-input" ${isWord ? 'required autofocus' : ''} autocomplete="off" autocapitalize="off" spellcheck="false" value="${esc(isWord ? item.text || '' : '')}" placeholder="e.g. dereliction">
            <button type="button" class="btn sm" data-action="lookup-word">Look up</button>
          </div>
        </label>
        <label>Meaning
          <textarea name="meaning" rows="3" placeholder="In your own words, or tap Look up">${esc(isWord ? item.note || '' : '')}</textarea>
        </label>
        <label><span>The sentence you found it in <span class="optional">optional</span></span>
          <textarea name="context" rows="3" placeholder="Copy the line from the book — seeing the word in use helps it stick">${esc(item.context || '')}</textarea>
        </label>
        ${SpeechRec ? `<div class="voice-row">${micButton('[name=context]', 'Read the sentence aloud', 'passage')}<span class="interim muted"></span></div>` : ''}
      </div>

      <div class="row gap">
        <label class="grow">From book
          <select name="bookId">
            <option value="">— Not a book (article, film, person…) —</option>
            ${books.map((b) => `<option value="${b.id}" ${bookId === b.id ? 'selected' : ''}>${esc(b.title)}${b.author ? ' — ' + esc(b.author) : ''}</option>`).join('')}
          </select>
        </label>
      </div>
      <label class="source-field" ${bookId ? 'hidden' : ''}>Source <input name="source" value="${esc(item.source || '')}" placeholder="e.g. Seneca, a podcast, a friend"></label>
      <div class="row gap">
        <label class="grow">Page / location <input name="page" value="${esc(item.page || '')}"></label>
        <label class="grow">Chapter <input name="chapter" value="${esc(item.chapter || '')}"></label>
      </div>
      <label>Tags <input name="tags" value="${esc((item.tags || []).join(', '))}" placeholder="love, stoicism, to-share" list="tag-list"></label>
      <datalist id="tag-list">${allTags().map(([t]) => `<option value="${esc(t)}">`).join('')}</datalist>
      <label class="check"><input type="checkbox" name="favorite" ${item.favorite ? 'checked' : ''}> ♥ Favourite</label>
      <label class="check club-share-field" hidden><input type="checkbox" name="shareClub"> <span>❧ Share with the club</span></label>
      <div class="row gap end">
        <button type="button" class="btn ghost" data-action="close">Cancel</button>
        ${isNew ? '<button class="btn" name="again" value="1">Save & add another</button>' : ''}
        <button class="btn primary">Save</button>
      </div>
    </form>`, (root) => {
    const f = $('form', root);
    // Offer to share with the club when the passage is from a book you're reading with one.
    const clubField = () => {
      const links = clubLinksOf(getBook(f.bookId.value));
      $('.club-share-field', root).hidden = !links.length;
      if (links.length) $('.club-share-field span', root).textContent = '❧ Share with ' + links.map((l) => l.name).join(', ');
      if (links.length && (opts.share || links.some((l) => item.sharedTo?.includes(l.cb)))) f.shareClub.checked = true;
    };
    clubField();
    f.bookId.addEventListener('change', () => { $('.source-field', root).hidden = !!f.bookId.value; clubField(); });
    // Switching between "Word" and the passage types swaps the fields (and what's required).
    $$('input[name=kind]', root).forEach((r) => r.addEventListener('change', () => {
      const w = f.kind.value === 'word';
      $('.passage-fields', root).hidden = w;
      $('.word-fields', root).hidden = !w;
      f.text.required = !w; f.word.required = w;
      $('.item-heading', root).textContent = heading(f.kind.value, isNew);
      // carry what was typed across, so switching doesn't lose it
      if (w && !f.word.value && f.text.value.trim() && !/\s/.test(f.text.value.trim())) { f.word.value = f.text.value.trim(); f.text.value = ''; }
      else if (w && !f.context.value && /\s/.test(f.text.value.trim())) { f.context.value = f.text.value.trim(); f.text.value = ''; }
      (w ? f.word : f.text).focus();
    }));
  }, isNew ? { draft: 'item', restore: opts.restore !== false && !item.text && !item.context } : {});
}

// Free dictionary (dictionaryapi.dev, English). Fills the meaning field; you can edit it.
async function lookupWord(btn) {
  const f = btn.closest('form');
  const word = f.word.value.trim().toLowerCase();
  if (!word) { toast('Type the word first'); f.word.focus(); return; }
  btn.disabled = true; btn.textContent = 'Looking…';
  try {
    const res = await fetch(`https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(word)}`);
    if (res.status === 404) { toast(`No dictionary entry for “${word}” — add the meaning yourself`); return; }
    if (!res.ok) throw new Error(res.status);
    const entries = await res.json();
    const lines = [];
    for (const e of entries) for (const m of e.meanings || []) {
      const d = m.definitions?.[0]?.definition;
      if (d && lines.length < 3 && !lines.some((l) => l.endsWith(d))) lines.push(`(${m.partOfSpeech}) ${d}`);
    }
    if (!lines.length) { toast('No definition found'); return; }
    f.meaning.value = lines.join('\n');
  } catch {
    toast('Dictionary unavailable right now — add the meaning yourself');
  } finally {
    btn.disabled = false; btn.textContent = 'Look up';
  }
}

// Show a sentence with the saved word picked out (matches "abandon" in "abandoned" too).
function contextWithWord(context, word) {
  const html = nl2br(context);
  const stem = word.trim().toLowerCase().replace(/(ing|ed|es|s|ly)$/, '');
  if (stem.length < 3) return html;
  const re = new RegExp(`\\b(${stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\w’']*)`, 'gi');
  return html.replace(re, '<mark>$1</mark>');
}

function sessionForm(book, prefill = {}) {
  openModal(`
    <h2>Log reading</h2>
    <p class="muted">${esc(book.title)} — currently on page ${book.currentPage || 0}${book.pages ? ` of ${book.pages}` : ''}${prefill.minutes ? `. You read for <b>${plural(prefill.minutes, 'minute')}</b> — which page did you reach?` : ''}</p>
    <form class="form" data-form="session">
      <input type="hidden" name="id" value="${book.id}">
      <div class="row gap">
        <label class="grow">Now on page <input name="toPage" type="number" min="0" ${book.pages ? `max="${book.pages}"` : ''} required autofocus value=""></label>
        <label class="grow">Minutes <input name="minutes" type="number" min="0" placeholder="optional" value="${prefill.minutes || ''}"></label>
        <label class="grow">Date <input name="date" type="date" value="${today()}"></label>
      </div>
      ${book.pages ? `<button type="button" class="btn sm ghost" data-action="finish-now">I finished it!</button>` : ''}
      <div class="row gap end">
        <button type="button" class="btn ghost" data-action="close">Cancel</button>
        <button class="btn primary">Log</button>
      </div>
    </form>`, (root) => {
    const btn = $('[data-action=finish-now]', root);
    btn && btn.addEventListener('click', (e) => { e.stopPropagation(); $('form', root).toPage.value = book.pages; });
  });
}

async function showCard(item, theme = 0) {
  const blob = await quoteCard(item, theme);
  const url = URL.createObjectURL(blob);
  openModal(`
    <h2>Share as image</h2>
    <img src="${url}" class="card-preview" alt="Quote card">
    <div class="row gap between">
      <button class="btn ghost" data-action="card-theme" data-id="${item.id}" data-theme="${theme + 1}">Change style</button>
      <div class="row gap">
        ${navigator.canShare ? '<button class="btn" id="share-native">Share…</button>' : ''}
        <button class="btn primary" id="dl-card">Download</button>
      </div>
    </div>`, (root) => {
    $('#dl-card', root).onclick = () => download('quote.png', blob);
    const s = $('#share-native', root);
    if (s) s.onclick = async () => {
      const file = new File([blob], 'quote.png', { type: 'image/png' });
      try { if (navigator.canShare({ files: [file] })) await navigator.share({ files: [file] }); else download('quote.png', blob); } catch {}
    };
  });
}

// ============ EVENTS ============

document.addEventListener('mousedown', () => { ui.lastSelection = String(window.getSelection?.() || ''); }, true);
document.addEventListener('touchstart', () => { ui.lastSelection = String(window.getSelection?.() || ''); }, { capture: true, passive: true });

document.addEventListener('click', async (e) => {
  // A Library card zooms open into its group's page.
  const zoom = e.target.closest('a[data-zoom]');
  if (zoom && !e.metaKey && !e.ctrlKey) { ui.zoomFrom = zoom.getBoundingClientRect(); ui.groupQuery = ''; }
  const el = e.target.closest('[data-action]');
  if (!el) return;
  const a = el.dataset.action;
  const id = el.dataset.id;
  if (el.tagName === 'A' || el.tagName === 'BUTTON') e.preventDefault();

  switch (a) {
    case 'close': requestClose(); break;
    case 'discard-draft': { const k = modalDraft; clearDraft(k); if (k === 'item') itemForm({}, '', { restore: false }); else if (k === 'book') bookForm({}, { restore: false }); break; }
    case 'add-book': bookForm(); break;
    case 'edit-book': bookForm(getBook(id)); break;
    case 'add-item': itemForm({}, el.dataset.book || ''); break;
    case 'edit-item': itemForm(getItem(id)); break;
    case 'log-session': sessionForm(getBook(id)); break;
    case 'delete-book':
      if (confirm(`Delete this book and its ${itemsForBook(id).length} highlights? This can't be undone.`)) { deleteBook(id); removeCover(id); location.hash = '#/library'; toast('Book deleted'); }
      break;
    case 'delete-item':
      if (confirm('Delete this passage?')) { deleteItem(id); toast('Deleted'); }
      break;
    case 'delete-session': {
      const b = getBook(id);
      b.sessions = b.sessions.filter((s) => s.id !== el.dataset.session);
      b.currentPage = b.sessions.reduce((m, s) => Math.max(m, s.toPage), 0);
      save();
      break;
    }
    case 'fav': { const i = getItem(id); i.favorite = !i.favorite; save(); break; }
    case 'copy': {
      const i = getItem(id); const b = getBook(i.bookId);
      const text = `“${i.text}”\n— ${b ? b.title + (b.author ? ', ' + b.author : '') : i.source || ''}`;
      await navigator.clipboard?.writeText(text).catch(() => {});
      toast('Copied to clipboard');
      break;
    }
    case 'card': showCard(getItem(id)); break;
    case 'card-theme': showCard(getItem(id), Number(el.dataset.theme)); break;
    case 'rate': {
      const b = getBook(id); const v = Number(el.dataset.value);
      b.rating = b.rating === v ? 0 : v; // clicking the same value again clears it
      b.ratingFromAspects = false; // a manual rating stops auto-syncing from the breakdown
      save();
      break;
    }
    case 'aspect': {
      const b = getBook(id); const k = el.dataset.aspect; const v = Number(el.dataset.value);
      b.aspects = b.aspects || {};
      b.aspects[k] = b.aspects[k] === v ? 0 : v;
      // If you haven't set an overall rating yourself, keep it in sync with the breakdown.
      if (!b.rating || b.ratingFromAspects) { b.rating = suggestedRating(b.aspects); b.ratingFromAspects = true; }
      save();
      break;
    }
    case 'use-suggested': {
      const b = getBook(id); b.rating = suggestedRating(b.aspects); b.ratingFromAspects = true; save();
      break;
    }
    case 'discard-review': setReviewDraft(id, null); render(); break;
    case 'save-review': {
      const b = getBook(id);
      b.review = $('#review-text').value.trim();
      b.reviewUpdatedAt = new Date().toISOString();
      setReviewDraft(b.id, null);
      save(); toast('Review saved');
      break;
    }
    case 'prompt': {
      const ta = $('#review-text');
      ta.value = (ta.value.trim() ? ta.value.trimEnd() + '\n\n' : '') + el.dataset.text;
      ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length);
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      break;
    }
    case 'export-book': { const b = getBook(id); download(`${b.title.replace(/[^\w ]+/g, '').trim() || 'book'}.md`, bookMarkdown(b)); break; }
    case 'export-json': {
      const data = JSON.parse(exportJSON());
      data.coverImages = await exportCovers();
      download(`bibliophile-backup-${today()}.json`, JSON.stringify(data), 'application/json');
      db.lastBackup = new Date().toISOString(); save();
      break;
    }
    case 'change-cover': coverPicker(getBook(id)); break;
    case 'cp-pick': saveChosenCover(getBook(id), el.dataset.url); break;
    case 'cp-auto': {
      const b = getBook(id);
      ensureCover(b, { force: true }).then((r) => { closeModal(); toast(r === 'none' ? 'No cover found automatically — try the options' : 'Cover saved'); });
      break;
    }
    case 'find-cover': {
      const b = getBook(id);
      el.disabled = true; el.textContent = 'Looking…';
      const r = await ensureCover(b, { force: true });
      if (r === 'none') { toast('No cover found — you can upload a photo via Edit'); el.disabled = false; el.textContent = 'Find the cover'; }
      else toast(r === 'found' ? 'Found the cover on Google Books' : 'Cover saved');
      break;
    }
    case 'save-all-covers': {
      el.disabled = true;
      const r = await ensureAll(db.books, (i, n) => { el.textContent = `Working… ${i} of ${n}`; });
      el.disabled = false; el.textContent = 'Save all covers';
      toast(r.checked ? `Saved ${r.saved + r.found} covers${r.found ? ` (${r.found} from Google Books)` : ''}${r.none ? ` · ${r.none} not found` : ''}` : 'Every book already has its cover saved');
      render();
      break;
    }
    case 'clubs-retry': for (const k of Object.keys(clubFetch)) refetch(k); render(); break;
    case 'cloud-open-from-club': e.preventDefault(); ui.cloudOpen = true; location.hash = '#/settings'; await loadCloud(); Cloud.loadProviders(); render(); break;
    case 'club-signin-to-join':
      localStorage.setItem('bibliophile:pending-join', el.dataset.code);
      ui.cloudOpen = true; location.hash = '#/settings';
      await loadCloud(); Cloud.loadProviders(); render();
      setTimeout(() => $('#account')?.scrollIntoView({ behavior: 'smooth' }), 50);
      break;
    case 'club-copy':
      try { await navigator.clipboard.writeText(el.dataset.link); toast('Invite link copied'); }
      catch { prompt('Copy this link:', el.dataset.link); }
      break;
    case 'club-share':
      navigator.share({ title: el.dataset.name, text: `Join my book club "${el.dataset.name}" on Bibliophile`, url: el.dataset.link }).catch(() => {});
      break;
    case 'club-reset':
      if (!confirm('Make a new invite link? The old one will stop working.')) break;
      try { await Clubs.resetInvite(id); toast('New link ready'); } catch (err) { toast(err.message); }
      render();
      break;
    case 'club-remove':
      if (!confirm(`Remove ${el.dataset.name} from the club?`)) break;
      try { await Clubs.removeMember(id, el.dataset.user); toast(`${el.dataset.name} was removed`); } catch (err) { toast(err.message); }
      render();
      break;
    case 'club-myname': {
      const n = prompt('Your name in book clubs:', Clubs.cachedName() || db.settings.name || '');
      if (!n || !n.trim()) break;
      try { await Clubs.setName(n); await Clubs.refreshClub(location.hash.split('/')[2]); toast('Name updated'); } catch (err) { toast(err.message); }
      render();
      break;
    }
    case 'club-link': case 'club-add-book': {
      const R = Clubs.cachedReading(id), c = Clubs.cachedClub(id), cur = R?.current;
      if (!cur) break;
      const link = { club: id, cb: cur.id, name: c?.name || 'your book club' };
      let b = a === 'club-link' ? getBook(el.dataset.local) : null;
      if (!b) {
        b = upsertBook({ title: cur.title, author: cur.author, cover: cur.cover || '', pages: cur.pages || 0, isbn: cur.isbn || '', status: 'reading', clubLinks: [link] });
        ensureCover(b);
        toast(`Added to your library — your progress now shows in ${link.name}`);
      } else {
        b.clubLinks = [...(b.clubLinks || []).filter((l) => l.club !== id), link];
        if (!b.pages && cur.pages) b.pages = cur.pages;
        if (b.status === 'want') { b.status = 'reading'; b.startedAt ||= today(); }
        save();
        toast(`Linked — your progress now shows in ${link.name}`);
      }
      scheduleClubPush(0);
      break;
    }
    case 'club-finish':
      if (!confirm('Mark this book as finished for the club? It moves to the books you\'ve read together.')) break;
      try { await Clubs.finishBook(id); toast('Well read, everyone'); } catch (err) { toast(err.message); }
      render();
      break;
    case 'club-goal-remove':
      if (!confirm('Remove this goal?')) break;
      try { await Clubs.removeGoal(id, el.dataset.goal); } catch (err) { toast(err.message); }
      render();
      break;
    case 'club-share-item': {
      const it = getItem(id); const links = clubLinksOf(getBook(it?.bookId));
      if (!it || !links.length) break;
      const on = links.some((l) => it.sharedTo?.includes(l.cb));
      it.sharedTo = on ? (it.sharedTo || []).filter((cb) => !links.some((l) => l.cb === cb)) : [...new Set([...(it.sharedTo || []), ...links.map((l) => l.cb)])];
      save();
      toast(on ? 'No longer shared' : `Shared with ${links.map((l) => l.name).join(', ')}`);
      scheduleClubPush(300);
      break;
    }
    case 'club-unshare': {
      const it = getItem(el.dataset.item);
      if (it) { it.sharedTo = (it.sharedTo || []).filter((cb) => cb !== el.dataset.cb); save(); }
      else { // shared from another device and since deleted here: tell the club directly
        try { await (await loadCloud()).rpc('unshare_passage', { p_book: el.dataset.cb, p_item_id: el.dataset.item }); } catch (err) { toast(err.message); break; }
      }
      toast('No longer shared');
      scheduleClubPush(0);
      setTimeout(() => { const cid = location.hash.split('/')[2]; refetch('reading:' + cid); render(); }, 1200);
      break;
    }
    case 'club-save-passage': {
      const R = Clubs.cachedReading(id); const x = R?.passages?.find((p) => p.id === el.dataset.passage);
      if (!x) break;
      const mine = linkedBook(R.current?.id);
      upsertItem({ kind: x.kind === 'word' ? 'word' : 'quote', text: x.text, note: x.note ? `${x.name}: ${x.note}` : `Shared by ${x.name}`, page: x.page, chapter: x.chapter, bookId: mine?.id || '', source: mine ? '' : `${R.current?.title || ''} (shared by ${x.name})` });
      toast('Saved to your notebook');
      break;
    }
    case 'club-new-passage': itemForm({}, el.dataset.book, { share: true }); break;
    case 'club-leave': {
      const msg = el.dataset.n === '1' ? 'You\'re the only member, so leaving closes the club. Leave?'
        : el.dataset.owner ? 'Leave this club? The longest-standing member will take over running it.' : 'Leave this club?';
      if (!confirm(msg)) break;
      try { await Clubs.leaveClub(id); Clubs.forgetClub(db, id); save(); toast('You left the club'); location.hash = '#/clubs'; } catch (err) { toast(err.message); }
      break;
    }
    case 'cloud-open': ui.cloudOpen = true; await loadCloud(); Cloud.loadProviders(); render(); break;
    case 'cloud-close': ui.cloudOpen = false; if (Cloud && !Cloud.getStatus().configured) Cloud = null; render(); break;
    case 'cloud-forget-config': Cloud.setConfig('', ''); render(); break;
    case 'cloud-google': Cloud.signInWithGoogle(); break;
    case 'cloud-email-cancel': Cloud.cancelEmail(); break;
    case 'cloud-sync': Cloud.syncNow(); break;
    case 'cloud-restore': Cloud.restoreFromCloud().then(() => toast('Restored from your other devices')); break;
    case 'cloud-allow-deletes':
      if (confirm(`Delete these ${Cloud.getStatus().guard?.deletes || 0} books and passages from all your devices?`)) Cloud.syncNow({ allowDeletes: true });
      break;
    case 'cloud-signout':
      el.disabled = true;
      await Cloud.signOut();
      clearClubData();
      ui.cloudOpen = false;
      toast('Signed out. Everything is still on this device.');
      render();
      break;
    case 'cloud-delete-copy':
      if (!confirm('Delete your library from the cloud and sign out? It stays on this device. Your other devices keep their copy until you sign out there too.')) break;
      try { await Cloud.deleteCloudCopy(); clearClubData(); toast('Cloud copy deleted. You\'re back in personal mode.'); } catch (err) { toast('Couldn\'t delete: ' + err.message); }
      render();
      break;
    case 'cloud-delete-account':
      if (!confirm('Delete your account and everything stored in it? Your library stays on this device.') || prompt('Type DELETE to confirm') !== 'DELETE') break;
      try { await Cloud.deleteAccount(); clearClubData(); toast('Account deleted. You\'re back in personal mode.'); } catch (err) { toast('Couldn\'t delete: ' + err.message); }
      render();
      break;
    case 'export-md': download(`bibliophile-${today()}.md`, allMarkdown()); break;
    case 'wipe':
      if (confirm('Erase ALL books, highlights and settings from this device?' + (Cloud?.getStatus().signedIn ? ' You\'ll be signed out first, so your cloud copy and other devices are not affected.' : '')) && prompt('Type ERASE to confirm') === 'ERASE') {
        if (Cloud?.getStatus().signedIn) { await Cloud.signOut(); clearClubData(); }
        db.books = []; db.items = []; db.reviewLog = {}; clearCovers(); save(); toast('All data erased');
      }
      break;
    case 'lib-status': ui.libStatus = el.dataset.value; render(); break;
    case 'book-kind': ui.bookKind = el.dataset.value; render(); break;
    case 'toggle-fav-filter': ui.nFav = !ui.nFav; render(); break;
    case 'filter-tag':
      ui.nTag = ui.nTag === el.dataset.tag ? '' : el.dataset.tag;
      if (!location.hash.startsWith('#/notes')) location.hash = '#/notes'; else render();
      break;
    case 'timer-start': {
      const t = db.timer;
      if (t && t.bookId !== id && !confirm(`Stop the timer for “${getBook(t.bookId)?.title || 'another book'}” and start this one?`)) break;
      if (!t || t.bookId !== id) { db.timer = { bookId: id, startedAt: Date.now(), elapsed: 0 }; if (focusCfg().on) db.timer.focus = newFocus(); }
      else if (!t.startedAt) t.startedAt = Date.now();
      save();
      location.hash = '#/timer';
      break;
    }
    case 'timer-pause': { const t = db.timer; if (t?.startedAt) { t.elapsed += Date.now() - t.startedAt; t.startedAt = null; save(); Sound.onTimerPause(); } break; }
    case 'timer-resume': { const t = db.timer; if (t && !t.startedAt) { t.startedAt = Date.now(); save(); Sound.onTimerResume(); } break; }
    case 'timer-stop': {
      const t = db.timer; if (!t) break;
      const minutes = Math.max(1, Math.round(timerMs() / 60000));
      const book = getBook(t.bookId);
      db.timer = null; save();
      Sound.stopAll();                       // reading's done: let the music fade out
      if (book) sessionForm(book, { minutes });
      break;
    }
    case 'timer-discard':
      if (confirm('Discard this reading session without logging it?')) { db.timer = null; save(); Sound.stopAll(); }
      break;
    case 'dictate': toggleDictation(el); break;
    case 'undo-tidy': {
      const t = lastTidy;
      if (t && t.target.isConnected && t.target.value === joinText(t.before, t.text)) {
        t.target.value = joinText(t.before, t.spoken);
        t.target.dispatchEvent(new Event('input', { bubbles: true }));
      }
      lastTidy = null; el.parentElement.textContent = '';
      break;
    }
    case 'tidy-review': tidyFlow(getBook(id), el); break;
    case 'social': socialModal(getBook(id)); break;
    case 'year-card': yearModal(); break;
    case 'test-ai': {
      const key = $('form[data-form=ai] [name=geminiKey]').value.trim();
      if (!key) { toast('Paste a key first'); break; }
      el.disabled = true; el.textContent = 'Testing…';
      try { const model = await testKey(key); db.settings.geminiKey = key; save(); toast(`It works — using ${model}`); }
      catch (err) { alert('That key did not work: ' + err.message); el.disabled = false; el.textContent = 'Test it'; }
      break;
    }
    case 'remove-ai':
      if (confirm('Remove your AI key from this device?')) { db.settings.geminiKey = ''; save(); toast('Key removed'); }
      break;
    case 'lookup-word': lookupWord(el); break;
    case 'scan': scanModal(el.dataset.book || (location.hash.startsWith('#/book/') ? location.hash.split('/')[2] : '')); break;
    case 'scan-from-form': scanModal($('#modal-body [name=bookId]')?.value || ''); break;
    case 'brief-mark': {
      if (window.getSelection && !window.getSelection().isCollapsed) break; // selecting, not tapping
      openMarkMenu(el, id, Number(el.dataset.k));
      break;
    }
    case 'pen-toggle': {
      db.settings.penHighlight = !penOn(); closeMarkMenu(); save({ quiet: true });
      toast(penOn() ? 'Pencil highlights as you draw' : 'Pencil highlighting off · select text to highlight, or turn it on in Settings');
      break;
    }
    case 'mark-color': case 'mark-style': {
      // change it and keep the menu open, so you can try colours
      const bk = getBook(id), k = Number(el.dataset.k), m = bk && briefMarks(bk)[k]; if (!m) break;
      if (a === 'mark-color') { m.color = el.dataset.c; if (m.style === 'ul') m.style = 'hl'; db.settings.markColor = m.color; db.settings.markStyle = 'hl'; }
      else { m.style = m.style === 'ul' ? 'hl' : 'ul'; db.settings.markStyle = m.style; }
      const wasNew = !!markPop.querySelector('.mp-pen');
      save();
      const again = document.querySelector(`#readable [data-action=brief-mark][data-k="${k}"]`);
      if (again) openMarkMenu(again, id, k, { fresh: wasNew }); else closeMarkMenu();
      break;
    }
    case 'mark-save': case 'mark-unsave': case 'mark-remove': {
      const bk = getBook(id), marks = bk ? briefMarks(bk) : [], k = Number(el.dataset.k), m = marks[k];
      closeMarkMenu();
      if (!m) break;
      if (a === 'mark-save') {
        const item = upsertItem({ kind: 'highlight', text: m.text, bookId: bk.id, chapter: m.where || 'Brief', page: m.page || '', tags: ['brief'], note: '' });
        m.item = item.id; toast('Saved to your notebook');
      } else if (a === 'mark-unsave') {
        if (m.item && getItem(m.item)) deleteItem(m.item);
        delete m.item; toast('Removed from your notebook · still marked here');
      } else {
        bk.brief.marks = marks.filter((_, i) => i !== k);
        toast(m.item && getItem(m.item) ? 'Mark removed · it’s still in your notebook' : 'Mark removed');
      }
      save();
      break;
    }
    case 'brief-day-read': {
      const bk = getBook(id), i = Number(el.dataset.ch);
      bk.brief.read = [...new Set([...(bk.brief.read || []), i])].sort((x, y) => x - y);
      save();
      toast(bk.brief.read.length === bk.brief.chapters.length ? `That’s the whole of “${bk.title}”. Well done` : `Chapter ${i + 1} read · ${bk.brief.read.length} of ${bk.brief.chapters.length}`);
      break;
    }
    case 'brief-day-listen': {
      const bk = getBook(id), i = Number(el.dataset.ch);
      ui.briefTab = 'chapters'; ui.briefOpenCh = i;
      location.hash = '#/brief/' + id;
      setTimeout(() => listenChapter(bk, i), 80);
      break;
    }
    case 'brief-day-other': ui.briefDayOffset = (ui.briefDayOffset || 0) + 1; render(); break;
    case 'briefs-view': ui.briefsView = el.dataset.value; ui.briefSelect = null; render(); break;
    case 'briefs-filter': ui.briefFilter = el.dataset.value; render(); break;
    case 'briefs-select': ui.briefSelect = ui.briefSelect ? null : new Set(); render(); break;
    case 'briefs-pick': { const s2 = ui.briefSelect; if (!s2) break; s2.has(id) ? s2.delete(id) : s2.add(id); render(); break; }
    case 'briefs-select-all': $$('[data-action=briefs-pick]').forEach((x) => ui.briefSelect.add(x.dataset.id)); render(); break;
    case 'briefs-delete-selected': {
      const ids = [...(ui.briefSelect || [])];
      if (!ids.length || !confirm(`Delete ${plural(ids.length, 'brief')}? The books stay in your library, with any quotes you saved.`)) break;
      for (const bid of ids) { const bk = getBook(bid); if (bk) { delete bk.brief; setListen(bid, null); } }
      ui.briefSelect = null; save(); toast(`Deleted ${plural(ids.length, 'brief')}`);
      break;
    }
    case 'brief-fav': {
      const bk = getBook(id); if (!bk?.brief) break;
      bk.brief.fav = !bk.brief.fav; save();
      toast(bk.brief.fav ? 'Added to favourites' : 'Removed from favourites');
      break;
    }
    case 'brief-save-all': {
      const books = el.dataset.scope === 'all' ? db.books.filter((x) => x.brief) : [getBook(id)].filter(Boolean);
      const q = el.dataset.scope === 'all' ? (ui.briefQ || '').trim().toLowerCase() : '';
      let n = 0;
      for (const bk of books) for (const x of bk.brief.quotes) {
        if (q && !`${x.text} ${bk.title} ${bk.author}`.toLowerCase().includes(q)) continue;
        if (db.items.some((it) => it.bookId === bk.id && it.text === x.text)) continue;
        upsertItem({ kind: 'quote', text: x.text, bookId: bk.id, page: x.page ? String(x.page) : '', chapter: x.chapter || '', tags: [] }); n++;
      }
      toast(n ? `Saved ${plural(n, 'quote')} to your notebook — they'll come up in daily review` : 'They’re all saved already');
      break;
    }
    case 'brief-reset': Object.assign(briefJob, { stage: '', book: null, err: '' }); render(); break;
    case 'brief-retry': if (briefJob.book) { briefJob.stage = 'confirm'; briefJob.err = ''; render(); } break;
    case 'brief-tab': stopSpeaking(); ui.briefTab = el.dataset.tab; ui.briefOpenCh = null; render(); break;
    case 'brief-continue': { stopSpeaking(); ui.briefTab = 'chapters'; ui.briefOpenCh = null; render(); $('.brief-ch[open]')?.scrollIntoView({ block: 'start', behavior: 'smooth' }); break; }
    case 'brief-read': {
      const b = getBook(id), i = Number(el.dataset.ch), set = new Set(b.brief.read || []);
      if (set.has(i)) set.delete(i); else { set.add(i); toast(`Chapter ${i + 1} read · ${set.size} of ${b.brief.chapters.length}`); }
      b.brief.read = [...set].sort((x, y) => x - y);
      ui.briefOpenCh = set.has(i) ? b.brief.chapters.findIndex((_, k) => !set.has(k)) : i;
      save();
      break;
    }
    case 'brief-listen': { const b = getBook(location.hash.split('/')[2]); if (!b?.brief) break; if ((ui.briefTab || 'summary') !== 'summary') { ui.briefTab = 'summary'; render(); } listenToBrief(b); break; }
    case 'brief-listen-ch': listenChapter(getBook(location.hash.split('/')[2]), Number(el.dataset.ch)); break;
    case 'brief-play': {
      if (speech.playing) { stopSpeaking(); speech.sub = 'Paused'; paintPlayer(); break; }
      const b = getBook(location.hash.split('/')[2]); if (!b?.brief) break;
      const saved = getListen(b.id);
      if (saved && saved.tab !== (ui.briefTab || 'summary')) { ui.briefTab = saved.tab; ui.briefOpenCh = saved.tab === 'chapters' ? saved.i : null; render(); }
      listenToBrief(b);
      break;
    }
    case 'brief-speed':
      speech.speed = (speech.speed + 1) % SPEEDS.length; localStorage.setItem('bibliophile:speech-speed', speech.speed); paintPlayer();
      if (speech.playing) toast('The new speed starts with the next paragraph');
      break;
    case 'brief-save-quote': case 'brief-blank-quote': {
      const b = getBook(id), q = b?.brief?.quotes[Number(el.dataset.q)]; if (!q) break;
      let item = db.items.find((it) => it.bookId === b.id && it.text === q.text);
      if (!item) item = upsertItem({ kind: 'quote', text: q.text, bookId: b.id, page: q.page ? String(q.page) : '', chapter: q.chapter || '', tags: [] });
      if (a === 'brief-blank-quote') { itemForm(item); setTimeout(() => { const f = $('#modal-body [name=cloze]'); f?.focus(); }, 50); toast('Type the words to hide, then Save'); }
      else toast('Saved to your notebook');
      break;
    }
    case 'cmp-toggle': { const bk = getBook(id); bk.companion.on = bk.companion.on === false; save(); break; }
    case 'cmp-web': { (ui.webSel ||= {})[id] = el.dataset.c; render(); break; }
    case 'cmp-moments-all': { ui.momentsAll = !ui.momentsAll; render(); break; }
    case 'cmp-pick': { const bk = getBook(id); bk.companion.character = el.dataset.c; save(); toast('Your companion is chosen'); break; }
    case 'cmp-reset': {
      const bk = getBook(id); if (!bk?.companion || !confirm('Remove the companion for this book? Your reading progress stays.')) break;
      delete bk.companion; save(); toast('Companion removed');
      break;
    }
    case 'brief-deepen': {
      const bk = getBook(id); if (!bk) break;
      Briefs ||= await import('./briefs.js');
      const kept = await Briefs.loadBookText(bk.id);
      if (kept) runDeepen(bk, kept); else { textKnown[bk.id] = false; render(); }
      break;
    }
    case 'ask-suggest': { const f = $('#ask-q'); if (f) { f.value = el.dataset.q; f.focus(); } break; }
    case 'ask-delete': { const bk = getBook(id); bk.brief.asks.splice(Number(el.dataset.k), 1); save(); break; }
    case 'ask-save-quote': {
      const bk = getBook(id), q = bk?.brief?.asks?.[Number(el.dataset.k)]?.quotes?.[Number(el.dataset.q)]; if (!q) break;
      upsertItem({ kind: 'quote', text: q.text, bookId: bk.id, page: q.page ? String(q.page) : '', chapter: q.chapter || '', tags: [] });
      toast('Saved to your notebook');
      break;
    }
    case 'plan-end': {
      const bk = getBook(id); if (!bk?.brief?.challenge) break;
      if (planDay(bk.brief.challenge) <= PLAN_DAYS && !confirm('End this 30-day plan? Your ticks so far are kept.')) break;
      bk.brief.challenge.ended = today(); save(); toast('Plan ended');
      break;
    }
    case 'plan-again': {
      const bk = getBook(id), old = bk.brief.challenge;
      bk.brief.challenge = { start: today(), habits: old.habits, checks: {}, past: [...(old.past || []), { start: old.start, checks: old.checks }] };
      save(); toast('Day 1 of another 30');
      break;
    }
    case 'brief-goto-ch': { ui.briefTab = 'chapters'; ui.briefOpenCh = Number(el.dataset.ch); render(); $$('.brief-ch')[ui.briefOpenCh]?.scrollIntoView({ block: 'start', behavior: 'smooth' }); break; }
    case 'brief-delete': {
      const b = getBook(id);
      if (!b || !confirm(`Delete the brief of “${b.title}”? The book stays in your library.`)) break;
      stopSpeaking(); delete b.brief; setListen(b.id, null); Briefs?.forgetBookText(b.id); save(); location.hash = '#/briefs'; toast('Brief deleted');
      break;
    }
    case 'cloze-from': {
      const src = getItem(id);
      const picked = (ui.lastSelection || '').replace(/\s+/g, ' ').trim().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
      const flat = src.text.replace(/\s+/g, ' ');
      if (!picked || !flat.toLowerCase().includes(picked.toLowerCase())) {
        toast(src.cloze?.length ? 'Select more words to hide, or edit the passage to change them' : 'Select the words to hide first, then tap ▁ Blank');
        break;
      }
      const has = (src.cloze || []).find((c) => c.toLowerCase() === picked.toLowerCase());
      src.cloze = has ? src.cloze.filter((c) => c !== has) : [...(src.cloze || []), picked];
      src.updatedAt = new Date().toISOString();
      save();
      toast(has ? 'No longer hidden' : `“${picked}” will be hidden in review`);
      break;
    }
    case 'word-from': {
      const src = getItem(id);
      const picked = (ui.lastSelection || '').trim();
      const word = picked && !/\s/.test(picked) && src.text.toLowerCase().includes(picked.toLowerCase()) ? picked.replace(/^[^\w]+|[^\w]+$/g, '') : '';
      // Use just the sentence containing the word, not the whole passage, when we can find it.
      let context = src.text;
      if (word) {
        const sentence = src.text.split(/(?<=[.!?…])\s+/).find((s) => s.toLowerCase().includes(word.toLowerCase()));
        if (sentence) context = sentence;
      }
      itemForm({ kind: 'word', text: word, context, bookId: src.bookId, source: src.source, page: src.page, chapter: src.chapter });
      if (!word) toast('Tip: select the word in the passage first, then tap + Word');
      break;
    }
    case 'rec-refresh': startRecs(true); break;
    case 'rec-filter': ui.recFilter = el.dataset.value; render(); break;
    case 'rec-no': ui.recAsk[el.dataset.key] = true; render(); break;
    case 'rec-cancel': delete ui.recAsk[el.dataset.key]; render(); break;
    case 'rec-dismiss': {
      const c = recCard(el.dataset.key); if (!c) break;
      Recs.dismiss(c, el.dataset.reason); ui.recRemoved[c.key] = el.dataset.reason; delete ui.recAsk[c.key]; render();
      break;
    }
    case 'rec-undo': Recs.undismiss(el.dataset.key); delete ui.recRemoved[el.dataset.key]; render(); break;
    case 'rec-want':
    case 'rec-read': {
      const c = recCard(el.dataset.key); if (!c) break;
      const status = a === 'rec-want' ? 'want' : 'finished';
      const book = Recs.addToLibrary(c, status);
      ui.recAdded[c.key] = { id: book.id, status };
      ensureCover(book);
      render();
      toast(status === 'want' ? `Added “${c.title}” to Want to read` : `Added “${c.title}” — give it a rating`);
      break;
    }
    case 'go-timer': location.hash = '#/timer'; break;
    case 'focus-preset': {
      db.settings.focus = { ...focusCfg(), ...FOCUS_PRESETS[el.dataset.v] }; ui.focusCustom = false;
      if (db.timer?.focus) Object.assign(db.timer.focus, FOCUS_PRESETS[el.dataset.v]);
      save(); break;
    }
    case 'focus-custom': ui.focusCustom = true; render(); break;
    case 'focus-skip': startNextBlock(); break;
    case 'copy-redirect': await navigator.clipboard?.writeText(Spotify.redirectUri()).catch(() => {}); toast('Copied — paste it into Redirect URIs'); break;
    case 'sp-connect': Spotify.connect().catch((err) => alert(err.message)); break;
    case 'sp-disconnect': if (confirm('Disconnect Spotify from this browser?')) { Spotify.disconnect(); render(); toast('Spotify disconnected'); } break;
    case 'shuffle-daily': ui.dailyOffset += 1 + Math.floor(Math.random() * 7); render(); break;
    case 'reveal': ui.revealed = true; render(); break;
    case 'review-idea': {
      const ans = el.dataset.value;
      reviewIdea(ui.reviewQueue[ui.reviewIdx], ans);
      ui.reviewIdx++; render();
      toast(ans === 'tried' ? 'Nice. It’ll come back in a few weeks' : ans === 'later' ? 'It’ll come back in a couple of days' : 'You won’t see this one again');
      break;
    }
    case 'review-theme':
      ui.reviewTheme = { type: el.dataset.type, value: el.dataset.value || '' };
      ui.reviewQueue = null; render();
      break;
    case 'review':
      reviewItem(ui.reviewQueue[ui.reviewIdx], el.dataset.value);
      ui.reviewIdx++; ui.revealed = false; ui.clozeGuess = ''; render();
      break;
    case 'review-more': {
      const seen = new Set(ui.reviewQueue);
      if (ui.reviewTheme?.type === 'ideas') {
        const more = allIdeas().filter((t) => !t.st?.retired && !seen.has(ideaKey(t))).map(ideaKey).slice(0, 5);
        if (!more.length) { toast("You've seen every idea for now"); break; }
        ui.reviewQueue.push(...more); render(); break;
      }
      const th = ui.reviewTheme && ui.reviewTheme.type !== 'all' ? ui.reviewTheme : null;
      const more = db.items.filter((i) => !seen.has(i.id) && !i.rv?.archived && i.text && themeMatches(i, th)).sort(() => Math.random() - 0.5).slice(0, 5).map((i) => i.id);
      if (!more.length) { toast("You've seen everything for now"); break; }
      ui.reviewQueue.push(...more); render();
      break;
    }
  }
});

document.addEventListener('change', async (e) => {
  const el = e.target;
  if (el.dataset.scanFile !== undefined && el.files?.[0]) { runScan(el.files[0]); el.value = ''; return; }
  if (el.dataset.briefFile !== undefined && el.files?.[0]) { startBriefFile(el.files[0]); el.value = ''; return; }
  if (el.name === 'h' && el.closest('.plan-start')) {
    const form = el.closest('.plan-start');
    const on = $$('input[name=h]:checked', form);
    if (on.length > 5) { el.checked = false; toast('Up to 5 habits, so they stay doable. Untick one first'); }
    $('.pick-count', form).textContent = `${$$('input[name=h]:checked', form).length} of 5 picked`;
    return;
  }
  if (el.dataset.habit) {
    const [bid, k] = el.dataset.habit.split('|');
    const bk = getBook(bid), ch = bk?.brief?.challenge; if (!ch) return;
    const set = new Set(ch.checks?.[today()] || []);
    if (el.checked) set.add(Number(k)); else set.delete(Number(k));
    ch.checks = { ...(ch.checks || {}), [today()]: [...set] };
    save({ quiet: true });
    el.closest('label')?.classList.toggle('ticked', el.checked);
    if (el.checked && set.size >= ch.habits.length) toast(`Day ${planDay(ch)} done ✓`);
    // refresh the little calendar without redrawing the page
    $$(`[data-habit^="${bid}|"]`).forEach((x) => { const grid = x.closest('.plan-card')?.querySelector('.plan-grid'); if (grid) grid.outerHTML = planGrid(ch); });
    return;
  }
  if (el.dataset.companionFile && el.files?.[0]) {
    const bk = getBook(el.dataset.companionFile), file = el.files[0]; el.value = '';
    if (bk.companion?.chapters?.length) {
      // the same book again, after its text was missing on this device
      try { Comp ||= await import('./companion.js'); await Comp.saveBookText(bk.id, await Comp.readBook(file)); compJob.missingText = false; toast('Thanks, carrying on'); render(); }
      catch (e) { toast(e.message); }
    } else setupCompanion(bk, file);
    return;
  }
  if (el.dataset.askfile && el.files?.[0]) {
    const bk = getBook(el.dataset.askfile), file = el.files[0]; el.value = '';
    try { Briefs ||= await import('./briefs.js'); const book = await Briefs.readBook(file); await Briefs.saveBookText(bk.id, book); textKnown[bk.id] = true; toast('Ready. Ask away'); render(); }
    catch (e) { toast(e.message); }
    return;
  }
  if (el.dataset.tick) {
    const bk = getBook(el.dataset.id); if (!bk?.brief) return;
    bk.brief.done = { ...(bk.brief.done || {}) };
    if (el.checked) bk.brief.done[el.dataset.tick] = today(); else delete bk.brief.done[el.dataset.tick];
    save({ quiet: true });
    el.closest('label')?.classList.toggle('ticked', el.checked);
    const tabBtn = $('[data-action=brief-tab][data-tab=plan]');
    const nDone = (bk.brief.plan || []).filter((_, k) => bk.brief.done['p' + k]).length;
    if (tabBtn && bk.brief.plan?.length) tabBtn.textContent = `Action plan ${nDone}/${bk.brief.plan.length}`;
    const head = $('.ap-head');
    if (head) { $('.muted', head).textContent = `${nDone} of ${bk.brief.plan.length} done`; $('.brief-bar span', head).style.width = (nDone / bk.brief.plan.length) * 100 + '%'; }
    if (el.checked && /^p/.test(el.dataset.tick)) { const all = bk.brief.plan.every((_, k) => bk.brief.done['p' + k]); toast(all ? 'Every action done. That’s the book, lived' : 'Done ✓'); }
    return;
  }
  if (el.dataset.deepenFile && el.files?.[0]) {
    const bk = getBook(el.dataset.deepenFile), file = el.files[0]; el.value = '';
    Object.assign(deepJob, { bookId: bk.id, stage: 'read', err: '' }); render();
    try { Briefs ||= await import('./briefs.js'); runDeepen(bk, await Briefs.readBook(file)); }
    catch (e) { Object.assign(deepJob, { stage: 'error', err: e.message }); render(); }
    return;
  }
  if (el.dataset.coverUpload) {
    const f = el.files?.[0];
    if (f) useUploadedCover(getBook(el.dataset.coverUpload), f).then(() => { closeModal(); toast('Cover saved'); }).catch(() => toast('Couldn’t read that image'));
    return;
  }
  if (el.dataset.change) {
    ui[el.dataset.change] = el.value;
    if (el.dataset.change === 'libSort') { db.settings.libSort = el.value; save({ quiet: true }); } // remember how you like the library arranged
    if (el.dataset.change === 'reviewBook') { ui.reviewTheme = el.value ? { type: 'book', value: el.value } : { type: 'all' }; ui.reviewQueue = null; }
    render(); return;
  }
  if (el.matches('[data-timer-pick]') && el.value) { db.timer = { bookId: el.value, startedAt: Date.now(), elapsed: 0 }; if (focusCfg().on) db.timer.focus = newFocus(); save(); return; }
  if (el.dataset.focus) { focusSetting(el); return; }
  if (el.dataset.actionChange === 'status') {
    const b = getBook(el.dataset.id);
    upsertBook({ id: b.id, status: el.value });
    if (el.value === 'finished') {
      if (b.pages) b.currentPage = b.pages;
      save();
      toast('Finished. Write a few lines while it\'s fresh.');
      setTimeout(() => $('#review-text')?.focus(), 50);
    }
    return;
  }
  if (el.dataset.import && el.files?.[0]) {
    try {
      const text = await readFile(el.files[0]);
      const kind = el.dataset.import;
      if (kind === 'kindle') { const r = importKindle(text); toast(`Imported ${r.added} highlights${r.skipped ? ` (${r.skipped} duplicates skipped)` : ''}`); }
      if (kind === 'readwise') { const r = importReadwise(text); toast(`Imported ${r.added} highlights${r.skipped ? ` (${r.skipped} duplicates skipped)` : ''}`); }
      if (kind === 'goodreads') { const r = importGoodreads(text); toast(`Added ${r.added} books, updated ${r.updated} — fetching covers in the background`); }
      if (kind === 'json') { importJSON(text, 'merge'); await importCovers(JSON.parse(text).coverImages); toast('Backup merged'); }
      if (kind === 'json-replace') {
        if (confirm('Replace ALL current data with this backup?')) {
          importJSON(text, 'replace'); await clearCovers(); await importCovers(JSON.parse(text).coverImages, { overwrite: true });
          applyTheme(); toast('Backup restored');
        }
      }
      if (['kindle', 'readwise', 'goodreads', 'json', 'json-replace'].includes(kind)) ensureAll(db.books);
    } catch (err) {
      const kind = el.dataset.import;
      alert(/^json/.test(kind) && /JSON|token|Unexpected/i.test(err.message)
        ? 'That file isn’t a Bibliophile backup. Choose the .json file made by Settings → Download backup.'
        : 'Import failed: ' + err.message);
    }
    el.value = '';
  }
});

let inputTimer;
document.addEventListener('input', (e) => {
  const el = e.target;
  if (!el.dataset.input) return;
  clearTimeout(inputTimer);
  inputTimer = setTimeout(() => {
    ui[el.dataset.input] = el.value;
    const pos = el.selectionStart;
    render();
    const again = $(`[data-input="${el.dataset.input}"]`);
    if (again) { again.focus(); again.setSelectionRange(pos, pos); }
  }, 200);
});

document.addEventListener('submit', (e) => {
  const form = e.target;
  const type = form.dataset.form;
  if (!type) return;
  e.preventDefault();
  const fd = Object.fromEntries(new FormData(form));
  if (type === 'book') {
    const data = {
      title: fd.title.trim(), author: fd.author.trim(), status: fd.status, format: fd.format,
      pages: Number(fd.pages) || 0, year: fd.year.trim(), isbn: fd.isbn.trim(),
      startedAt: fd.startedAt, finishedAt: fd.finishedAt, tags: parseTags(fd.tags), cover: fd.cover.trim(),
    };
    if (fd.id) data.id = fd.id;
    if (!fd.id && data.status === 'finished' && data.pages) data.currentPage = data.pages;
    const before = fd.id ? getBook(fd.id)?.cover : null;
    const b = upsertBook(data);
    if (!fd.id) clearDraft('book');
    closeModal();
    const file = fd.coverFile && fd.coverFile.size ? fd.coverFile : null;
    if (file) useUploadedCover(b, file).then(() => toast('Cover saved')).catch(() => toast('Could not read that image'));
    else ensureCover(b, { force: !!fd.id && data.cover !== before });
    if (!fd.id) { location.hash = `#/book/${b.id}`; toast('Book added'); }
  } else if (type === 'item') {
    const isWord = fd.kind === 'word';
    const data = {
      kind: fd.kind,
      text: (isWord ? fd.word : fd.text).trim(),
      note: (isWord ? fd.meaning : fd.note).trim(),
      context: isWord ? fd.context.trim() : '',
      bookId: fd.bookId, source: fd.bookId ? '' : fd.source.trim(),
      page: fd.page.trim(), chapter: fd.chapter.trim(), tags: parseTags(fd.tags), favorite: !!fd.favorite,
    };
    if (!isWord) {
      const wanted = String(fd.cloze || '').split(';').map((x) => x.trim()).filter(Boolean);
      data.cloze = wanted.filter((x) => data.text.toLowerCase().includes(x.toLowerCase()));
      if (data.cloze.length < wanted.length) ui.clozeNote = 'Saved. Some words to hide aren’t in the passage, so they were left out';
    }
    if (fd.id) data.id = fd.id;
    const links = clubLinksOf(getBook(fd.bookId));
    if (links.length) data.sharedTo = fd.shareClub ? links.map((l) => l.cb) : [];
    else if (fd.id && getItem(fd.id)?.sharedTo?.length) data.sharedTo = []; // moved to another book
    upsertItem(data);
    clearDraft('item');
    toast(ui.clozeNote || 'Saved'); ui.clozeNote = '';
    if (e.submitter?.name === 'again') {
      itemForm({ kind: data.kind, bookId: data.bookId, source: data.source, chapter: data.chapter, tags: data.tags }, data.bookId);
    } else closeModal();
  } else if (type === 'session') {
    logSession(fd.id, { date: fd.date, toPage: Number(fd.toPage) || 0, minutes: Number(fd.minutes) || 0 });
    closeModal();
    const b = getBook(fd.id);
    toast(b.status === 'finished' ? 'Finished. Add your review below.' : 'Progress logged');
  } else if (type === 'settings') {
    Object.assign(db.settings, {
      name: fd.name.trim(), yearlyGoal: Number(fd.yearlyGoal) || 0, dailyMinutes: Math.max(5, Number(fd.dailyMinutes) || 30),
      dailyReview: Math.max(1, Number(fd.dailyReview) || 5), theme: fd.theme,
    });
    save(); applyTheme(); toast('Settings saved');
  } else if (type === 'cover-url') {
    saveChosenCover(getBook(fd.id), (fd.url || '').trim());
  } else if (type === 'ask-book') {
    const q = (fd.q || '').trim(); const bk = getBook(fd.id);
    if (q && bk) runAsk(bk, q);
  } else if (type === 'plan-start') {
    const bk = getBook(fd.id);
    const habits = new FormData(form).getAll('h').map(Number).slice(0, 5);
    if (!habits.length) { toast('Choose at least one thing to do each day'); return; }
    bk.brief.challenge = { start: today(), habits, checks: {} };
    save(); toast('Day 1. It’s on your Home page too');
  } else if (type === 'brief-start') {
    runBrief(fd);
  } else if (type === 'cloze') {
    ui.clozeGuess = (fd.guess || '').trim(); ui.revealed = true; render();
  } else if (type === 'club-book') {
    const local = fd.local ? getBook(fd.local) : null;
    const b = local ? { title: local.title, author: local.author, cover: local.cover, pages: local.pages, isbn: local.isbn } : { title: (fd.title || '').trim(), author: (fd.author || '').trim(), pages: Number(fd.pages) || 0 };
    if (!b.title) { toast('Choose a book from your library or type its title'); return; }
    const btn = $('button.primary', form); btn.disabled = true;
    Clubs.chooseBook(fd.club, b).then((cb) => {
      const c = Clubs.cachedClub(fd.club);
      if (local) { // the person choosing it is reading it too
        local.clubLinks = [...(local.clubLinks || []).filter((l) => l.club !== fd.club), { club: fd.club, cb, name: c?.name || 'your book club' }];
        if (local.status === 'want') { local.status = 'reading'; local.startedAt ||= today(); }
        save(); scheduleClubPush(0);
      }
      toast(`Now reading “${b.title}” together`); render();
    }).catch((err) => { toast(err.message); btn.disabled = false; });
  } else if (type === 'club-goal') {
    const btn = $('button.primary', form); btn.disabled = true;
    Clubs.addGoal(fd.club, fd.title.trim(), fd.page, fd.due).then(() => { toast('Goal added'); render(); })
      .catch((err) => { toast(err.message); btn.disabled = false; });
  } else if (type === 'club-new' || type === 'club-join' || type === 'club-edit') {
    const btn = $('button.primary', form); const label = btn.textContent; btn.disabled = true; btn.textContent = 'Just a moment…';
    const done = () => { btn.disabled = false; btn.textContent = label; };
    const job = type === 'club-new' ? Clubs.createClub(fd.name.trim(), (fd.description || '').trim(), fd.me.trim()).then((id) => { toast('Book club created — now invite your friends'); location.hash = '#/club/' + id; })
      : type === 'club-join' ? Clubs.joinClub(fd.code, fd.me.trim()).then((id) => { delete clubFetch['join:' + fd.code]; toast('Welcome to the club'); location.hash = '#/club/' + id; })
      : Clubs.updateClub(fd.id, fd.name.trim(), (fd.description || '').trim()).then(() => { toast('Saved'); render(); });
    job.catch((err) => { toast(err.message); done(); });
  } else if (type === 'cloud-config') {
    try { Cloud.setConfig(fd.url, fd.anonKey); toast('Saved'); Cloud.loadProviders(); } catch (err) { toast(err.message); }
    render();
  } else if (type === 'cloud-email') {
    const btn = $('button.primary', form); btn.disabled = true; btn.textContent = 'Sending…';
    Cloud.sendEmailCode(fd.email).then(() => toast('Sent — check your email'))
      .catch((err) => { toast(err.message); btn.disabled = false; btn.textContent = 'Email me a sign-in link'; });
  } else if (type === 'cloud-code') {
    const btn = $('button.primary', form); btn.disabled = true; btn.textContent = 'Signing in…';
    Cloud.verifyEmailCode(fd.code).then((r) => { toast(`Signed in as ${r.email} — syncing your library`); render(); afterSignIn(); })
      .catch((err) => { toast(err.message); btn.disabled = false; btn.textContent = 'Sign in'; });
  } else if (type === 'spotify') {
    db.settings.spotifyClientId = (fd.spotifyClientId || '').trim();
    save(); toast(db.settings.spotifyClientId ? 'Saved — now press Connect Spotify' : 'Client ID cleared');
  } else if (type === 'ai') {
    db.settings.geminiKey = fd.geminiKey.trim();
    db.settings.geminiModel = (fd.geminiModel || '').trim();
    db.settings.geminiModelManual = !!db.settings.geminiModel;
    db.settings.autoTidy = !!fd.autoTidy;
    db.settings.penHighlight = !!fd.penHighlight;
    save(); toast(db.settings.geminiKey ? 'Key saved — press “Test it” to check it' : 'Key cleared');
  }
});

document.addEventListener('keydown', (e) => {
  if (dlg.open || e.metaKey || e.ctrlKey || e.altKey) return;
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
  const onReview = location.hash.startsWith('#/review');
  if (onReview && ['1', '2', '3'].includes(e.key)) {
    const btn = $$('[data-action=review]')[Number(e.key) - 1];
    btn && btn.click();
    return;
  }
  if (e.key === 'n') { e.preventDefault(); itemForm({}, location.hash.startsWith('#/book/') ? location.hash.split('/')[2] : ''); }
  else if (e.key === 'b') { e.preventDefault(); bookForm(); }
  else if (e.key === '/') { e.preventDefault(); location.hash = '#/notes'; setTimeout(() => $('[data-input=nQuery]')?.focus(), 0); }
  else if (e.key === 'r') location.hash = '#/review';
  else if (e.key === 't') location.hash = '#/timer';
});

// ---------- boot ----------
applyTheme();
initChartTooltips();
Sound.init();
Sound.mount($('#sound-dock'));
render();
Spotify.handleRedirect().then((r) => { if (!r) return; render(); toast(r.ok ? 'Spotify connected — pick a playlist in the reading room' : r.message); })
  .catch(() => toast('Spotify sign-in failed — try again'));
setTimeout(() => scheduleClubPush(0), 4000); // anything waiting to reach your clubs since last time
// Optional sync: only loaded if you've switched it on (or are coming back from signing in).
if (cloudWanted() || /[?&]auth=cloud|[#&](access_token|error_description)=/.test(location.search + location.hash)) {
  loadCloud().then(async (C) => {
    C.loadProviders();
    const r = await C.handleRedirect();
    if (r) { toast(r.ok ? `Signed in as ${r.email} — syncing your library` : r.message); }
    render();
    if (r?.ok) afterSignIn();
  }).catch(() => {});
}
onCoverChange(render);
loadCovers().then(() => {
  render();
  // Quietly save covers for any books that don't have one yet (e.g. added before this feature).
  setTimeout(() => ensureAll(db.books), 3000);
});
// Home-screen shortcuts open e.g. index.html?do=add
{
  const act = new URLSearchParams(location.search).get('do');
  if (act) history.replaceState(null, '', location.pathname + location.hash);
  if (act === 'add') itemForm({}, db.timer?.bookId || '');
}
setInterval(tickTimer, 1000);
tickTimer();
if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(() => {});
if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
