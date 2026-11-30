// Briefs: turn a non-fiction book you own (PDF or EPUB) into a 15-minute summary, chapter cards,
// key ideas and checked quotes.
// The file is read on this device (pdf.js for PDFs; EPUBs are unzipped by the browser itself).
// Only the book's text is sent to Gemini, with your own key, and only when you press "Make the brief".

import { ask } from './ai.js';

const VENDOR = new URL('vendor/', import.meta.url).href;
const MAX_CHARS = 1_400_000; // about 350k tokens: far more than a typical non-fiction book

// ---------- reading the file ----------
export async function readBook(file, onStep = () => {}) {
  const name = file.name || 'book';
  const isPdf = /\.pdf$/i.test(name) || file.type === 'application/pdf';
  const isEpub = /\.epub$/i.test(name) || file.type === 'application/epub+zip';
  if (!isPdf && !isEpub) throw new Error('Choose a PDF or EPUB file.');
  const buf = await file.arrayBuffer();
  const book = isPdf ? await readPdf(buf, onStep) : await readEpub(buf, onStep);
  const words = book.chapters.reduce((n, c) => n + c.text.split(/\s+/).length, 0);
  if (words < 2000) throw new Error(isPdf ? 'This PDF has almost no text in it. It may be photos of pages, which Briefs can’t read yet.' : 'This EPUB has almost no text in it.');
  const isbn = book.isbn || findIsbn(book.chapters.slice(0, 3).map((c) => c.text).join(' ').slice(0, 40000) + ' ' + (book.pages || []).slice(0, 12).join(' '));
  return { ...book, isbn, words, fileName: name, kind: isPdf ? 'pdf' : 'epub' };
}

// An ISBN printed on the copyright page (or in the EPUB's details) makes the cover lookup exact.
function findIsbn(text) {
  const m = String(text || '').match(/ISBN(?:-1[03])?[:\s]*((?:97[89][\s-]?)?(?:\d[\s-]?){9}[\dX])/i)
    || String(text || '').match(/\b(97[89](?:[\s-]?\d){10})\b/);
  return m ? m[1].replace(/[\s-]/g, '') : '';
}

// PDF: text page by page; chapters from the PDF's own outline when it has one.
async function readPdf(buf, onStep) {
  const pdfjs = await import(VENDOR + 'pdfjs/pdf.min.js');
  pdfjs.GlobalWorkerOptions.workerSrc = VENDOR + 'pdfjs/pdf.worker.min.js';
  let doc;
  try { doc = await pdfjs.getDocument({ data: new Uint8Array(buf), isEvalSupported: false, enableXfa: false }).promise; }
  catch (e) { throw new Error(/password/i.test(e.message) ? 'This PDF is password-protected.' : 'That PDF couldn’t be opened.'); }
  const info = (await doc.getMetadata().catch(() => null))?.info || {};
  const pages = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const tc = await page.getTextContent();
    let text = '';
    for (const it of tc.items) text += (it.str || '') + (it.hasEOL ? '\n' : ' ');
    pages.push(cleanText(text));
    page.cleanup();
    if (i % 10 === 0) onStep({ stage: 'read', p: i / doc.numPages });
  }
  let starts = [];
  try {
    const outline = (await doc.getOutline()) || [];
    const pageOf = async (o) => {
      let dest = o.dest;
      if (typeof dest === 'string') dest = await doc.getDestination(dest);
      if (!Array.isArray(dest) || !dest[0]) return null;
      return typeof dest[0] === 'number' ? dest[0] : await doc.getPageIndex(dest[0]);
    };
    // Many books nest their chapters inside parts ("Part One" › "Chapter 1"…). Open those up, so every
    // chapter gets its own card; but don't break real chapters into their sub-headings.
    const few = outline.length < 8;
    const walk = async (items, depth) => {
      for (const o of items) {
        const kids = o.items || [];
        const title = (o.title || '').trim();
        const opens = depth < 2 && kids.length >= 2 && !CHAPTER.test(title) && ((few && depth === 0) || PART.test(title) || kids.some((k) => CHAPTER.test((k.title || '').trim())));
        const idx = await pageOf(o).catch(() => null);
        if (idx != null) starts.push({ title, page: idx, part: opens });
        if (opens) await walk(kids, depth + 1);
      }
    };
    await walk(outline, 0);
  } catch { starts = []; }
  starts = starts.sort((a, b) => a.page - b.page);
  // a part and its first chapter on the same page: keep the chapter
  starts = starts.filter((s, i, a) => s.title && !(s.part && a[i + 1] && a[i + 1].page === s.page) && (i === 0 || s.page > a[i - 1].page || !a[i - 1].part));
  starts = starts.filter((s, i, a) => i === 0 || s.page > a[i - 1].page);
  let chapters;
  if (starts.length >= 3) {
    chapters = starts.map((s, i) => ({ title: s.title, from: s.page, to: (starts[i + 1]?.page ?? pages.length) - 1 }))
      .map((c) => ({ title: c.title, page: c.from + 1, text: pages.slice(c.from, c.to + 1).map((t, k) => `⟦p. ${c.from + k + 1}⟧ ${t}`).join('\n') }));
    if (starts[0].page > 2) chapters.unshift({ title: '', page: 1, text: pages.slice(0, starts[0].page).map((t, k) => `⟦p. ${k + 1}⟧ ${t}`).join('\n'), front: true });
  } else {
    // No outline: one block with page markers; Gemini finds the chapters.
    chapters = [{ title: '', page: 1, text: pages.map((t, k) => `⟦p. ${k + 1}⟧ ${t}`).join('\n'), whole: true }];
  }
  let coverBlob = null;
  try { // the first page, as a picture: used as the cover if none is found online
    const page = await doc.getPage(1);
    const v1 = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: Math.min(3, 700 / v1.width) });
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(viewport.width); canvas.height = Math.round(viewport.height);
    await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
    coverBlob = await new Promise((res) => canvas.toBlob(res, 'image/jpeg', 0.85));
  } catch { coverBlob = null; }
  doc.destroy();
  return { title: cleanMeta(info.Title), author: cleanMeta(info.Author), pages, pageCount: pages.length, chapters: dropBackMatter(chapters), structured: starts.length >= 3, coverBlob };
}

// EPUB: a zip of web pages. Read the reading order (spine) and the table of contents.
async function readEpub(buf, onStep) {
  const zip = unzip(buf);
  const read = async (path) => new TextDecoder().decode(await zip.get(decodeURIComponent(path).replace(/^\//, '')));
  if (!zip.has('META-INF/container.xml')) throw new Error('That EPUB file looks damaged.');
  if (zip.has('META-INF/encryption.xml') && /EncryptedData/.test(await read('META-INF/encryption.xml')) && !/obfuscation/i.test(await read('META-INF/encryption.xml'))) {
    throw new Error('This EPUB is copy-protected (DRM), so its text can’t be read. Books from Kindle or Apple Books are usually protected.');
  }
  const xml = (s) => new DOMParser().parseFromString(s, 'application/xml');
  const container = xml(await read('META-INF/container.xml'));
  const opfPath = container.querySelector('rootfile')?.getAttribute('full-path');
  if (!opfPath) throw new Error('That EPUB file looks damaged.');
  const base = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';
  const resolve = (from, href) => {
    const parts = (from + href.split('#')[0]).split('/');
    const out = [];
    for (const p of parts) { if (p === '..') out.pop(); else if (p && p !== '.') out.push(p); }
    return out.join('/');
  };
  const opf = xml(await read(opfPath));
  const meta = (tag) => [...opf.getElementsByTagName('*')].find((e) => e.localName === tag)?.textContent?.trim() || '';
  const manifest = {};
  for (const it of [...opf.getElementsByTagName('*')].filter((e) => e.localName === 'item')) {
    manifest[it.getAttribute('id')] = { href: resolve(base, it.getAttribute('href') || ''), type: it.getAttribute('media-type') || '', props: it.getAttribute('properties') || '' };
  }
  const spine = [...opf.getElementsByTagName('*')].filter((e) => e.localName === 'itemref').map((e) => manifest[e.getAttribute('idref')]).filter(Boolean);
  // Chapter titles from the table of contents (EPUB 3 nav, or EPUB 2 NCX).
  const titles = {};
  const nav = Object.values(manifest).find((m) => /\bnav\b/.test(m.props));
  const ncx = Object.values(manifest).find((m) => m.type === 'application/x-dtbncx+xml');
  try {
    if (nav) {
      const d = new DOMParser().parseFromString(await read(nav.href), 'application/xhtml+xml');
      const tocNav = [...d.getElementsByTagName('nav')].find((n) => /toc/.test(n.getAttribute('epub:type') || n.getAttributeNS('http://www.idpf.org/2007/ops', 'type') || '')) || d.getElementsByTagName('nav')[0];
      for (const a of tocNav ? tocNav.getElementsByTagName('a') : []) { const f = resolve(nav.href.slice(0, nav.href.lastIndexOf('/') + 1), a.getAttribute('href') || ''); titles[f] ||= a.textContent.trim(); }
    } else if (ncx) {
      const d = xml(await read(ncx.href));
      for (const np of [...d.getElementsByTagName('*')].filter((e) => e.localName === 'navPoint')) {
        const label = [...np.getElementsByTagName('*')].find((e) => e.localName === 'text')?.textContent.trim();
        const src = [...np.getElementsByTagName('*')].find((e) => e.localName === 'content')?.getAttribute('src');
        if (label && src) { const f = resolve(ncx.href.slice(0, ncx.href.lastIndexOf('/') + 1), src); titles[f] ||= label; }
      }
    }
  } catch { /* no table of contents: headings are used instead */ }
  const chapters = [];
  let i = 0;
  for (const item of spine) {
    i++;
    if (!/html/.test(item.type) || !zip.has(item.href)) continue;
    const html = await read(item.href);
    let d = new DOMParser().parseFromString(html, 'application/xhtml+xml');
    if (d.getElementsByTagName('parsererror').length) d = new DOMParser().parseFromString(html, 'text/html');
    const body = d.getElementsByTagName('body')[0];
    if (!body) continue;
    const blocks = [...body.querySelectorAll('h1,h2,h3,h4,p,li,blockquote,pre')].filter((el) => !el.querySelector('p,li'));
    const text = cleanText((blocks.length ? blocks.map((b) => b.textContent) : [body.textContent]).join('\n\n'));
    const heading = body.querySelector('h1,h2,h3')?.textContent?.trim() || '';
    const title = titles[item.href] || heading;
    const words = text.split(/\s+/).length;
    if (!titles[item.href] && words < 400) continue;               // cover, copyright, dedication…
    if (!titles[item.href] && chapters.length && !heading) chapters[chapters.length - 1].text += '\n\n' + text; // continuation file
    else chapters.push({ title, text });
    if (i % 5 === 0) onStep({ stage: 'read', p: i / spine.length });
  }
  // The cover image: marked as "cover-image" (EPUB 3), named in <meta name="cover"> (EPUB 2), or an item called cover.
  let coverBlob = null;
  try {
    const coverMetaId = [...opf.getElementsByTagName('*')].find((e) => e.localName === 'meta' && e.getAttribute('name') === 'cover')?.getAttribute('content');
    const img = Object.values(manifest).find((m) => /\bcover-image\b/.test(m.props))
      || (coverMetaId && manifest[coverMetaId])
      || Object.values(manifest).find((m) => /^image\//.test(m.type) && /cover/i.test(m.href));
    if (img && /^image\//.test(img.type) && zip.has(img.href)) coverBlob = new Blob([await zip.get(img.href)], { type: img.type });
  } catch { coverBlob = null; }
  const ids = [...opf.getElementsByTagName('*')].filter((e) => e.localName === 'identifier').map((e) => e.textContent).join(' ');
  return { title: meta('title'), author: meta('creator'), pages: null, pageCount: null, chapters: dropBackMatter(chapters), structured: chapters.length >= 3, coverBlob, isbn: findIsbn('ISBN ' + ids.replace(/urn:isbn:/gi, '')) || '' };
}

const PART = /^(part|book|section|the (first|second|third|fourth|fifth|\d+(st|nd|rd|th)) law|\d+(st|nd|rd|th) law|advanced)\b/i;
const CHAPTER = /^(chapter\b|\d+[.:)\s-])/i;
const BACK = /^(contents|table of contents|copyright|acknowledg|index|about the authors?|also by|dedication|cover|title page|notes|endnotes|bibliography|references|further reading|praise for|permissions|credits|newsletter)/i;
function dropBackMatter(chs) {
  return chs.filter((c) => !BACK.test((c.title || '').trim()) && c.text.split(/\s+/).length > 60);
}
const cleanMeta = (s) => (s && !/^(untitled|microsoft word|document\d*|\s*)$/i.test(s.trim()) ? s.trim() : '');
function cleanText(t) {
  return String(t || '').replace(/­/g, '').replace(/([A-Za-z])-\s*\n\s*([a-z])/g, '$1$2').replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

// Minimal zip reader (EPUBs are zips). Uses the browser's own decompression.
function unzip(buf) {
  const dv = new DataView(buf);
  let eocd = -1;
  for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 66000); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('That EPUB file looks damaged.');
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const entries = new Map();
  const dec = new TextDecoder();
  for (let n = 0; n < count && dv.getUint32(p, true) === 0x02014b50; n++) {
    const method = dv.getUint16(p + 10, true), size = dv.getUint32(p + 20, true);
    const nameLen = dv.getUint16(p + 28, true), extra = dv.getUint16(p + 30, true), comment = dv.getUint16(p + 32, true);
    const local = dv.getUint32(p + 42, true);
    entries.set(dec.decode(new Uint8Array(buf, p + 46, nameLen)), { method, size, local });
    p += 46 + nameLen + extra + comment;
  }
  return {
    has: (name) => entries.has(name),
    async get(name) {
      const e = entries.get(name);
      if (!e) throw new Error('Missing ' + name);
      const start = e.local + 30 + dv.getUint16(e.local + 26, true) + dv.getUint16(e.local + 28, true);
      const data = new Uint8Array(buf, start, e.size);
      if (e.method === 0) return data;
      if (e.method !== 8 || typeof DecompressionStream === 'undefined') throw new Error('This browser can’t open EPUB files. Try a PDF, or update your browser.');
      return new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());
    },
  };
}

// ---------- making the brief ----------
function bookForPrompt(book) {
  let out = '', n = 0;
  for (const c of book.chapters) {
    out += c.whole ? c.text : `\n\n=== ${c.front ? 'Front matter' : `Chapter ${++n}${c.title ? ': ' + c.title : ''}`} ===\n${c.text}`;
  }
  return out.length > MAX_CHARS ? out.slice(0, MAX_CHARS) + '\n\n[The rest of the book was cut to fit.]' : out;
}

function parseJSON(text) {
  const t = String(text).replace(/^﻿/, '').replace(/^```(?:json)?\s*|\s*```$/g, '').trim();
  try { return JSON.parse(t); } catch { /* fall through */ }
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a >= 0 && b > a) return JSON.parse(t.slice(a, b + 1));
  throw new Error('not json');
}

// Pull every complete {...} object out of a list in a damaged answer, e.g. "chapters": [ {...}, {...}, garbage
function salvage(text, key) {
  const t = String(text);
  let i = t.indexOf(`"${key}"`);
  if (i < 0) return [];
  i = t.indexOf('[', i);
  if (i < 0) return [];
  const found = [];
  let depth = 0, start = -1, inStr = false, esc = false;
  for (let k = i + 1; k < t.length; k++) {
    const ch = t[k];
    if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{') { if (depth === 0) start = k; depth++; }
    else if (ch === '}' && depth > 0) {
      depth--;
      if (depth === 0 && start >= 0) { try { found.push(JSON.parse(t.slice(start, k + 1))); } catch { /* skip a broken one */ } start = -1; }
    } else if (ch === ']' && depth === 0) break;
  }
  return found;
}

// Ask for JSON in a fixed shape. If the answer comes back garbled (it occasionally does on long answers),
// try once more, a little more carefully; then keep whatever complete parts there are.
async function askJSON(prompt, opts, listKey) {
  const raws = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    const raw = await ask(prompt, undefined, { ...opts, json: true, temperature: attempt ? 0.2 : opts.temperature });
    raws.push(raw);
    try { return parseJSON(raw); } catch { /* try again */ }
  }
  if (listKey) {
    for (const raw of raws) { const part = salvage(raw, listKey); if (part.length) return { [listKey]: part, partial: true }; }
  }
  throw new Error('The AI’s answer came back garbled twice. This happens now and then; please try again in a minute.');
}

// Gemini keeps to these shapes exactly, which avoids most garbled answers.
const S = (type, extra = {}) => ({ type, ...extra });
const CHAPTER_SCHEMA = (withPage) => S('OBJECT', {
  properties: { chapters: S('ARRAY', { items: S('OBJECT', {
    properties: {
      title: S('STRING'), summary: S('STRING'), keep: S('STRING'), leftOut: S('STRING'), outcome: S('STRING'),
      points: S('ARRAY', { items: S('OBJECT', { properties: { title: S('STRING'), text: S('STRING') }, required: ['title', 'text'] }) }),
      stories: S('ARRAY', { items: S('OBJECT', { properties: { title: S('STRING'), text: S('STRING'), shows: S('STRING') }, required: ['title', 'text'] }) }),
      actions: S('ARRAY', { items: S('STRING') }),
      ...(withPage ? { page: S('INTEGER') } : {}),
    },
    required: ['title', 'summary', 'points', 'outcome', 'keep'],
  }) }) },
  required: ['chapters'],
});
const SUMMARY_SCHEMA = S('OBJECT', {
  properties: {
    title: S('STRING'), author: S('STRING'), forWhom: S('STRING'),
    summary: S('ARRAY', { items: S('OBJECT', { properties: { heading: S('STRING'), paragraphs: S('ARRAY', { items: S('STRING') }) }, required: ['heading', 'paragraphs'] }) }),
    ideas: S('ARRAY', { items: S('OBJECT', { properties: { title: S('STRING'), idea: S('STRING'), try: S('STRING') }, required: ['title', 'idea', 'try'] }) }),
    quotes: S('ARRAY', { items: S('STRING') }),
  },
  required: ['summary', 'ideas', 'quotes'],
});
const PLAN_SCHEMA = S('OBJECT', {
  properties: {
    start: S('STRING'),
    plan: S('ARRAY', { items: S('OBJECT', { properties: { text: S('STRING'), why: S('STRING'), when: S('STRING', { enum: ['today', 'week', 'habit'] }), chapter: S('INTEGER') }, required: ['text', 'when'] }) }),
  },
  required: ['plan'],
});

// Chapter cards are made a few chapters at a time, sending only those chapters' text.
// Deep cards are long, so four chapters per request at most.
function chapterBatches(book) {
  const real = book.chapters.filter((c) => !c.front && !c.whole);
  const batches = [];
  let cur = [], chars = 0;
  real.forEach((c, i) => {
    if (cur.length && (cur.length >= 3 || chars + c.text.length > 250_000)) { batches.push(cur); cur = []; chars = 0; }
    cur.push({ ...c, n: i + 1 }); chars += c.text.length;
  });
  if (cur.length) batches.push(cur);
  return batches;
}

const STYLE = 'Write in clear, warm, plain British English for a smart reader who finds non-fiction hard going. No jargon unless you explain it. Never invent facts, studies, numbers or examples that are not in the book.';
const DEEP_SPEC = (withPage) => `Write each chapter for someone who will NOT read the book, so they miss nothing that matters.
Cover the WHOLE chapter, from start to end, following the author's own order and sub-headings. Never skip an idea, a step, a rule or a section, even a short one: every distinct idea in the chapter gets its own point.
Compress only repetition. When the author makes the same point several times, or gives several examples of the same idea, state the idea once, keep the single best example, and say briefly that there are more (for example "He gives two more examples, from a nurse and a football coach"). Leave out only true filler: the author promoting themselves or other products, and padding that adds nothing new.
Keep the claims, the reasoning, the evidence (studies and data, with the numbers when the book gives them), and the best stories and examples.

For each chapter return:
- "title": the chapter's title (short; no "Chapter 3:" prefix)
- "summary": 60 to 100 words, "in short": what the chapter is about and why it matters
- "points": one point for each distinct idea, in the chapter's order, as many as the chapter really has (usually 4 to 10). Each has a short "title" and a "text" of 2 to 5 sentences explaining the point with its reasoning and evidence.
- "stories": the 1 to 3 best stories, case studies or examples, retold fully enough to make sense on their own (who, what happened, the result), 80 to 180 words each, with "shows": one sentence on what it proves. Use [] if the chapter has none worth keeping.
- "outcome": 2 or 3 sentences: what the reader really gets from this chapter, the change in thinking or behaviour it argues for.
- "actions": 0 to 5 specific things the chapter recommends doing, each starting with a verb and saying how or when (for example "Before checking your phone each morning, write down the one task that matters most"). Use [] if the chapter recommends nothing practical.
- "keep": one sentence, the single idea worth remembering
- "leftOut": one short sentence on what was compressed or left out (repeated examples, filler), or "" if nothing was
${withPage ? '- "page": the page number where it starts, from the page markers\n' : ''}Aim for 700 to 1,300 words per chapter in total, more for chapters with more substance, less for thin ones.`;

const cleanChapter = (c, fallback = {}) => ({
  title: String(c.title || fallback.title || 'Untitled').replace(/^chapter\s+\w+[:.\s-]*/i, '').trim() || String(c.title || fallback.title || 'Untitled'),
  summary: String(c.summary || '').trim(),
  points: (c.points || []).filter((x) => x && x.text).map((x) => ({ title: String(x.title || '').trim(), text: String(x.text).trim() })),
  stories: (c.stories || []).filter((x) => x && x.text).map((x) => ({ title: String(x.title || '').trim(), text: String(x.text).trim(), shows: String(x.shows || '').trim() })),
  outcome: String(c.outcome || '').trim(),
  actions: (c.actions || []).map((x) => String(x).trim()).filter(Boolean),
  keep: String(c.keep || '').trim(),
  leftOut: String(c.leftOut || '').trim(),
  page: Number(c.page) || fallback.page || null,
  deep: true,
  v: 3,
});

// A PDF without a table of contents: ask only WHERE each chapter starts (a short answer, so nothing is
// dropped), then cut the book there. Every chapter then gets its own card.
const MAP_SCHEMA = S('OBJECT', { properties: { chapters: S('ARRAY', { items: S('OBJECT', { properties: { title: S('STRING'), page: S('INTEGER') }, required: ['title', 'page'] }) }) }, required: ['chapters'] });
async function findChapters(book, about, onWait) {
  const pages = book.pages || [];
  if (pages.length < 8) return false;
  const heads = pages.map((t, i) => `⟦p. ${i + 1}⟧ ${i < 14 ? t.slice(0, 3000) : t.slice(0, 350)}`).join('\n');
  const prompt = `Below is ${about}: the start of every page (the first pages in full, to show the contents page). Page markers look like ⟦p. 12⟧.
List EVERY chapter of the book in order, with the page number (from the markers) where it starts. Include the introduction and the conclusion if they have real content. Do not list parts or section dividers, the contents page, acknowledgements, notes, appendices of references, or the index. If the book has no chapters, list its main sections instead.
Return JSON only: {"chapters":[{"title":"","page":1}]}

PAGES:
${heads}`;
  let out;
  try { out = await askJSON(prompt, { temperature: 0.1, maxTokens: 4000, onWait, schema: MAP_SCHEMA }, 'chapters'); } catch { out = { chapters: [] }; }
  let starts = (out.chapters || []).map((c) => ({ title: String(c.title || '').replace(/^chapter\s+\w+[:.\s-]*/i, '').trim(), page: Number(c.page) - 1 }))
    .filter((c) => c.page >= 0 && c.page < pages.length).sort((a, b) => a.page - b.page).filter((c, i, a) => i === 0 || c.page > a[i - 1].page);
  if (starts.length < 3) { // no luck: parts of about 20 pages, so nothing is squeezed
    const per = 20; starts = [];
    for (let p = 0; p < pages.length; p += per) starts.push({ title: `Pages ${p + 1}–${Math.min(pages.length, p + per)}`, page: p });
  }
  book.chapters = dropBackMatter(starts.map((s, i) => {
    const to = (starts[i + 1]?.page ?? pages.length) - 1;
    return { title: s.title, page: s.page + 1, text: pages.slice(s.page, to + 1).map((t, k) => `⟦p. ${s.page + k + 1}⟧ ${t}`).join('\n') };
  }));
  return book.chapters.length > 0;
}

// Chapter cards, in depth. Used for new briefs and for deepening older ones.
async function makeChapters(book, about, onStep, onWait) {
  const chapters = [];
  if (book.chapters.some((c) => c.whole) && book.pages?.length) { onStep({ stage: 'chapters' }); await findChapters(book, about, onWait); }
  const batches = chapterBatches(book);
  if (batches.length) {
    let done = 0;
    for (const batch of batches) {
      onStep({ stage: 'chapters', done, total: batches.reduce((n, x) => n + x.length, 0) });
      const part = batch.map((c) => `\n\n=== Chapter ${c.n}${c.title ? ': ' + c.title : ''} ===\n${c.text}`).join('').slice(0, MAX_CHARS);
      const prompt = `You are summarising ${about} for a reading app. ${STYLE}

Below are chapters ${batch[0].n} to ${batch[batch.length - 1].n} of the book. Write exactly one card for each of these ${batch.length} chapters, in order, and never merge two chapters into one card:
${batch.map((c) => `${c.n}. ${c.title || '(untitled)'}`).join('\n')}

${DEEP_SPEC(false)}
Return JSON only: {"chapters":[{"title":"","summary":"","points":[{"title":"","text":""}],"stories":[{"title":"","text":"","shows":""}],"outcome":"","actions":[""],"keep":"","leftOut":""}]}

CHAPTERS:
${part}`;
      const out = await askJSON(prompt, { temperature: 0.4, maxTokens: 16000, onWait, schema: CHAPTER_SCHEMA(false) }, 'chapters');
      const cards = (out.chapters || []).filter((c) => c && (c.summary || c.points?.length));
      batch.forEach((c, k) => {
        chapters.push(cards[k] ? cleanChapter(cards[k], c)
          : { title: c.title || `Part ${c.n}`, summary: 'This chapter’s card couldn’t be written this time. Make the chapters again to try once more.', points: [], stories: [], outcome: '', actions: [], keep: '', leftOut: '', page: c.page || null, missing: true });
      });
      done += batch.length;
    }
  } else {
    onStep({ stage: 'chapters' });
    const prompt = `You are summarising ${about} for a reading app. ${STYLE}

The book is not divided for you. Find its own chapters (or parts, if it has no chapters) from the text, in order. Page markers look like ⟦p. 12⟧. Skip front and back matter (contents, acknowledgements, notes, index).

${DEEP_SPEC(!!book.pages)}
Return JSON only: {"chapters":[{"title":"","summary":"","points":[{"title":"","text":""}],"stories":[{"title":"","text":"","shows":""}],"outcome":"","actions":[""],"keep":"","leftOut":""${book.pages ? ',"page":0' : ''}}]}

BOOK TEXT:
${bookForPrompt(book)}`;
    const out = await askJSON(prompt, { temperature: 0.4, maxTokens: 32000, onWait, schema: CHAPTER_SCHEMA(!!book.pages) }, 'chapters');
    (out.chapters || []).filter((c) => c && (c.summary || c.points?.length)).forEach((c, i) => chapters.push(cleanChapter(c, { title: `Part ${i + 1}` })));
  }
  return chapters;
}

// One checklist for the whole book, built from the chapters' recommended actions (a small request).
async function makeActionPlan(chapters, about, onWait) {
  const material = chapters.map((c, i) => `Chapter ${i + 1}: ${c.title}\nOutcome: ${c.outcome}\nActions:\n${c.actions.map((x) => '- ' + x).join('\n') || '- (none)'}`).join('\n\n');
  if (!chapters.some((c) => c.actions.length)) return { start: '', plan: [] };
  const prompt = `You are turning ${about} into a practical action plan for a reading app. ${STYLE}

From the chapter outcomes and actions below, write ONE checklist for the whole book: 8 to 15 items, merging duplicates, most useful first. Each item:
- "text": one specific thing to do, starting with a verb, saying how or when
- "why": one short sentence on what it achieves, from the book
- "when": "today" (a one-off you can do today), "week" (a one-off for this week) or "habit" (something to repeat)
- "chapter": the chapter number it comes from
Also "start": the single best first step, in one sentence.
Only use actions the book actually recommends. Return JSON only: {"start":"","plan":[{"text":"","why":"","when":"today","chapter":1}]}

CHAPTERS:
${material}`;
  const out = await askJSON(prompt, { temperature: 0.3, maxTokens: 6000, onWait, schema: PLAN_SCHEMA }, 'plan');
  return {
    start: String(out.start || '').trim(),
    plan: (out.plan || []).filter((x) => x && x.text).map((x) => ({ text: String(x.text).trim(), why: String(x.why || '').trim(), when: ['today', 'week', 'habit'].includes(x.when) ? x.when : 'week', chapter: Number(x.chapter) || null })),
  };
}

export async function makeBrief(book, { title, author }, onStep = () => {}) {
  const text = bookForPrompt(book);
  const about = `the book "${title || 'Untitled'}"${author ? ` by ${author}` : ''}`;
  const onWait = (s) => onStep({ stage: 'wait', seconds: s });

  // 1. Chapters, in depth
  const chapters = await makeChapters(book, about, onStep, onWait);

  // 2. The 15-minute summary, key ideas and quotes
  onStep({ stage: 'summary' });
  const sumPrompt = `You are writing a brief of ${about} for a reading app, so someone can understand the book in about 15 minutes. ${STYLE}

Return JSON only, in this shape:
{"title":"","author":"","summary":[{"heading":"","paragraphs":[""]}],"ideas":[{"title":"","idea":"","try":""}],"quotes":[""],"forWhom":""}

- "title" and "author": as printed in the book.
- "summary": 2,200 to 2,600 words in 5 to 7 sections with short, plain headings. Start with "The big idea", end with "What to take away". Explain the argument, the best evidence and examples the book uses, and where it is strongest and weakest.
- "ideas": the 6 to 8 key ideas. "idea" is one or two sentences; "try" is one practical thing to do this week, based on the book.
- "quotes": 8 of the book's most memorable sentences, copied EXACTLY, word for word, from the text below (each 8 to 45 words). Do not paraphrase, shorten or join sentences.
- "forWhom": one sentence on who would get most from reading the whole book.

BOOK TEXT:
${text}`;
  const out = await askJSON(sumPrompt, { temperature: 0.5, maxTokens: 12000, onWait, schema: SUMMARY_SCHEMA }, 'summary');
  out.ideas ||= []; out.quotes ||= [];

  // 3. The action plan, from the chapters
  onStep({ stage: 'plan' });
  const plan = await makeActionPlan(chapters, about, onWait).catch(() => ({ start: '', plan: [] }));

  // 4. Check every quote against the actual text; keep only the ones that are really in the book.
  onStep({ stage: 'quotes' });
  const quotes = verifyQuotes(out.quotes || [], book);
  return {
    v: 2,
    createdAt: new Date().toISOString(),
    source: { file: book.fileName, kind: book.kind, pages: book.pageCount, words: book.words },
    detected: { title: String(out.title || '').trim(), author: String(out.author || '').trim() },
    forWhom: String(out.forWhom || '').trim(),
    summary: (out.summary || []).filter((s) => s && s.paragraphs?.length).map((s) => ({ h: String(s.heading || '').trim(), ps: s.paragraphs.map((p) => String(p).trim()).filter(Boolean) })),
    chapters,
    plan: plan.plan, planStart: plan.start,
    ideas: (out.ideas || []).filter((x) => x && x.idea).map((x) => ({ title: String(x.title || '').trim(), text: String(x.idea).trim(), try: String(x.try || '').trim() })),
    quotes,
    read: [],
  };
}

// Deepen a brief made before chapters went in depth: new chapter cards and an action plan; the summary,
// ideas, quotes, marks and progress are kept.
export async function deepenBrief(book, { title, author }, onStep = () => {}) {
  const about = `the book "${title || 'Untitled'}"${author ? ` by ${author}` : ''}`;
  const onWait = (s) => onStep({ stage: 'wait', seconds: s });
  const chapters = await makeChapters(book, about, onStep, onWait);
  onStep({ stage: 'plan' });
  const plan = await makeActionPlan(chapters, about, onWait).catch(() => ({ start: '', plan: [] }));
  return { chapters, plan: plan.plan, planStart: plan.start };
}

// The book's text, kept on this device only (never synced or uploaded), so a brief can be improved later
// without choosing the file again.
const TEXT_DB = 'bibliophile-booktext';
function textDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(TEXT_DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore('books');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
export async function saveBookText(bookId, book) {
  try {
    const d = await textDb();
    const { coverBlob, ...rest } = book;
    await new Promise((res, rej) => { const tx = d.transaction('books', 'readwrite'); tx.objectStore('books').put(rest, bookId); tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
  } catch { /* storage full or blocked: the brief still works */ }
}
export async function loadBookText(bookId) {
  try {
    const d = await textDb();
    return await new Promise((res) => { const r = d.transaction('books').objectStore('books').get(bookId); r.onsuccess = () => res(r.result || null); r.onerror = () => res(null); });
  } catch { return null; }
}
export async function forgetBookText(bookId) {
  try { const d = await textDb(); d.transaction('books', 'readwrite').objectStore('books').delete(bookId); } catch {}
}

// ---------- asking the book a question ----------
// The book is split into short labelled passages (a page, or part of a chapter). The passages that best match
// the question are found on this device; only those, with the brief's chapter outline, go to Gemini.
const STOP = new Set('the a an and or but of to in on at for with from by as is are was were be been it its this that these those what which who whom how why when where does do did about into than then there their they them you your i me my we our us he she his her not no can could would should will just also very more most such only'.split(' '));
const stem = (w) => w.replace(/(ingly|edly|ing|ed|ies|es|s|ly)$/, '') || w;
const words = (t) => String(t).toLowerCase().replace(/[’']/g, '').split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !STOP.has(w)).map(stem);

function passages(book) {
  const out = [];
  if (book.pages) {
    book.pages.forEach((t, i) => {
      for (let k = 0; k < t.length; k += 1800) out.push({ label: `p. ${i + 1}`, page: i + 1, text: t.slice(k, k + 2000) });
    });
  } else {
    book.chapters.forEach((c, ci) => {
      const label = c.title || `Part ${ci + 1}`;
      let buf = '';
      for (const para of c.text.split(/\n\n+/)) {
        if (buf && buf.length + para.length > 1800) { out.push({ label, chapter: label, text: buf }); buf = ''; }
        buf += (buf ? '\n\n' : '') + para;
      }
      if (buf) out.push({ label, chapter: label, text: buf });
    });
  }
  return out.filter((x) => x.text.trim().length > 80);
}

function bestPassages(book, question, n = 12) {
  const all = passages(book);
  const q = [...new Set(words(question))];
  if (!q.length) return [];
  const df = Object.fromEntries(q.map((w) => [w, 0]));
  const tfs = all.map((x) => {
    const tf = {};
    for (const w of words(x.text)) if (w in df) tf[w] = (tf[w] || 0) + 1;
    for (const w of Object.keys(tf)) df[w]++;
    return tf;
  });
  const N = all.length;
  const scored = all.map((x, i) => {
    let sc = 0;
    for (const w of q) if (tfs[i][w]) sc += (1 + Math.log(tfs[i][w])) * Math.log(1 + N / (df[w] || 1));
    return { x, i, sc };
  }).filter((r) => r.sc > 0).sort((a, b) => b.sc - a.sc).slice(0, n);
  return scored.sort((a, b) => a.i - b.i).map((r) => r.x); // in book order
}

const ASK_SCHEMA = S('OBJECT', {
  properties: {
    answer: S('STRING'), found: S('BOOLEAN'),
    quotes: S('ARRAY', { items: S('OBJECT', { properties: { text: S('STRING'), label: S('STRING') }, required: ['text'] }) }),
  },
  required: ['answer', 'found'],
});

export async function askBook(book, brief, question, { title, author }, onWait) {
  const picked = bestPassages(book, question);
  const outline = (brief.chapters || []).map((c, i) => `${i + 1}. ${c.title}: ${c.summary}`).join('\n');
  const prompt = `You answer questions about the book "${title || 'Untitled'}"${author ? ` by ${author}` : ''} for its reader. ${STYLE}

Answer the question using ONLY the passages from the book below (and the chapter outline for orientation). Be specific: give the book's actual advice, reasons and examples. When you use a passage, mention where it is, like (p. 42) or (in "Chapter title"). If the passages don't answer it, say plainly that the book doesn't seem to cover it, set "found" to false, and suggest the nearest thing it does say.
Write 80 to 250 words, in short paragraphs separated by a blank line.
Also return up to 3 "quotes": sentences copied EXACTLY, word for word, from the passages that best support the answer, each with its "label".

QUESTION: ${question}

CHAPTER OUTLINE:
${outline || '(none)'}

PASSAGES:
${picked.length ? picked.map((x) => `[${x.label}]\n${x.text}`).join('\n\n---\n\n') : '(no passages matched the question\'s words)'}`;
  const out = await askJSON(prompt, { temperature: 0.3, maxTokens: 3000, onWait, schema: ASK_SCHEMA });
  const quotes = verifyQuotes((out.quotes || []).map((x) => x?.text || ''), book);
  return { answer: String(out.answer || '').trim(), found: out.found !== false, quotes, used: picked.length };
}

// ---------- checking quotes ----------
const norm = (s) => String(s).toLowerCase()
  .replace(/[‘’‛′]/g, "'").replace(/[“”„″]/g, '"').replace(/[‐‑‒–—―]/g, '-')
  .replace(/⟦p\. \d+⟧/g, ' ').replace(/([a-z])-\s+([a-z])/g, '$1$2')
  .replace(/[^a-z0-9']+/g, ' ').replace(/\s+/g, ' ').trim();

export function verifyQuotes(quotes, book) {
  const parts = book.pages ? book.pages.map((t, i) => ({ text: norm(t), page: i + 1 })) : book.chapters.map((c, i) => ({ text: norm(c.text), chapter: c.title || `Part ${i + 1}` }));
  let all = '';
  const starts = parts.map((p) => { const s = all.length; all += p.text + ' '; return s; });
  const out = [];
  for (const q of quotes) {
    const text = String(q || '').replace(/^["“'‘]+|["”'’]+$/g, '').trim();
    const n = norm(text);
    if (n.split(' ').length < 6) continue;
    const at = all.indexOf(n);
    if (at < 0) continue; // not found word for word: leave it out rather than risk a made-up quote
    let k = 0; while (k + 1 < starts.length && starts[k + 1] <= at) k++;
    if (!out.some((o) => norm(o.text) === n)) out.push({ text, page: parts[k].page || null, chapter: parts[k].chapter || '' });
  }
  return out;
}
