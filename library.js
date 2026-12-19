// Searching the sources: when the chosen sources are too big to send whole,
// each message gets the passages most related to it instead (like NotebookLM).
// Text is extracted once (PDFs with pdf.js) and kept on the device; the search
// itself is a small keyword index (BM25) built in memory.

const CHUNK = 1500; // characters per passage
const indexes = new Map(); // source id -> { chunks, tfs, lens }

let pdfjs;
async function loadPdfjs() {
  if (!pdfjs) {
    pdfjs = await import("./vendor/pdfjs/pdf.min.mjs?v=202612191617");
    pdfjs.GlobalWorkerOptions.workerSrc = new URL("./vendor/pdfjs/pdf.worker.min.mjs", import.meta.url).href;
  }
  return pdfjs;
}

// Plain text of a PDF, page by page. Scanned PDFs (images only) come out nearly empty.
export async function pdfToText(buf, onPage) {
  const lib = await loadPdfjs();
  const doc = await lib.getDocument({
    data: new Uint8Array(buf.slice(0)),
    cMapUrl: new URL("./vendor/pdfjs/cmaps/", import.meta.url).href,
    cMapPacked: true,
    standardFontDataUrl: new URL("./vendor/pdfjs/standard_fonts/", import.meta.url).href,
  }).promise;
  const pages = [];
  try {
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      const content = await page.getTextContent();
      let line = "";
      const lines = [];
      for (const item of content.items) {
        line += item.str;
        if (item.hasEOL) {
          lines.push(line);
          line = "";
        } else if (item.str && !item.str.endsWith(" ")) {
          line += " ";
        }
      }
      if (line) lines.push(line);
      pages.push(lines.join("\n").replace(/[ \t]+/g, " ").trim());
      page.cleanup();
      onPage?.(n, doc.numPages);
    }
  } finally {
    doc.destroy();
  }
  return pages.join("\n\n");
}

// ---------- chunking ----------

function chunkText(text) {
  const paras = text.split(/\n\s*\n/);
  const chunks = [];
  let cur = "";
  for (let p of paras) {
    p = p.trim();
    if (!p) continue;
    while (p.length > CHUNK * 1.5) {
      // A very long paragraph: cut at a sentence end near the limit.
      const cut = Math.max(p.lastIndexOf(". ", CHUNK), p.lastIndexOf("\n", CHUNK), CHUNK * 0.6);
      chunks.push((cur ? cur + "\n\n" : "") + p.slice(0, cut + 1).trim());
      cur = "";
      p = p.slice(cut + 1).trim();
    }
    if (cur && cur.length + p.length > CHUNK) {
      chunks.push(cur);
      cur = p;
    } else {
      cur = cur ? cur + "\n\n" + p : p;
    }
  }
  if (cur) chunks.push(cur);
  return chunks;
}

// ---------- tokens (Hebrew and English) ----------

const STOP = new Set(
  "the a an and or of to in on for with is are was were be been it its this that these those as at by from but not no so if then than there their they them he she his her you your we our i me my do does did have has had will would can could should what which who whom how when where why all any some more most also into about over just only very such".split(" ")
);
const HEB_PREFIX = /^[ובהלמשכ]{1,2}(?=[\u05d0-\u05ea]{3,})/;

export function tokens(text) {
  const out = [];
  for (let w of text.toLowerCase().match(/[\p{L}\p{N}']+/gu) || []) {
    w = w.replace(/'s$/, "").replace(/'/g, "");
    if (w.length < 2 || STOP.has(w)) continue;
    if (/[\u05d0-\u05ea]/.test(w)) {
      out.push(w);
      const bare = w.replace(HEB_PREFIX, "");
      if (bare !== w) out.push(bare);
    } else {
      // Light English stemming: "projections" -> "projection", "triggered" -> "trigger".
      out.push(w.length > 5 ? w.replace(/(ings?|ed|es|s)$/, "") : w);
    }
  }
  return out;
}

// ---------- index & search ----------

export function indexSource(id, text) {
  const chunks = chunkText(text);
  const tfs = chunks.map((c) => {
    const tf = new Map();
    for (const t of tokens(c)) tf.set(t, (tf.get(t) || 0) + 1);
    return tf;
  });
  const entry = { chunks, tfs, lens: tfs.map((tf) => [...tf.values()].reduce((a, b) => a + b, 0)) };
  indexes.set(id, entry);
  return entry;
}

export const indexed = (id) => indexes.get(id);
export const forget = (id) => indexes.delete(id);
export const chunkAt = (id, i) => indexes.get(id)?.chunks[i];

// BM25 over every passage of the given sources. Returns [{ sid, i, score }].
export function search(sourceIds, terms, { limit = 14, perSource = 5 } = {}) {
  const q = [...new Set(terms.flatMap((t) => tokens(t)))];
  if (!q.length) return [];
  const all = sourceIds.map((sid) => [sid, indexes.get(sid)]).filter(([, x]) => x?.chunks.length);
  const N = all.reduce((n, [, x]) => n + x.chunks.length, 0);
  if (!N) return [];
  const avg = all.reduce((n, [, x]) => n + x.lens.reduce((a, b) => a + b, 0), 0) / N || 1;
  const df = new Map(q.map((t) => [t, 0]));
  for (const [, x] of all) for (const tf of x.tfs) for (const t of q) if (tf.has(t)) df.set(t, df.get(t) + 1);
  const k1 = 1.4;
  const b = 0.75;
  const scored = [];
  for (const [sid, x] of all) {
    x.tfs.forEach((tf, i) => {
      let s = 0;
      for (const t of q) {
        const f = tf.get(t);
        if (!f) continue;
        const idf = Math.log(1 + (N - df.get(t) + 0.5) / (df.get(t) + 0.5));
        s += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * x.lens[i]) / avg)));
      }
      if (s > 0) scored.push({ sid, i, score: s });
    });
  }
  scored.sort((a, b) => b.score - a.score);
  const per = new Map();
  const picked = [];
  for (const r of scored) {
    if ((per.get(r.sid) || 0) >= perSource) continue;
    per.set(r.sid, (per.get(r.sid) || 0) + 1);
    picked.push(r);
    if (picked.length >= limit) break;
  }
  return picked;
}

// Opens a PDF only far enough to know it is readable. Returns its page count.
export async function pdfPages(buf) {
  const lib = await loadPdfjs();
  const doc = await lib.getDocument({ data: new Uint8Array(buf.slice(0)) }).promise;
  const n = doc.numPages;
  doc.destroy();
  return n;
}
