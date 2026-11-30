// Companion for novels: a spoiler-proof reading companion.
// The book's file is read on this device. Gemini only ever sees chapters you have already FINISHED, one batch at a
// time, plus what it wrote about the earlier ones, so it cannot know (or spoil) what comes next. Everything it writes
// is stored with the book and revealed by the app only up to your progress.

import { ask } from './ai.js';
import { readBook, saveBookText, loadBookText } from './briefs.js';
export { readBook, saveBookText, loadBookText };

// Chapter moods and their colours (the book's "colour story").
export const MOODS = {
  quiet: '#9fb7b9', calm: '#8fb39b', hopeful: '#e3b55a', joyful: '#e8b04a', funny: '#e0a35a', romantic: '#c9667a',
  curious: '#c99a4a', adventurous: '#4f8a5b', tempting: '#c8873f', nostalgic: '#b59a7a', uneasy: '#7f97a8', mysterious: '#4b4a6e',
  secretive: '#6b5a7a', eerie: '#56707a', stormy: '#46596e', tense: '#a4483b', suspicious: '#7a3e48', angry: '#b33a2e',
  sad: '#5f6f8f', tragic: '#3f3346', dark: '#2c3440', triumphant: '#d98a2b',
};
const LOOK = {
  skin: { light: '#f0d2b8', medium: '#e2b48f', tan: '#c99a77', brown: '#9a6b4b', dark: '#6b4a35' },
  hair: { black: '#1f1a17', brown: '#6b3e22', blonde: '#d9b46a', red: '#a4462a', grey: '#b8b2a8', white: '#e8e4dc' },
  clothes: { navy: '#2f3f5e', blue: '#3f6f9a', green: '#2f5d62', red: '#7b2d26', brown: '#5b4636', grey: '#5e6570', black: '#26262b', white: '#e8e2d6', purple: '#5a3f6e', gold: '#b08a3a' },
};
export const DETAILS = ['hat', 'glasses', 'scar', 'scarf', 'earring', 'necklace', 'freckles', 'pipe', 'ring', 'brooch', 'collar', 'flower'];

const firstSentence = (t) => {
  const s = String(t || '').replace(/⟦p\. \d+⟧/g, ' ').replace(/\s+/g, ' ').trim();
  const m = s.match(/^(.{20,260}?[.!?…][”’"']?)(\s|$)/);
  return (m ? m[1] : s.slice(0, 200)).trim();
};

// The book in sections of roughly 15 pages: its own chapters where they're a sensible length; long chapters
// (or a book with no chapters at all) split at scene breaks or paragraph breaks. The companion updates after
// each section you finish, so a book without chapters doesn't wait until the very end.
const clean = (t) => String(t || '').replace(/⟦p\. \d+⟧/g, ' ');
const SCENE = /\n\s*(?:\*\s*\*\s*\*|\*{3,}|#\s*#\s*#|~{3,}|•\s*•\s*•|◆|❦)\s*\n/;
function splitText(text, maxLen) {
  if (text.length <= maxLen * 1.3) return [text];
  // pieces at scene breaks first; then paragraphs (or single lines, in PDFs)
  const scenes = text.split(SCENE);
  const units = [];
  for (const sc of scenes) {
    const paras = sc.split(/\n\s*\n/).length > 3 ? sc.split(/\n\s*\n/) : sc.split(/\n/);
    paras.forEach((x, i) => units.push({ t: x, scene: i === 0 && units.length > 0 }));
  }
  const out = [];
  let cur = '';
  for (const u of units) {
    // close a section at a scene break once it's reasonably long, or whenever it's full
    if (cur && ((u.scene && cur.length > maxLen * 0.6) || cur.length + u.t.length > maxLen)) { out.push(cur); cur = ''; }
    cur += (cur ? '\n\n' : '') + u.t;
  }
  if (cur.trim()) {
    if (out.length && cur.length < maxLen * 0.3) out[out.length - 1] += '\n\n' + cur; else out.push(cur);
  }
  return out;
}

export function sections(book) {
  let parts = book.chapters.filter((c) => !c.front).map((c) => ({ title: (c.title || '').trim(), text: clean(c.text) }));
  if (parts.length === 1 && book.chapters[0]?.whole && book.pages) parts = [{ title: '', text: book.pages.join('\n') }];
  const total = parts.reduce((n, c) => n + c.text.length, 0) || 1;
  const maxLen = Math.max(14000, Math.min(32000, Math.round(total / 24))); // ~15 pages; ~24 sections in a long novel
  const bookTitle = String(book.title || '').toLowerCase().trim();
  const realChapters = parts.filter((c) => c.title && c.title.toLowerCase() !== bookTitle).length >= 3;
  const out = [];
  parts.forEach((c, ci) => {
    const pieces = splitText(c.text, maxLen);
    pieces.forEach((t, k) => {
      const named = realChapters && c.title && c.title.toLowerCase() !== bookTitle;
      out.push({ title: named ? (pieces.length > 1 ? `${c.title} · part ${k + 1}` : c.title) : '', text: t });
    });
  });
  let n = 0;
  for (const x of out) if (!x.title) x.title = `Part ${++n}`;
  return { list: out, unit: realChapters ? 'chapter' : 'part' };
}

export function structure(book) {
  const { list, unit } = sections(book);
  const total = list.reduce((n, c) => n + c.text.length, 0) || 1;
  let at = 0;
  const chs = list.map((c) => {
    const start = at / total; at += c.text.length;
    const body = c.text.replace(new RegExp('^\\s*' + c.title.replace(/ · part \d+$/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'), '').replace(/^\s*(chapter\s+\w+[:.]?\s*)/i, '');
    return { title: c.title, start, end: at / total, opening: firstSentence(body) };
  });
  chs.unit = unit;
  return chs;
}
export const chapterTexts = (book) => sections(book).list.map((c) => c.text);
// A companion set up before sections existed may have one giant "chapter" (a book without chapters).
export const needsResplit = (chs) => !chs?.v2 && chs?.length && chs.some((c) => c.end - c.start > 0.12);

// ---------- getting to know the chapters you've finished ----------
const S = (type, extra = {}) => ({ type, ...extra });
const SCHEMA = S('OBJECT', {
  properties: {
    chapters: S('ARRAY', { items: S('OBJECT', {
      properties: {
        n: S('INTEGER'),
        mood: S('STRING', { enum: Object.keys(MOODS) }),
        recap: S('STRING'),
        moment: S('STRING'),
        characters: S('ARRAY', { items: S('OBJECT', {
          properties: {
            name: S('STRING'), role: S('STRING'),
            links: S('ARRAY', { items: S('STRING') }),
            skin: S('STRING', { enum: Object.keys(LOOK.skin) }), hair: S('STRING', { enum: Object.keys(LOOK.hair) }),
            hairStyle: S('STRING', { enum: ['long', 'short', 'bun', 'beard', 'bald'] }), clothes: S('STRING', { enum: Object.keys(LOOK.clothes) }),
            details: S('ARRAY', { items: S('OBJECT', { properties: { kind: S('STRING', { enum: DETAILS }), label: S('STRING') }, required: ['kind', 'label'] }) }),
          },
          required: ['name', 'role'],
        }) }),
      },
      required: ['n', 'mood', 'recap'],
    }) }),
  },
  required: ['chapters'],
});

function parse(text) {
  const t = String(text).replace(/^```(?:json)?\s*|\s*```$/g, '').trim();
  try { return JSON.parse(t); } catch { const a = t.indexOf('{'), b = t.lastIndexOf('}'); return JSON.parse(t.slice(a, b + 1)); }
}
const slug = (s) => String(s).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

// comp: the companion data stored with the book. upto: how many chapters you've finished.
export async function analyse(book, comp, upto, { title, author }, { onBatch = () => {}, onWait } = {}) {
  const texts = chapterTexts(book);
  const chs = comp.chapters;
  while ((comp.analysedTo || 0) < Math.min(upto, chs.length)) {
    const from = comp.analysedTo || 0;
    const batch = [];
    let chars = 0;
    for (let i = from; i < Math.min(upto, chs.length) && batch.length < 3; i++) {
      if (batch.length && chars + texts[i].length > 120_000) break;
      batch.push(i); chars += texts[i].length;
    }
    const cast = (comp.cast || []).map((c) => `- ${c.name}: ${c.roles?.at(-1)?.text || ''}`).join('\n') || '(none yet)';
    const lastRecap = comp.recaps?.at(-1)?.text || '(the story hasn’t started)';
    const prompt = `You are a reading companion for the novel "${title || 'Untitled'}"${author ? ` by ${author}` : ''}.
The reader has read ONLY up to the end of the chapters below. You have not read further either. Never use anything you may know about this book from elsewhere (its plot, reputation, adaptations, reviews or later events). Write only from what is in the text so far. Never hint at what might happen next. Plain British English, warm and brief.

WHAT YOU KNEW BEFORE THESE CHAPTERS
Story so far: ${lastRecap}
Characters so far:
${cast}

For EACH chapter below, in order, return:
- "n": its number
- "mood": one word from the list, for the chapter's overall feeling
- "recap": the story so far up to the END of this chapter, 60 to 120 words, like a TV "Previously on…" (whole story so far, not just this chapter)
- "moment": the one key moment of THIS chapter only, a single sentence under 20 words, for someone who has just read it
- "characters": only important characters who are NEW in this chapter, or whose role or relationships changed. Up to 4. For each: "name", "role" (who they are now, one sentence, only what the reader knows), "links" (up to 3 short relationships, each naming the other character, e.g. "Isla's father", "Fen's oldest friend"), and, from the text's descriptions only (otherwise your best plain guess), "skin", "hair", "hairStyle", "clothes", and "details": visual details the text has MENTIONED so far (e.g. {"kind":"scar","label":"Scar on his brow"}). Don't list minor walk-on characters.
Return JSON only: {"chapters":[{"n":1,"mood":"quiet","recap":"","moment":"","characters":[]}]}

CHAPTERS:
${batch.map((i) => `=== Chapter ${i + 1}: ${chs[i].title} ===\n${texts[i]}`).join('\n\n')}`;
    let out;
    for (let attempt = 0; ; attempt++) {
      try { out = parse(await ask(prompt, undefined, { json: true, schema: SCHEMA, temperature: attempt ? 0.2 : 0.4, maxTokens: 8000, onWait })); break; }
      catch (e) { if (attempt >= 1 || !/JSON|token|Unexpected/i.test(e.message || '')) throw e; }
    }
    const byN = new Map((out.chapters || []).map((c) => [Number(c.n), c]));
    for (const i of batch) {
      const r = byN.get(i + 1) || {};
      const at = chs[i].end; // revealed once you've finished this chapter
      chs[i].mood = MOODS[r.mood] ? r.mood : chs[i].mood || 'quiet';
      if (r.recap) (comp.recaps ||= []).push({ at, text: String(r.recap).trim() });
      if (r.moment) chs[i].moment = String(r.moment).trim();
      for (const c of r.characters || []) {
        if (!c?.name) continue;
        const id = slug(c.name);
        let p = (comp.cast ||= []).find((x) => x.id === id || slug(x.name.split(' ')[0]) === slug(c.name.split(' ')[0]));
        if (!p) {
          if (comp.cast.length >= 14) continue;
          p = { id, name: String(c.name).trim(), at, roles: [], links: [], look: {}, details: [] };
          comp.cast.push(p);
        }
        if (c.role) p.roles.push({ at, text: String(c.role).trim() });
        for (const l of c.links || []) if (l && !p.links.some((x) => x.text === l)) p.links.push({ at, text: String(l).trim() });
        for (const k of ['skin', 'hair', 'hairStyle', 'clothes']) if (c[k] && !p.look[k]) p.look[k] = c[k];
        for (const d of c.details || []) if (DETAILS.includes(d?.kind) && !p.details.some((x) => x.key === d.kind)) p.details.push({ key: d.kind, label: String(d.label || d.kind), at });
      }
      for (const k of r.answered || []) { const t = comp.threads?.[Number(k)]; if (t && t.answeredAt == null && t.at < at) t.answeredAt = at; }
      for (const q of (r.newQuestions || []).slice(0, 2)) {
        const open = (comp.threads ||= []).filter((t) => t.answeredAt == null).length;
        if (q && open < 8) comp.threads.push({ q: String(q).trim(), at, answeredAt: null });
      }
      comp.analysedTo = i + 1;
    }
    onBatch(comp);
  }
  return comp;
}

// ---------- portraits, drawn by the app (no AI images) ----------
export function lookOf(c) {
  const h = [...(c.id || 'x')].reduce((a, ch) => (a * 31 + ch.charCodeAt(0)) % 997, 7);
  const pick = (obj, key, fallbackIdx) => obj[c.look?.[key]] || Object.values(obj)[fallbackIdx % Object.values(obj).length];
  const coat = pick(LOOK.clothes, 'clothes', h);
  return {
    skin: pick(LOOK.skin, 'skin', h), hair: pick(LOOK.hair, 'hair', h >> 2), coat,
    style: ['long', 'short', 'bun', 'beard', 'bald'].includes(c.look?.hairStyle) ? c.look.hairStyle : ['short', 'long', 'bun'][h % 3],
    bg: `color-mix(in srgb, ${coat} 22%, #f4efe6)`,
  };
}
function figure(L, shown, mode) {
  const ink = 'var(--ink, #3a3129)';
  const f = (col) => (mode === 'sketch' ? 'none' : col);
  const st = mode === 'sketch' ? `stroke="${ink}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"` : '';
  const hair = {
    long: `<path d="M58 92 Q56 40 100 38 Q144 40 142 92 L146 168 Q130 150 128 104 Q122 64 100 62 Q78 64 72 104 Q70 150 54 168 Z" fill="${f(L.hair)}" ${st}/>`,
    short: `<path d="M62 86 Q60 46 100 44 Q140 46 138 86 Q132 62 100 60 Q70 62 62 86 Z" fill="${f(L.hair)}" ${st}/>`,
    bun: `<circle cx="100" cy="36" r="15" fill="${f(L.hair)}" ${st}/><path d="M62 90 Q58 48 100 46 Q142 48 138 90 Q130 64 100 62 Q72 64 62 90 Z" fill="${f(L.hair)}" ${st}/>`,
    beard: `<path d="M66 84 Q66 52 100 50 Q134 52 134 84 Q126 66 100 66 Q74 66 66 84 Z" fill="${f(L.hair)}" ${st}/><path d="M68 104 Q70 148 100 152 Q130 148 132 104 Q124 128 100 130 Q76 128 68 104 Z" fill="${f(L.hair)}" ${st}/>`,
    bald: `<path d="M70 70 Q80 58 92 60" fill="none" stroke="${mode === 'sketch' ? ink : 'rgba(0,0,0,.15)'}" stroke-width="1.4"/>`,
  }[L.style];
  const d = (k) => shown.has(k);
  const line = (col) => (mode === 'sketch' ? ink : col);
  return `
    ${mode === 'colour' ? `<rect width="200" height="240" fill="${L.bg}"/>` : ''}
    <path d="M34 240 Q40 182 100 176 Q160 182 166 240 Z" fill="${f(L.coat)}" ${st}/>
    <rect x="88" y="140" width="24" height="26" fill="${f(L.skin)}" ${st}/>
    <ellipse cx="100" cy="102" rx="36" ry="44" fill="${f(L.skin)}" ${st}/>
    ${hair}
    <path d="M84 98 q4 -3 8 0 M108 98 q4 -3 8 0" fill="none" stroke="${ink}" stroke-width="1.8" stroke-linecap="round"/>
    <path d="M100 104 q-3 10 1 12" fill="none" stroke="${ink}" stroke-width="1.4" stroke-linecap="round"/>
    <path d="M91 126 q9 5 18 0" fill="none" stroke="${ink}" stroke-width="1.8" stroke-linecap="round"/>
    ${d('scarf') ? `<path d="M70 170 Q100 186 130 170 L134 182 Q100 198 66 182 Z" fill="${f('#4f8a5b')}" ${st}/><path d="M118 180 L124 214 L112 212 Z" fill="${f('#4f8a5b')}" ${st}/>` : ''}
    ${d('freckles') ? `<g fill="${line('#a0603f')}"><circle cx="86" cy="112" r="1.2"/><circle cx="90" cy="115" r="1.1"/><circle cx="111" cy="113" r="1.2"/><circle cx="115" cy="110" r="1.1"/></g>` : ''}
    ${d('earring') ? `<path d="M64 120 q-3 8 2 10 q5 -2 2 -10" fill="${f('#e6c35a')}" stroke="${ink}" stroke-width="1"/>` : ''}
    ${d('necklace') ? `<path d="M86 166 Q100 178 114 166" fill="none" stroke="${line('#d9a441')}" stroke-width="2"/><circle cx="100" cy="176" r="3" fill="${f('#d9a441')}" stroke="${ink}" stroke-width=".8"/>` : ''}
    ${d('hat') ? `<path d="M60 76 Q64 38 100 38 Q136 38 140 76 Q100 64 60 76 Z" fill="${f('#4a5a6a')}" ${st}/><path d="M50 78 Q100 64 150 78" fill="none" stroke="${ink}" stroke-width="1.6"/>` : ''}
    ${d('pipe') ? `<path d="M110 128 L132 136 L136 128 L142 128 L142 142 L130 144" fill="${f('#b86b45')}" stroke="${ink}" stroke-width="1.4"/>` : ''}
    ${d('scar') ? `<path d="M110 82 L124 92" fill="none" stroke="${line('#b0564a')}" stroke-width="2.4" stroke-linecap="round"/>` : ''}
    ${d('collar') ? `<path d="M80 178 L92 196 L100 180 L108 196 L120 178" fill="none" stroke="${line('#f2e8dc')}" stroke-width="2.2"/>` : ''}
    ${d('ring') ? `<circle cx="60" cy="232" r="5" fill="${f('#d9a441')}" stroke="${ink}" stroke-width="1.2"/>` : ''}
    ${d('glasses') ? `<g fill="none" stroke="${line('#6a5a45')}" stroke-width="1.8"><circle cx="88" cy="99" r="8"/><circle cx="112" cy="99" r="8"/><path d="M96 99 h8"/></g>` : ''}
    ${d('brooch') ? `<circle cx="126" cy="196" r="6" fill="${f('#c9ccd4')}" stroke="${ink}" stroke-width="1.2"/>` : ''}
    ${d('flower') ? `<g transform="translate(70 196)"><circle r="5" fill="${f('#e07a8a')}" stroke="${ink}" stroke-width="1"/><circle r="2" fill="${f('#f3d36b')}"/></g>` : ''}`;
}
// How much of the portrait is in colour: progress through the book since you met them.
export const portraitLevel = (c, p) => (p < c.at ? 0 : Math.min(1, (p - c.at + 0.02) / (1 - c.at + 0.02)));
export function portraitSVG(c, p, { small = false, key = '' } = {}) {
  const L = lookOf(c);
  const shown = new Set((c.details || []).filter((x) => p >= x.at).map((x) => x.key));
  const lv = portraitLevel(c, p);
  const top = 240 - lv * 240;
  const id = 'pc-' + (c.id || 'x').replace(/[^a-z0-9-]/g, '') + (small ? '-s' : '') + key;
  return `<svg viewBox="0 0 200 240" role="img" aria-label="Portrait of ${String(c.name).replace(/"/g, '')}, ${Math.round(lv * 100)}% in colour">
    <defs><clipPath id="${id}"><path ${small ? '' : 'class="cmp-wave"'} d="M0 ${top} q25 -7 50 0 t50 0 t50 0 t50 0 t50 0 t50 0 V260 H0 Z"/></clipPath></defs>
    <g opacity="${(0.28 + 0.6 * Math.min(1, lv * 3)).toFixed(2)}">${figure(L, shown, 'sketch')}</g>
    <g clip-path="url(#${id})">${figure(L, shown, 'colour')}</g>
  </svg>`;
}
export const stageName = (lv) => (lv <= 0 ? 'Not met yet' : lv < 0.25 ? 'A faint sketch' : lv < 0.5 ? 'Taking shape' : lv < 0.8 ? 'Coming into colour' : lv < 1 ? 'Nearly complete' : 'Complete');

// ---------- the relationship web ----------
// Ties between the characters you've met, worked out from their relationships ("Isla's father" names Isla).
const TITLES = new Set(['the', 'old', 'young', 'mr', 'mrs', 'ms', 'miss', 'lady', 'lord', 'sir', 'dame', 'captain', 'doctor', 'dr', 'king', 'queen', 'prince', 'princess', 'father', 'mother', 'aunt', 'uncle', 'sister', 'brother']);
const reEsc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export function ties(comp, p, eps = 0.002) {
  const met = (comp.cast || []).filter((c) => c.at <= p + eps);
  const edges = new Map();
  for (const a of met) {
    for (const l of a.links || []) {
      if (l.at > p + eps) continue;
      const t = ' ' + l.text.toLowerCase().replace(/[’`]/g, "'") + ' ';
      for (const b of met) {
        if (b === a) continue;
        const full = b.name.toLowerCase().replace(/[’`]/g, "'");
        const words = full.split(/\s+/).map((w) => w.replace(/[.,]/g, '')).filter((w) => w.length > 2 && !TITLES.has(w));
        if (![full, ...words].some((n) => new RegExp(`[^\\p{L}]${reEsc(n)}('s)?[^\\p{L}]`, 'u').test(t))) continue;
        const key = [a.id, b.id].sort().join('|');
        const e = edges.get(key) || { a: a.id, b: b.id, labels: [] };
        if (!e.labels.some((x) => x.text === l.text)) e.labels.push({ from: a.id, text: l.text });
        edges.set(key, e);
      }
    }
  }
  return { met, edges: [...edges.values()] };
}
