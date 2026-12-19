// Runs entirely in the browser: data lives in IndexedDB on this device,
// and Claude is called directly with the user's own API key.
import Anthropic from "./vendor/anthropic.js?v=202612191554";
import { isZip, docxToText } from "./zip.js?v=202612191554";
import { pdfToText, pdfPages, indexSource, indexed, search, forget } from "./library.js?v=202612191554";

const MODEL = "claude-opus-5-5";
// On a safety-classifier refusal, the API re-runs the request on a fallback model.
const FALLBACK_BETA = "server-side-fallback-2026-07-01";
const KEY_STORAGE = "anthropic_api_key";

// ---------- settings ----------

export const getApiKey = () => localStorage.getItem(KEY_STORAGE) || "";
export const setApiKey = (k) => (k ? localStorage.setItem(KEY_STORAGE, k.trim()) : localStorage.removeItem(KEY_STORAGE));

function client() {
  const apiKey = getApiKey();
  if (!apiKey) throw new Error("צריך להגדיר מפתח API של Anthropic בהגדרות (⚙️).");
  return new Anthropic({
    apiKey,
    dangerouslyAllowBrowser: true, // the key belongs to the person using this page and stays on their device
    ...(localStorage.getItem("anthropic_base_url") ? { baseURL: localStorage.getItem("anthropic_base_url") } : {}),
  });
}

// ---------- IndexedDB ----------

// iOS (Safari and Chrome alike) can drop the IndexedDB connection while the app
// sits in the background; after that every transaction on the old connection
// fails. So the connection is reopened whenever it closes or a transaction fails.
let dbPromise = null;
function openDb() {
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open("journal", 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore("state");
      req.result.createObjectStore("files");
    };
    req.onsuccess = () => {
      const database = req.result;
      database.onclose = () => (dbPromise = null);
      database.onversionchange = () => {
        database.close();
        dbPromise = null;
      };
      resolve(database);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error("האחסון תפוס. סגרו לשוניות אחרות של היומן ונסו שוב."));
  });
  dbPromise.catch(() => (dbPromise = null));
  return dbPromise;
}

function runTx(database, store, mode, fn) {
  return new Promise((resolve, reject) => {
    const tx = database.transaction(store, mode);
    const req = fn(tx.objectStore(store));
    tx.oncomplete = () => resolve(req?.result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error("שמירה נכשלה (ייתכן שאין מספיק מקום במכשיר)"));
  });
}

async function idb(store, mode, fn) {
  try {
    return await runTx(await (dbPromise || openDb()), store, mode, fn);
  } catch (err) {
    if (err?.name === "QuotaExceededError") throw new Error("אין מספיק מקום במכשיר לשמירה.");
    // Most likely a dropped connection: open a fresh one and try once more.
    try {
      (await dbPromise)?.close();
    } catch {}
    dbPromise = null;
    return runTx(await openDb(), store, mode, fn);
  }
}

const emptyMemory = () => ({ text: "", enabled: true, updatedAt: null, previous: null });
const emptyDb = () => ({ sources: [], folders: [], templates: [], conversations: [], memory: emptyMemory(), reminders: [] });
let db = { ...emptyDb(), ...((await idb("state", "readonly", (s) => s.get("db"))) || {}) };
db.memory = { ...emptyMemory(), ...db.memory };
fixTitles();

export let lastSaveError = null;
let saveChain = Promise.resolve();
function save() {
  const snapshot = structuredClone(db);
  // A failed save must not block the ones after it.
  const attempt = saveChain
    .catch(() => {})
    .then(() => idb("state", "readwrite", (s) => s.put(snapshot, "db")))
    .then(() => {
      lastSaveError = null;
      localStorage.setItem("lastSavedAt", now());
    })
    .catch((err) => {
      lastSaveError = err;
      throw new Error("השמירה במכשיר נכשלה: " + (err?.message || err));
    });
  saveChain = attempt;
  return attempt;
}

// Shown in settings, to see that data is really kept on this device.
export async function storageStatus() {
  const persisted = (await navigator.storage?.persisted?.()) ?? null;
  const est = (await navigator.storage?.estimate?.()) || {};
  return {
    persisted,
    used: est.usage || 0,
    sources: db.sources.filter((s) => !s.archived).length,
    conversations: db.conversations.length,
    templates: db.templates.length,
    lastSavedAt: localStorage.getItem("lastSavedAt"),
    error: lastSaveError?.message || null,
  };
}
const putFile = (fid, data) => idb("files", "readwrite", (s) => s.put(data, fid));
const getFile = (fid) => idb("files", "readonly", (s) => s.get(fid));
const delFile = (fid) => idb("files", "readwrite", (s) => s.delete(fid));

const id = () => crypto.randomUUID();
const now = () => new Date().toISOString();
const find = (list, itemId) => db[list].find((x) => x.id === itemId);

class HttpError extends Error {}
const fail = (msg) => {
  throw new HttpError(msg);
};

// ---------- prompts ----------

const BASE_SYSTEM = `את/ה מלווה רגשי/ת חם/ה ומקצועי/ת שמתפקד/ת כמעין פסיכולוג/ית אישי/ת בתוך אפליקציית יומן.
המשתמש/ת כותב/ת בעברית; ענה/י תמיד בעברית טבעית, חמה ולא שיפוטית.

דרך העבודה:
- הקשב/י באמת. שקף/י רגשות ומחשבות לפני שמציעים כיוון.
- שאל/י שאלה פתוחה אחת או שתיים בכל פעם, לא רשימה של שאלות.
- התבסס/י על המקורות שהמשתמש/ת צירף/ה לשיחה: השתמש/י ברעיונות, בכלים ובשפה שלהם, וציין/י בעדינות מאיזה מקור הרעיון מגיע כשזה מועיל ("כמו שכתוב ב...").
- אם אין מקורות, או שהמקורות לא מכסים את הנושא, אפשר להיעזר בידע כללי מבוסס בפסיכולוגיה - ואמור/י זאת.
- שמור/י על תשובות ממוקדות וקריאות; לא הרצאות ארוכות.
- את/ה לא מחליף/ה טיפול מקצועי. אם עולים סימנים לסכנה עצמית, פגיעה באחרים או מצוקה חריפה - הגב/י בחום, עודד/י פנייה מיידית לגורם מקצועי, וציין/י את קווי החירום בישראל: ער"ן 1201, סה"ר (sahar.org.il), מד"א 101.`;

function journalSystem(template) {
  const kindText =
    template.kind === "tasks"
      ? "זוהי שיחת מעקב משימות. עזור/י למשתמש/ת לעבור על המשימות, להבין מה התקדם, מה תקוע ולמה, ולקבוע צעדים קטנים וברורים להמשך."
      : "זוהי כתיבת יומן מובנה. עזור/י למשתמש/ת לעבור על השאלות ולהעמיק בתשובות.";
  const questions = template.questions.map((q, i) => `${i + 1}. ${q}`).join("\n");
  if (template.method) {
    return `${BASE_SYSTEM}

## יומן מובנה: "${template.name}"
${template.method}

השאלות המרכזיות (עוגנים לשלבי השיטה):
${questions}

איך לנהל את היומן:
- פתח/י בברכה קצרה, משפט אחד על מה נעשה עכשיו, ואת השאלה הראשונה.
- שאלה אחת בכל פעם. השאלות הן עוגנים, לא תסריט: התאם/י את הניסוח למה שהמשתמש/ת כבר סיפר/ה, ודלג/י על מה שכבר נענה.
- אחרי כל תשובה: שיקוף קצר, ושאלת העמקה אחת אם יש שם משהו חשוב - ורק אז לשלב הבא. אם התשובה קצרה או כללית, עזור/י לדייק לפני שממשיכים.
- היה/י גמיש/ה: אם המשתמש/ת מוצף/ת, האט/י; אם הוא/היא רוצה לדלג או לחזור לשלב קודם - זה בסדר.
- השתמש/י במקורות ובזיכרון כשהם רלוונטיים לשיטה.
- בסוף, תן/י סיכום קצר וחם לפי מה שהשיטה מגדירה.${
      template.instructions ? `\n\nהנחיות נוספות מהמשתמש/ת:\n${template.instructions}` : ""
    }`;
  }
  return `${BASE_SYSTEM}

## מבנה השיחה: "${template.name}"
${kindText}

השאלות, לפי הסדר:
${questions}

כללים למבנה:
- פתח/י בברכה קצרה ושאל/י את השאלה הראשונה.
- שאל/י שאלה אחת בכל פעם. אחרי כל תשובה הגב/י בקצרה (שיקוף, תובנה או שאלת העמקה אחת אם באמת צריך) ואז עבור/י לשאלה הבאה.
- אם המשתמש/ת רוצה לדלג או לשנות סדר - זה בסדר.
- בסוף כל השאלות, תן/י סיכום קצר וחם של מה שעלה והצע/י נקודה אחת לקחת להמשך היום.${
    template.instructions ? `\n\nהנחיות נוספות מהמשתמש/ת:\n${template.instructions}` : ""
  }`;
}

const HEB_DAY = (day) =>
  new Date(day + "T12:00:00").toLocaleDateString("he-IL", { weekday: "long", day: "numeric", month: "long", year: "numeric" });

function dailySystem(day) {
  return `${BASE_SYSTEM}

## יומן יומי: ${HEB_DAY(day)}
זו שיחה על היום של המשתמש/ת. בדרך כלל ההודעה הראשונה היא מה שכתב/ה ביומן היום.
- פתח/י בשיקוף קצר וחם של מה שנכתב: מה בולט, מה מרגיש חשוב. בלי לחזור על הכל.
- שאל/י שאלה אחת שעוזרת להעמיק במה שנראה הכי משמעותי היום.
- אם לא נכתב כלום, שאל/י בפשטות איך היה היום ומה נשאר איתו/ה ממנו.
- אם יש בזיכרון משהו רלוונטי מימים קודמים (מטרה, קושי שחוזר, משהו שהיה אמור לקרות), אפשר לקשר אליו בעדינות.`;
}

// What Claude already knows from earlier conversations. It is frozen into each
// conversation's system prompt when the conversation starts.
function withMemory(system, useMemory = true) {
  const m = db.memory;
  if (!useMemory || !m.enabled || !m.text.trim()) return system;
  return `${system}

## זיכרון: מה שאת/ה כבר יודע/ת על המשתמש/ת משיחות קודמות
את/ה כתבת את הזיכרון הזה בעצמך אחרי שיחות קודמות, והמשתמש/ת יכול/ה לקרוא ולערוך אותו.
- השתמש/י בו בטבעיות, כמו מי שמכיר/ה את האדם: בלי לצטט אותו ובלי לפרט את כל מה שאת/ה יודע/ת.
- אל תשאל/י שוב על מה שכבר ידוע. אם נראה שמשהו השתנה, שאל/י בעדינות.

<זיכרון>
${m.text.trim()}
</זיכרון>`;
}

const MEMORY_SYSTEM = `את/ה מנהל/ת את "הזיכרון" של מלווה רגשי/ת באפליקציית יומן אישי: מסמך קצר שהמלווה קורא/ת בתחילת כל שיחה, כדי להכיר את המשתמש/ת ולהמשיך מאיפה שהפסיקו.
המשתמש/ת רואה את המסמך ויכול/ה לערוך אותו, אז הוא צריך להיות מדויק, מכבד ונעים לקריאה.

תקבל/י את הזיכרון הנוכחי וחומר חדש (רשומות יומן ושיחות). החזר/י את הזיכרון המעודכן כולו, ורק אותו: בלי הקדמה ובלי הסברים.

מבנה (Markdown, בעברית; כותרת שאין לה עדיין תוכן - השמט/י):
## מי אני
## מה חשוב לי ומטרות
## אנשים משמעותיים
## נושאים ודפוסים שחוזרים
## מה עוזר לי
## אירועים חשובים
## הימים האחרונים

כללים:
- כתוב/כתבי בגוף ראשון, כאילו המשתמש/ת כותב/ת על עצמו/ה ("אני עובד בהייטק", "חשוב לי..."), באותו מין דקדוקי שהמשתמש/ת משתמש/ת בו. אם לא ידוע - צורה ניטרלית.
- רק מה שהמשתמש/ת אמר/ה או כתב/ה בעצמו/ה. בלי להמציא, בלי אבחנות ובלי פרשנויות של המלווה.
- נקודות קצרות. עדכן/י נקודה קיימת במקום להוסיף כפילות; אם משהו השתנה - כתוב/כתבי את המצב העדכני.
- "אירועים חשובים": עם תאריך, רק דברים משמעותיים לאורך זמן.
- "הימים האחרונים": שורה או שתיים לכל תאריך (הכי חדש למעלה), עד 14 ימים. מה שישן יותר - אם הוא חשוב, העבר/י אותו לחלק המתאים, ואחרת השמט/י.
- שמור/י על מה שהמשתמש/ת ערך/ה או כתב/ה בזיכרון בעצמו/ה, אלא אם החומר החדש סותר אותו.
- פרטים רגישים במיוחד (בריאות, מיניות, טראומה): רק אם הם חשובים כדי ללוות היטב, ובניסוח עדין.
- הזיכרון כולו קצר: עד כ-1,200 מילים.`;

// ---------- sources from a link ----------

// The page is read straight from the phone when the site allows it (free);
// otherwise Claude's web fetch tool reads it, and the fetched document itself
// (not a rewrite of it) becomes the source.
async function fetchLink(raw) {
  let url;
  try {
    url = new URL(/^https?:\/\//i.test(raw) ? raw : "https://" + raw).href;
  } catch {
    fail("הקישור לא תקין. העתיקו את הכתובת המלאה מהדפדפן.");
  }
  // Google Drive "view" links point at a viewer page; the file itself is here:
  const drive = url.match(/drive\.google\.com\/file\/d\/([\w-]+)/);
  if (drive) url = `https://drive.google.com/uc?export=download&id=${drive[1]}`;

  const direct = await fetchDirect(url).catch(() => null);
  if (direct) return { url, ...direct };
  return { url, ...(await fetchWithClaude(url)) };
}

async function fetchDirect(url) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 20000);
  try {
    const res = await fetch(url, { signal: ctl.signal });
    if (!res.ok) return null;
    const buf = await res.arrayBuffer();
    const type = res.headers.get("content-type") || "";
    const head = new TextDecoder().decode(new Uint8Array(buf, 0, Math.min(5, buf.byteLength)));
    if (head === "%PDF-" || type.includes("pdf")) {
      if (buf.byteLength > 30 * 1024 * 1024) fail("הקובץ בקישור גדול מדי (המקסימום 30MB).");
      return { type: "pdf", data: buf, title: niceTitle(decodeURIComponent(new URL(url).pathname.split("/").pop() || "")) };
    }
    const text = new TextDecoder().decode(buf);
    if (type.includes("html") || /^\s*<(!doctype|html)/i.test(text)) return htmlToSource(text);
    if (type.startsWith("text/") || type.includes("json")) return { type: "text", data: text, title: "" };
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function htmlToSource(html) {
  const doc = new DOMParser().parseFromString(html, "text/html");
  doc.querySelectorAll("script,style,noscript,svg,nav,header,footer,form,iframe,aside").forEach((n) => n.remove());
  const root = doc.querySelector("article") || doc.querySelector("main") || doc.body;
  if (!root) return null;
  root.querySelectorAll("p,div,li,br,h1,h2,h3,h4,h5,h6,tr,section,blockquote").forEach((n) => n.append("\n"));
  const text = root.textContent.replace(/[ \t\u00a0]+/g, " ").replace(/\n\s*\n+/g, "\n\n").trim();
  // Pages that build their text with scripts (or sit behind a login) come out nearly empty.
  if (text.length < 500) return null;
  return { type: "text", data: text, title: (doc.querySelector("title")?.textContent || "").trim() };
}

async function fetchWithClaude(url) {
  const ask = (type) =>
    client().messages.create({
      model: MODEL,
      max_tokens: 2000,
      output_config: { effort: "low" },
      tools: [{ type, name: "web_fetch", max_uses: 1, max_content_tokens: 400000 }],
      messages: [{ role: "user", content: `Use web_fetch once to fetch this exact URL, then reply only "done".\n${url}` }],
    });
  let res;
  try {
    res = await ask("web_fetch_20250910");
  } catch (err) {
    if (err?.status !== 400) fail(`לא הצלחתי לפתוח את הקישור: ${err.message}`);
    res = await ask("web_fetch_20260318").catch((e) => fail(`לא הצלחתי לפתוח את הקישור: ${e.message}`));
  }
  const result = res.content.find((b) => b.type === "web_fetch_tool_result")?.content;
  if (!result) fail("לא הצלחתי לפתוח את הקישור. בדקו שהוא נפתח בדפדפן בלי התחברות.");
  if (result.type === "web_fetch_tool_error") {
    const why = {
      url_not_accessible: "האתר לא מאפשר לקרוא את הדף (אולי צריך להתחבר אליו)",
      unsupported_content_type: "סוג התוכן בקישור לא נתמך",
      too_many_requests: "יותר מדי בקשות, נסו שוב בעוד דקה",
      url_too_long: "הקישור ארוך מדי",
    }[result.error_code] || result.error_code;
    fail(`לא הצלחתי לפתוח את הקישור: ${why}.`);
  }
  const doc = result.content;
  const source = doc?.source;
  if (source?.media_type === "application/pdf" && source.data) {
    const bin = atob(source.data);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return { type: "pdf", data: bytes.buffer, title: doc.title || "" };
  }
  const text = typeof source?.data === "string" ? source.data.trim() : "";
  if (text.length < 200) fail("בקישור כמעט אין טקסט. אם זה ספר שנקרא רק בתוך אתר (כמו Google Books), צריך להוריד אותו כקובץ.");
  return { type: "text", data: text, title: doc.title || "" };
}

// "Shadow%20Work%20Worksheet.pdf" -> "Shadow Work Worksheet"
function niceTitle(fileName) {
  let t = fileName.split("/").pop().replace(/\.[^.]+$/, "");
  try {
    if (/%[0-9a-f]{2}/i.test(t)) t = decodeURIComponent(t);
  } catch {}
  return cleanTitle(t.replace(/_/g, " ")) || fileName;
}

// A "%20" that lost its "%" on the way leaves "Shadow 20Work 20Worksheet".
function cleanTitle(t) {
  return t.replace(/(^|\s)20(?=[A-Za-z\u0590-\u05ff])/g, "$1 ").replace(/\s+/g, " ").trim();
}
function fixTitles() {
  for (const src of db.sources) if (/(^|\s)20[A-Za-z\u0590-\u05ff]/.test(src.title)) src.title = cleanTitle(src.title);
}

function toBase64(buf) {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
function fromBase64(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

async function documentBlocks(sourceIds) {
  const blocks = [];
  for (const sid of sourceIds) {
    const src = find("sources", sid);
    if (!src || src.unreadable) continue;
    const data = await getFile(src.id);
    if (data == null) continue;
    blocks.push(
      src.type === "pdf"
        ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: toBase64(data) }, title: src.title }
        : { type: "document", source: { type: "text", media_type: "text/plain", data }, title: src.title }
    );
  }
  if (blocks.length) blocks[blocks.length - 1].cache_control = { type: "ephemeral" };
  return blocks;
}

// ---------- big libraries ----------
// Whole sources go with the conversation only while they fit comfortably in one
// request. Past that the conversation becomes a "library" conversation: every
// message of the user gets the passages of the sources most related to it.

const FULL_TOKENS = 150000; // estimated tokens of sources sent whole
const FULL_BYTES = 20 * 1024 * 1024; // the request limit is 32MB, base64 adds a third
const FULL_PAGES = 500; // PDF pages sent whole (the limit is 600)
const PASSAGE_CHARS = 26000; // passages per message

// Text of a source, extracted once and kept on the device next to the file.
async function sourceText(src) {
  if (src.type !== "pdf") return (await getFile(src.id)) || "";
  const cached = src.pages != null && (await getFile(src.id + ":text"));
  if (typeof cached === "string") return cached;
  const data = await getFile(src.id);
  if (data == null) return "";
  let text;
  try {
    text = await pdfToText(data, (n) => (src.pages = n));
    src.unreadable = false;
  } catch (err) {
    // A broken file must not stop the whole conversation: it is left out.
    console.warn("unreadable pdf", src.title, err);
    src.unreadable = true;
    src.pages = 0;
    text = "";
  }
  await putFile(src.id + ":text", text);
  src.chars = text.length;
  return text;
}

// Quick look at PDFs that were never opened, so a broken file shows up in the library
// before it is used in a conversation. Returns the titles of the broken ones.
let checking = null;
export function checkPdfs() {
  checking ||= (async () => {
    let changed = false;
    for (const src of db.sources) {
      if (src.type !== "pdf" || src.checked || src.archived) continue;
      const data = await getFile(src.id);
      if (data == null) continue;
      try {
        await pdfPages(data);
        src.unreadable = false;
      } catch (err) {
        console.warn("unreadable pdf", src.title, err);
        src.unreadable = true;
        src.pages = 0;
        await putFile(src.id + ":text", "");
      }
      src.checked = true;
      changed = true;
    }
    if (changed) await save();
    return db.sources.filter((s) => s.unreadable && !s.archived).map((s) => s.title);
  })().finally(() => (checking = null));
  return checking;
}

async function sourceStats(src, onStatus) {
  if (src.chars == null || (src.type === "pdf" && src.pages == null)) {
    onStatus?.(`קורא/ת את "${src.title}"…`);
    const text = await sourceText(src);
    src.chars = text.length;
  }
  const bytes = src.size || src.chars * 2;
  const tokens = src.type === "pdf" ? src.pages * 1800 + src.chars / 4 : src.chars / 3;
  return { tokens, bytes, pages: src.type === "pdf" ? src.pages : 0 };
}

async function fitsWhole(sourceIds, onStatus) {
  let tokens = 0;
  let bytes = 0;
  let pages = 0;
  for (const sid of sourceIds) {
    const src = find("sources", sid);
    if (!src) continue;
    const st = await sourceStats(src, onStatus);
    tokens += st.tokens;
    bytes += st.bytes;
    pages += st.pages;
  }
  return tokens <= FULL_TOKENS && bytes <= FULL_BYTES && pages <= FULL_PAGES;
}

async function ensureIndexed(sourceIds, onStatus) {
  const list = sourceIds.map((sid) => find("sources", sid)).filter(Boolean);
  let n = 0;
  for (const src of list) {
    n++;
    if (indexed(src.id)) continue;
    onStatus?.(`מכין/ה את הספרייה (${n} מתוך ${list.length}): ${src.title}`);
    await new Promise((r) => setTimeout(r)); // let the status show
    indexSource(src.id, await sourceText(src));
  }
}

// Decide how the conversation's sources travel, and pick passages for the newest message.
async function prepareSources(conv, onStatus) {
  const ids = validSources(conv.sourceIds);
  if (!ids.length) return;
  if (conv.mode !== "library" && !(await fitsWhole(ids, onStatus))) conv.mode = "library";
  if (conv.mode !== "library") {
    conv.mode = "full";
    return;
  }
  const last = conv.messages.at(-1);
  if (last?.role !== "user" || last.passages) return;
  await ensureIndexed(ids, onStatus);
  onStatus?.("מחפש/ת קטעים רלוונטיים במקורות…");
  const prev = [...conv.messages].reverse().find((m) => m.role === "assistant");
  const terms = [last.content, last.content, conv.entry || "", (prev?.content || "").slice(-1500)];
  const hits = search(ids, terms, { limit: 24, perSource: 6 });
  const passages = [];
  let total = 0;
  for (const h of hits) {
    const text = indexed(h.sid).chunks[h.i];
    if (total + text.length > PASSAGE_CHARS) continue;
    total += text.length;
    passages.push({ sid: h.sid, i: h.i, text });
  }
  last.passages = passages;
  onStatus?.(null);
}

function libraryCatalog(conv) {
  const lines = validSources(conv.sourceIds).map((sid) => {
    const src = find("sources", sid);
    return `- ${src.title}${src.description ? ` — ${src.description}` : ""}${src.unreadable ? " (הקובץ פגום ולא נקרא)" : ""}`;
  });
  return `<ספרייה>
המקורות שנבחרו לשיחה הזו גדולים מכדי לצרף אותם במלואם, ולכן לכל הודעה שלי מצורפים הקטעים מתוכם שהכי קשורים אליה (נבחרו בחיפוש אוטומטי). אלה המקורות:
${lines.join("\n")}
כשאת/ה מסתמכ/ת על מקור, הסתמכ/י על הקטעים המצורפים וציין/י מאיזה ספר הם. אם הקטעים לא עונים על מה שצריך, אמור/י זאת ואפשר להשתמש בידע הכללי שלך על הספרים האלה, בלי להמציא ציטוטים.
</ספרייה>`;
}

function passageBlocks(m) {
  if (!m.passages?.length) return [];
  const body = m.passages
    .map((p) => `<קטע מקור="${find("sources", p.sid)?.title || "מקור"}">\n${p.text}\n</קטע>`)
    .join("\n\n");
  return [{ type: "text", text: `קטעים מהמקורות שקשורים להודעה הבאה:\n\n${body}` }];
}

// History is append-only and replayed as text: the system prompt is frozen per
// conversation and sources are attached to the first user turn, so the
// cached prefix stays stable from turn to turn.
async function buildMessages(conv) {
  const messages = [];
  const library = conv.mode === "library";
  const later = new Set(conv.messages.flatMap((m) => m.addedSourceIds || []));
  let first = true;
  for (const m of conv.messages) {
    if (m.role === "user") {
      const content = [];
      if (library) {
        if (first) content.push({ type: "text", text: libraryCatalog(conv) });
        content.push(...passageBlocks(m));
      } else {
        if (first) content.push(...(await documentBlocks(conv.sourceIds.filter((s) => !later.has(s)))));
        if (m.addedSourceIds?.length) content.push(...(await documentBlocks(m.addedSourceIds)));
      }
      first = false;
      content.push({ type: "text", text: m.content });
      messages.push({ role: "user", content });
    } else {
      messages.push({ role: "assistant", content: m.content || "…" });
    }
  }
  return messages;
}

function transcript(conv) {
  return conv.messages
    .filter((m) => !m.hidden)
    .map((m) => `${m.role === "user" ? "אני" : "המלווה"}: ${m.content}`)
    .join("\n\n");
}

const textOf = (message) =>
  message.content
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("");

function apiErrorMessage(err) {
  if (err instanceof HttpError) return err.message;
  if (err instanceof Anthropic.AuthenticationError) return "מפתח ה-API של Anthropic לא תקין. בדקו אותו בהגדרות (⚙️).";
  if (err instanceof Anthropic.PermissionDeniedError) return "למפתח ה-API אין הרשאה לבקשה הזו.";
  if (err instanceof Anthropic.RateLimitError) return "יותר מדי בקשות כרגע. נסו שוב בעוד רגע.";
  if (err instanceof Anthropic.BadRequestError) return "הבקשה נדחתה: " + err.message;
  if (err instanceof Anthropic.APIConnectionError) return "אין חיבור ל-Anthropic. בדקו את החיבור לאינטרנט.";
  if (err instanceof Anthropic.APIError) return `שגיאת API (${err.status}): ${err.message}`;
  return err?.message || "שגיאה לא צפויה";
}

async function oneShot({ system, content, effort = "medium", tools, format }) {
  const messages = [{ role: "user", content }];
  let text = "";
  // Server tools (web search) can pause a long turn; it is resumed by sending it back as is.
  for (let i = 0; i < 4; i++) {
    const stream = client().beta.messages.stream({
      model: MODEL,
      max_tokens: 64000,
      betas: [FALLBACK_BETA],
      fallbacks: "default",
      thinking: { type: "adaptive" },
      output_config: { effort, ...(format ? { format } : {}) },
      ...(tools ? { tools } : {}),
      system,
      messages,
    });
    const message = await stream.finalMessage();
    if (message.stop_reason === "refusal") fail("הבקשה נדחתה על ידי המודל. נסו לנסח אחרת.");
    if (tools) {
      // Only the answer written after the last search, not the notes between searches.
      const last = message.content.findLastIndex((b) => b.type !== "text" && b.type !== "thinking");
      const tail = textOf({ content: message.content.slice(last + 1) });
      if (tail.trim()) text = tail;
    } else {
      text += textOf(message);
    }
    if (message.stop_reason !== "pause_turn") break;
    messages.push({ role: "assistant", content: message.content });
  }
  return text;
}

// ---------- daily journal ----------

const dayConv = (day) => db.conversations.find((c) => c.day === day);

function newDayConv(day) {
  const conv = {
    id: id(),
    day,
    entry: "",
    title: `יומן · ${new Date(day + "T12:00:00").toLocaleDateString("he-IL")}`,
    folderId: null,
    sourceIds: [],
    templateId: null,
    system: withMemory(dailySystem(day)),
    createdAt: now(),
    updatedAt: now(),
    messages: [],
    summary: null,
    recommendations: null,
  };
  db.conversations.push(conv);
  return conv;
}

// ---------- memory ----------

// Conversations and journal days with something new since they last went into the memory.
function memoryPending() {
  if (!db.memory.enabled) return [];
  return db.conversations.filter((c) => {
    const newMessages = c.messages.slice(c.memorizedCount || 0).some((m) => m.role === "assistant");
    const newEntry = c.day && (c.entry || "").trim() && c.entry !== (c.memorizedEntry ?? "");
    return newMessages || newEntry;
  });
}

function markMemorized(c, snap = { count: c.messages.length, entry: c.entry }) {
  c.memorizedCount = snap.count;
  if (c.day) c.memorizedEntry = snap.entry || "";
}

function materialFor(c) {
  const from = c.memorizedCount || 0;
  const date = new Date(c.day ? c.day + "T12:00:00" : c.updatedAt).toLocaleDateString("he-IL");
  const parts = [];
  if (c.day && (c.entry || "").trim() && c.entry !== (c.memorizedEntry ?? "")) {
    parts.push(c.memorizedEntry ? `היומן של היום (עודכן; הגרסה הקודמת כבר בזיכרון):\n${c.entry}` : `היומן של היום:\n${c.entry}`);
  }
  const ctx = Math.min(2, from);
  if (c.messages.slice(from).some((m) => m.role === "assistant")) {
    const lines = c.messages
      .slice(from - ctx)
      .map((m, i) => ({ m, old: i < ctx }))
      .filter(({ m }) => !(m.hidden && c.day)) // a day's hidden opener repeats the journal entry
      .map(({ m, old }) => `${old ? "(הקשר, כבר בזיכרון) " : ""}${m.role === "user" ? "אני" : "המלווה"}: ${m.content}`);
    if (lines.length) parts.push(`שיחה:\n${lines.join("\n\n")}`);
  }
  return parts.length ? `### ${c.day ? "יומן יומי" : `שיחה: ${c.title}`} · ${date}\n${parts.join("\n\n")}` : "";
}

let memoryRun = null;

// Folds everything new into the memory. Safe to call often: it does nothing when
// nothing is pending, never runs twice at once, and work that fails stays pending.
export function updateMemory() {
  if (!memoryRun) memoryRun = runMemoryUpdate().finally(() => (memoryRun = null));
  return memoryRun;
}

async function runMemoryUpdate() {
  let updated = 0;
  for (let round = 0; round < 5; round++) {
    const pending = memoryPending().sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
    if (!pending.length || !getApiKey()) break;
    // Keep each request a reasonable size; whatever doesn't fit goes in the next round.
    const batch = [];
    let size = 0;
    for (const c of pending) {
      const text = materialFor(c);
      const snap = { count: c.messages.length, entry: c.entry };
      if (!text) {
        markMemorized(c, snap);
        continue;
      }
      if (batch.length && size + text.length > 120000) break;
      batch.push({ c, text: text.slice(-150000), snap });
      size += text.length;
    }
    if (!batch.length) {
      await save();
      break;
    }
    const before = db.memory.text;
    const textOut = await oneShot({
      system: MEMORY_SYSTEM,
      content: `היום: ${HEB_DAY(new Date().toLocaleDateString("sv"))}

<זיכרון_נוכחי>
${before.trim() || "(ריק - זו הפעם הראשונה)"}
</זיכרון_נוכחי>

<חומר_חדש>
${batch.map((b) => b.text).join("\n\n")}
</חומר_חדש>

החזר/י את הזיכרון המעודכן כולו.`,
    });
    const next = textOut.replace(/^```(?:markdown)?\s*|\s*```$/g, "").trim();
    if (!next) fail("עדכון הזיכרון חזר ריק");
    // If the person edited the memory meanwhile, keep their version and try again later.
    if (db.memory.text !== before) continue;
    db.memory.previous = { text: before, updatedAt: db.memory.updatedAt };
    db.memory.text = next;
    db.memory.updatedAt = now();
    for (const b of batch) markMemorized(b.c, b.snap);
    await save();
    updated += batch.length;
  }
  return { updated, pending: memoryPending().length };
}

// ---------- handlers (same routes the UI used with the old server) ----------

function cleanTemplate(body) {
  return {
    name: body.name?.trim(),
    kind: body.kind === "tasks" ? "tasks" : "journal",
    questions: (body.questions || []).map((q) => q.trim()).filter(Boolean),
    sourceIds: (body.sourceIds || []).filter((s) => find("sources", s)),
    instructions: body.instructions?.trim() || "",
    folderId: body.folderId || null,
    icon: body.icon || (body.kind === "tasks" ? "✅" : "📔"),
    method: body.method?.trim() || "",
    methodKey: body.methodKey || null,
    about: body.about?.trim() || "",
  };
}

const validSources = (ids) => [...new Set(ids || [])].filter((s) => find("sources", s));
const folderSources = (fid) => (fid && find("folders", fid)?.sourceIds) || [];

const routes = [
  ["GET", /^\/api\/state$/, () => ({
    sources: db.sources,
    folders: db.folders,
    templates: db.templates,
    conversations: db.conversations.map(({ messages, system, entry, ...c }) => ({
      ...c,
      messageCount: messages.filter((m) => !m.hidden).length,
      ...(c.day ? { entryPreview: (entry || "").slice(0, 160), entryLength: (entry || "").trim().length } : {}),
    })),
    reminders: db.reminders.slice(-60),
    morning: db.morning || null,
    memory: {
      enabled: db.memory.enabled,
      hasText: !!db.memory.text.trim(),
      updatedAt: db.memory.updatedAt,
      pending: memoryPending().length,
    },
  })],

  // ----- daily journal: one conversation per day -----
  ["GET", /^\/api\/days\/(\d{4}-\d{2}-\d{2})$/, ([day]) => {
    const conv = dayConv(day);
    return conv
      ? { id: conv.id, day, entry: conv.entry || "", folderId: conv.folderId || null, messageCount: conv.messages.filter((m) => !m.hidden).length }
      : { day, entry: "", folderId: null, messageCount: 0 };
  }],

  ["PUT", /^\/api\/days\/(\d{4}-\d{2}-\d{2})$/, async ([day], body) => {
    const conv = dayConv(day) || newDayConv(day);
    let changed = false;
    if ("entry" in body && String(body.entry) !== conv.entry) {
      conv.entry = String(body.entry);
      conv.updatedAt = now();
      changed = true;
    }
    if ("folderId" in body && (body.folderId || null) !== (conv.folderId || null)) {
      conv.folderId = body.folderId && find("folders", body.folderId) ? body.folderId : null;
      changed = true;
    }
    if (changed) await save();
    return { id: conv.id };
  }],

  // Opens the day's conversation; what was written (or changed) since gets handed to the companion.
  ["POST", /^\/api\/days\/(\d{4}-\d{2}-\d{2})\/talk$/, async ([day]) => {
    const conv = dayConv(day) || newDayConv(day);
    const entry = (conv.entry || "").trim();
    const fresh = !conv.messages.length;
    // The day's page can be written long before the talk: start the talk with today's memory
    // and the sources of the folder the day belongs to.
    if (fresh) {
      conv.system = withMemory(dailySystem(day));
      conv.sourceIds = validSources(folderSources(conv.folderId));
    }
    // Sources the folder gained since the talk started come along with the next message.
    const added = fresh ? [] : validSources(folderSources(conv.folderId)).filter((s) => !conv.sourceIds.includes(s));
    if (fresh || (entry && entry !== conv.talkedEntry)) {
      const content = fresh
        ? entry
          ? `זה מה שכתבתי היום ביומן:\n\n${entry}`
          : "בוא/י נדבר על היום שלי."
        : `עדכנתי את היומן של היום. זה מה שכתוב בו עכשיו:\n\n${entry}`;
      const msg = { role: "user", content, hidden: true, ts: now() };
      if (added.length) {
        msg.addedSourceIds = added;
        conv.sourceIds.push(...added);
      }
      conv.messages.push(msg);
      conv.talkedEntry = entry;
      conv.updatedAt = now();
      await save();
    }
    return { id: conv.id };
  }],

  // ----- memory -----
  ["GET", /^\/api\/memory$/, () => ({ ...db.memory, pending: memoryPending().length })],

  ["PUT", /^\/api\/memory$/, async (_, body) => {
    if ("text" in body && body.text !== db.memory.text) {
      db.memory.previous = { text: db.memory.text, updatedAt: db.memory.updatedAt };
      db.memory.text = String(body.text);
      db.memory.updatedAt = now();
    }
    if ("enabled" in body) db.memory.enabled = !!body.enabled;
    await save();
    return { ...db.memory, pending: memoryPending().length };
  }],

  ["POST", /^\/api\/memory\/undo$/, async () => {
    const prev = db.memory.previous || fail("אין גרסה קודמת לחזור אליה");
    db.memory.previous = { text: db.memory.text, updatedAt: db.memory.updatedAt };
    db.memory.text = prev.text;
    db.memory.updatedAt = prev.updatedAt;
    await save();
    return { ...db.memory, pending: memoryPending().length };
  }],

  ["DELETE", /^\/api\/memory$/, async () => {
    db.memory.previous = { text: db.memory.text, updatedAt: db.memory.updatedAt };
    db.memory.text = "";
    db.memory.updatedAt = now();
    // What was said until now stays out of the memory.
    for (const c of db.conversations) markMemorized(c);
    await save();
    return { ...db.memory, pending: 0 };
  }],

  ["POST", /^\/api\/sources$/, async (_, fd) => {
    const src = { id: id(), createdAt: now() };
    const file = fd.get("file");
    const title = (fd.get("title") || "").trim();
    if (file && file.size) {
      if (file.size > 30 * 1024 * 1024) fail(`הקובץ גדול מדי (${(file.size / 1048576).toFixed(0)}MB, המקסימום 30MB)`);
      let buf;
      try {
        buf = await file.arrayBuffer();
      } catch {
        fail("לא הצלחתי לקרוא את הקובץ. נסו לבחור אותו שוב, או להוריד אותו קודם לטלפון ולבחור משם.");
      }
      const head = new TextDecoder().decode(new Uint8Array(buf, 0, Math.min(5, buf.byteLength)));
      const isPdf = head === "%PDF-" || file.type === "application/pdf" || /\.pdf$/i.test(file.name);
      src.title = title || niceTitle(file.name);
      if (isPdf) {
        // Files saved from a web page are sometimes a page that only says "download", named .pdf.
        const start = new TextDecoder().decode(new Uint8Array(buf, 0, Math.min(1024, buf.byteLength)));
        if (!start.includes("%PDF-")) fail(`"${src.title}" לא קובץ PDF תקין (אולי נשמר דף אינטרנט במקום הספר). נסו להוריד אותו שוב.`);
        src.type = "pdf";
        await putFile(src.id, buf);
        src.size = file.size;
      } else if (/\.docx$/i.test(file.name) || (isZip(buf) && !/\.zip$/i.test(file.name))) {
        // Word (also what Google Docs becomes when a Drive folder is downloaded)
        let text;
        try {
          text = await docxToText(buf);
        } catch {
          fail("לא הצלחתי לקרוא את קובץ ה-Word. אפשר לשמור אותו כ-PDF ולהעלות שוב.");
        }
        if (!text) fail("קובץ ה-Word ריק.");
        src.type = "text";
        await putFile(src.id, text);
        src.size = new Blob([text]).size;
      } else {
        if (new Uint8Array(buf.slice(0, 4096)).includes(0)) {
          fail("סוג הקובץ לא נתמך. אפשר להעלות PDF, Word, TXT או Markdown.");
        }
        src.type = "text";
        await putFile(src.id, new TextDecoder().decode(buf));
        src.size = file.size;
        if (/\.(md|markdown)$/i.test(file.name)) src.format = "md";
      }
    } else if (fd.get("url")) {
      const link = await fetchLink(String(fd.get("url")).trim());
      src.type = link.type;
      src.url = link.url;
      src.title = title || link.title || link.url;
      await putFile(src.id, link.data);
      src.size = typeof link.data === "string" ? new Blob([link.data]).size : link.data.byteLength;
    } else if (file) {
      fail(`הקובץ "${file.name}" ריק. אם הוא ב-Google Drive, נסו להוריד אותו קודם לטלפון ולבחור משם.`);
    } else {
      const text = (fd.get("text") || "").trim();
      if (!text) fail("חסר תוכן למקור");
      src.type = "text";
      src.title = title || text.slice(0, 40);
      await putFile(src.id, text);
      src.size = new Blob([text]).size;
    }
    src.description = (fd.get("description") || "").trim();
    db.sources.push(src);
    await save();
    return src;
  }],

  ["GET", /^\/api\/sources\/([^/]+)\/content$/, async ([sid]) => {
    const src = find("sources", sid) || fail("המקור לא נמצא");
    const data = await getFile(sid);
    if (src.type === "pdf") return { url: URL.createObjectURL(new Blob([data], { type: "application/pdf" })) };
    return { text: data };
  }],

  ["DELETE", /^\/api\/sources\/([^/]+)$/, async ([sid]) => {
    const src = find("sources", sid) || fail("המקור לא נמצא");
    const inUse = db.conversations.some(
      (c) => c.sourceIds.includes(sid) || c.messages.some((m) => m.addedSourceIds?.includes(sid))
    );
    if (inUse) {
      // Conversations replay their sources on every turn, so keep the file
      // and only hide the source from the library.
      src.archived = true;
    } else {
      db.sources = db.sources.filter((s) => s.id !== sid);
      await delFile(sid);
      await delFile(sid + ":text");
      forget(sid);
    }
    db.templates.forEach((t) => (t.sourceIds = t.sourceIds.filter((s) => s !== sid)));
    db.folders.forEach((f) => f.sourceIds && (f.sourceIds = f.sourceIds.filter((s) => s !== sid)));
    await save();
    return { ok: true };
  }],

  ["POST", /^\/api\/folders$/, async (_, body) => {
    const name = body.name?.trim() || fail("חסר שם לתיקייה");
    const folder = { id: id(), name, icon: body.icon || "📁", sourceIds: validSources(body.sourceIds), createdAt: now() };
    db.folders.push(folder);
    await save();
    return folder;
  }],

  ["PATCH", /^\/api\/folders\/([^/]+)$/, async ([fid], body) => {
    const folder = find("folders", fid) || fail("התיקייה לא נמצאה");
    if (body.name?.trim()) folder.name = body.name.trim();
    if (body.icon) folder.icon = body.icon;
    if (body.sourceIds) folder.sourceIds = validSources(body.sourceIds);
    await save();
    return folder;
  }],

  ["DELETE", /^\/api\/folders\/([^/]+)$/, async ([fid]) => {
    db.folders = db.folders.filter((f) => f.id !== fid);
    db.conversations.forEach((c) => {
      if (c.folderId === fid) c.folderId = null;
    });
    await save();
    return { ok: true };
  }],

  ["POST", /^\/api\/templates$/, async (_, body) => {
    const t = cleanTemplate(body);
    if (!t.name || !t.questions.length) fail("צריך שם ולפחות שאלה אחת");
    const template = { id: id(), createdAt: now(), ...t };
    db.templates.push(template);
    await save();
    return template;
  }],

  ["PUT", /^\/api\/templates\/([^/]+)$/, async ([tid], body) => {
    const template = find("templates", tid) || fail("היומן לא נמצא");
    const t = cleanTemplate(body);
    if (!t.name || !t.questions.length) fail("צריך שם ולפחות שאלה אחת");
    Object.assign(template, t);
    await save();
    return template;
  }],

  // Builds a structured journal from a description, in the same shape as the method library.
  ["POST", /^\/api\/templates\/generate$/, async (_, body) => {
    const want = (body.description || "").trim() || fail("תארו איזה יומן אתם רוצים");
    const raw = await oneShot({
      system:
        "את/ה פסיכולוג/ית קליני/ת שבונה יומנים מובנים לאפליקציית יומן בעברית. את/ה מכיר/ה היטב שיטות מבוססות (CBT, ACT, DBT, IFS, חמלה עצמית, פסיכולוגיה חיובית, כתיבה רגשית, עבודת צל, סטואה ועוד) ובונה יומן מדויק ומותאם לבקשה. כל הטקסט בעברית.",
      content: `בנה/י יומן מובנה לפי הבקשה הזו:
<בקשה>
${want}
</בקשה>

החזר/י JSON בלבד עם השדות:
- name: שם קצר ליומן.
- icon: אימוג'י אחד.
- kind: "journal", או "tasks" אם זה מעקב משימות/הרגלים.
- about: משפט-שניים על מה היומן ועל איזו שיטה הוא מבוסס.
- questions: 3-7 שאלות לפי סדר השלבים, כל אחת ברורה ופתוחה, בלשון פנייה ניטרלית (למשל "מרגיש/ה").
- method: מדריך למלווה (כ-150-300 מילים): על איזו שיטה היומן מבוסס ומה העקרונות שלה, איך להוביל כל שלב, איך להתאים את השאלות לתשובות, למה לשים לב (עומס רגשי, בטיחות), ואיך לסכם בסוף.`,
      format: {
        type: "json_schema",
        schema: {
          type: "object",
          properties: {
            name: { type: "string" },
            icon: { type: "string" },
            kind: { type: "string", enum: ["journal", "tasks"] },
            about: { type: "string" },
            questions: { type: "array", items: { type: "string" } },
            method: { type: "string" },
          },
          required: ["name", "icon", "kind", "about", "questions", "method"],
          additionalProperties: false,
        },
      },
    });
    let t;
    try {
      t = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
    } catch {
      fail("לא הצלחתי לבנות את היומן. נסו לנסח את הבקשה אחרת.");
    }
    return { ...t, questions: (t.questions || []).filter(Boolean) };
  }],

  ["DELETE", /^\/api\/templates\/([^/]+)$/, async ([tid]) => {
    db.templates = db.templates.filter((t) => t.id !== tid);
    await save();
    return { ok: true };
  }],

  ["POST", /^\/api\/conversations$/, async (_, body) => {
    const template = body.templateId ? find("templates", body.templateId) : null;
    const folderId = body.folderId ?? template?.folderId ?? null;
    const sourceIds = validSources(body.sourceIds || [...(template?.sourceIds || []), ...folderSources(folderId)]);
    const date = new Date().toLocaleDateString("he-IL");
    const conv = {
      id: id(),
      title: body.title?.trim() || (template ? `${template.name} · ${date}` : `שיחה חדשה · ${date}`),
      folderId,
      sourceIds,
      templateId: template?.id || null,
      // Frozen at creation so later template edits don't rewrite this conversation's prompt.
      system: withMemory(template ? journalSystem(template) : BASE_SYSTEM, body.useMemory !== false),
      createdAt: now(),
      updatedAt: now(),
      messages: [],
      summary: null,
      recommendations: null,
    };
    if (template) conv.messages.push({ role: "user", content: "בוא/י נתחיל.", hidden: true, ts: now() });
    db.conversations.push(conv);
    await save();
    return structuredClone(conv);
  }],

  ["GET", /^\/api\/conversations\/([^/]+)$/, ([cid]) => structuredClone(find("conversations", cid) || fail("השיחה לא נמצאה"))],

  ["PATCH", /^\/api\/conversations\/([^/]+)$/, async ([cid], body) => {
    const conv = find("conversations", cid) || fail("השיחה לא נמצאה");
    if (body.title?.trim()) conv.title = body.title.trim();
    if ("folderId" in body) conv.folderId = body.folderId || null;
    if ("pinned" in body) conv.pinned = !!body.pinned;
    await save();
    return { ok: true };
  }],

  ["DELETE", /^\/api\/conversations\/([^/]+)$/, async ([cid]) => {
    db.conversations = db.conversations.filter((c) => c.id !== cid);
    await save();
    return { ok: true };
  }],

  ["POST", /^\/api\/conversations\/([^/]+)\/summary$/, async ([cid]) => {
    const conv = find("conversations", cid) || fail("השיחה לא נמצאה");
    if (!conv.messages.some((m) => m.role === "assistant")) fail("אין עדיין מספיק תוכן לסיכום");
    const text = await oneShot({
      system:
        "את/ה עוזר/ת שמסכם/ת שיחות יומן ושיחות רגשיות בעברית, בחום, בדיוק ובלי להמציא. כתוב/כתבי ב-Markdown פשוט (כותרות ##, רשימות -, הדגשה **).",
      content: `סכם/י את השיחה הבאה במבנה הזה בדיוק:

## סיכום השיחה
פסקה קצרה (3-5 משפטים) על מה דובר.

## נקודות מרכזיות
רשימת נקודות.

## מסקנות
רשימת נקודות - מה הוחלט או הובן.

## הארות ותובנות חשובות
רשימת נקודות - רגעי הבנה, דפוסים שזוהו, משפטים שכדאי לזכור.

## צעדים להמשך
רשימה קצרה של צעדים מעשיים, אם עלו. אם לא עלו - כתוב/כתבי "לא עלו צעדים מוגדרים".

<שיחה>
${transcript(conv)}
</שיחה>`,
    });
    conv.summary = { text, createdAt: now() };
    await save();
    return conv.summary;
  }],

  // A short card to carry into the day: conclusions, how to act, affirmations.
  // Made in the evening it is for tomorrow morning; made before noon it is for today.
  ["POST", /^\/api\/conversations\/([^/]+)\/reminder$/, async ([cid]) => {
    const conv = find("conversations", cid) || fail("השיחה לא נמצאה");
    if (!conv.messages.some((m) => m.role === "assistant")) fail("אין עדיין מספיק תוכן לתזכורת");
    const text = await oneShot({
      system:
        "את/ה מלווה רגשי/ת חם/ה שכותב/ת למשתמש/ת כרטיס תזכורת קצר לקרוא בבוקר, על בסיס שיחה שהייתה. עברית טבעית וחמה, בלי להמציא דברים שלא עלו. Markdown פשוט.",
      content: `כתוב/כתבי כרטיס תזכורת על בסיס השיחה, בדיוק במבנה הזה:

## מה הבנתי
2-3 מסקנות או תובנות מהשיחה, כל אחת במשפט אחד, בגוף ראשון ("הבנתי ש...").

## איך לפעול היום
3 התנהגויות מעשיות וקונקרטיות לזכור במהלך היום, כל אחת בשורה ("כש... אני ...").

## אפירמציות
3 אפירמציות בגוף ראשון שמבוססות על מה שעלה בשיחה. אמינות ולא מוגזמות, כדי שיהיה אפשר להאמין בהן (למשל "מותר לי לנוח גם כשלא סיימתי הכל", ולא "אני מושלם/ת").

## לזכור
משפט אחד קצר, הכי חשוב מכל השיחה.

כתוב/כתבי באותו מין דקדוקי שהמשתמש/ת משתמש/ת בו על עצמו/ה; אם לא ידוע - צורה ניטרלית. קצר: כל הכרטיס נקרא בפחות מדקה.
${conv.summary?.text ? `\n<סיכום_השיחה>\n${conv.summary.text}\n</סיכום_השיחה>\n` : ""}
<שיחה>
${[conv.entry?.trim() && `מה שכתבתי ביומן:\n${conv.entry.trim()}`, transcript(conv)].filter(Boolean).join("\n\n")}
</שיחה>`,
    });
    const nowD = new Date();
    const forDay = new Date(nowD);
    if (nowD.getHours() >= 12) forDay.setDate(forDay.getDate() + 1);
    const reminder = { id: id(), conversationId: cid, title: conv.title, text, createdAt: now(), forDay: forDay.toLocaleDateString("sv"), done: false };
    // One card per conversation: making it again replaces the old one.
    db.reminders = db.reminders.filter((r) => r.conversationId !== cid);
    db.reminders.push(reminder);
    conv.reminder = { text, createdAt: reminder.createdAt, id: reminder.id, forDay: reminder.forDay };
    await save();
    return reminder;
  }],

  // One morning card that merges every unread reminder meant for today.
  // It is rebuilt only when that set of reminders changes.
  ["POST", /^\/api\/morning$/, async () => {
    const today = new Date().toLocaleDateString("sv");
    const pending = db.reminders.filter((r) => !r.done && r.forDay <= today).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    if (pending.length < 2) return null;
    const ids = pending.map((r) => r.id);
    if (db.morning?.day === today && db.morning.reminderIds.join() === ids.join()) return db.morning;
    const text = await oneShot({
      system:
        "את/ה מלווה רגשי/ת חם/ה שמכין/ה למשתמש/ת כרטיס בוקר אחד, קצר וברור, מתוך כמה כרטיסי תזכורת משיחות שונות. עברית טבעית וחמה, בלי להמציא. Markdown פשוט.",
      effort: "low",
      content: `אחד/י את כרטיסי התזכורת הבאים לכרטיס בוקר אחד, בדיוק במבנה הזה:

## מה הבנתי
עד 4 המסקנות החשובות ביותר מכל הכרטיסים, בלי כפילויות.

## איך לפעול היום
עד 4 התנהגויות מעשיות. אם יש דומות - אחד/י אותן לאחת.

## אפירמציות
3-4 אפירמציות, הכי מתאימות ומחזקות מכל הכרטיסים.

## לזכור
משפט אחד שמחבר את הכל.

שמור/י על הניסוח של המשתמש/ת ועל המין הדקדוקי שבכרטיסים. קצר: כל הכרטיס נקרא בפחות מדקה.

${pending.map((r, i) => `<כרטיס ${i + 1}: ${r.title}>\n${r.text}\n</כרטיס ${i + 1}>`).join("\n\n")}`,
    });
    db.morning = {
      day: today,
      text,
      reminderIds: ids,
      sources: pending.map((r) => ({ conversationId: r.conversationId, title: r.title })),
      createdAt: now(),
    };
    await save();
    return db.morning;
  }],

  ["POST", /^\/api\/morning\/done$/, async () => {
    const ids = db.morning?.reminderIds || [];
    db.reminders.forEach((r) => ids.includes(r.id) && (r.done = true));
    await save();
    return { ok: true };
  }],

  ["PATCH", /^\/api\/reminders\/([^/]+)$/, async ([rid], body) => {
    const r = db.reminders.find((x) => x.id === rid) || fail("התזכורת לא נמצאה");
    if ("done" in body) r.done = !!body.done;
    if (body.forDay) r.forDay = body.forDay;
    await save();
    return r;
  }],

  ["DELETE", /^\/api\/reminders\/([^/]+)$/, async ([rid]) => {
    db.reminders = db.reminders.filter((x) => x.id !== rid);
    db.conversations.forEach((c) => c.reminder?.id === rid && (c.reminder = null));
    await save();
    return { ok: true };
  }],

  ["POST", /^\/api\/recommendations$/, async (_, body) => {
    const { conversationId, folderId, extra } = body;
    let convs;
    if (conversationId) convs = [find("conversations", conversationId)].filter(Boolean);
    else if (folderId) convs = db.conversations.filter((c) => c.folderId === folderId);
    else convs = db.conversations;
    convs = convs.filter((c) => c.messages.some((m) => m.role === "assistant") || (c.entry || "").trim());
    if (!convs.length) fail("אין עדיין שיחות או דפי יומן להמליץ על פיהם");

    // Use summaries where they exist; otherwise the (recent part of the) journal page and transcript.
    const material = convs
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))
      .slice(-25)
      .map((c) => {
        const body = c.summary?.text || [c.entry?.trim() && `יומן:\n${c.entry.trim()}`, transcript(c)].filter(Boolean).join("\n\n");
        return `### ${c.title}\n${body.slice(-12000)}`;
      })
      .join("\n\n");
    const readSources = db.sources.map((s) => s.title).join(", ");

    const text = await oneShot({
      system:
        "את/ה ספרן/ית ומלווה רגשי/ת שממליץ/ה על ספרים בעברית. המלץ/י רק על ספרים אמיתיים שאת/ה בטוח/ה בקיומם, עם שם המחבר/ת הנכון. כתוב/כתבי ב-Markdown פשוט. קודם חפש/י, ורק אחרי כל החיפושים כתוב/כתבי את התשובה המלאה - בלי טקסט ביניים על החיפושים.",
      tools: [{ type: "web_search_20260318", name: "web_search", max_uses: 10 }],
      content: `על סמך הנושאים שעלו בשיחות היומן הבאות, המלץ/י על 5-7 ספרים שיכולים לעזור ולהעמיק.

לכל ספר:
### שם הספר - שם המחבר/ת
- **למה זה מתאים:** קישור ישיר לנושא שעלה בשיחות.
- **מה תקבלו ממנו:** משפט או שניים.
- **זמין בעברית:** כן / לא / לא בטוח.
- **PDF:** [PDF חינמי](הקישור) - רק אם מצאת עותק מלא שמופץ בחינם באופן חוקי; אחרת: "אין עותק חינמי חוקי".

חיפוש PDF: לכל ספר, חפש/י ברשת עותק PDF מלא שמופץ בחינם באופן חוקי בלבד: ספרים בנחלת הכלל (Project Gutenberg, archive.org לספרים בנחלת הכלל, פרויקט בן-יהודה), גרסאות שהמחבר/ת או ההוצאה שחררו בחינם, ספרי גישה פתוחה (למשל OAPEN, DOAB, אתרי אוניברסיטאות). אסור לקשר לאתרי פיראטיות, לאתרי "הורדה חינם" של ספרים מוגנים, לספריות צל או לקבצים שהועלו בלי רשות. אם אין ודאות שהעותק חוקי - אל תקשר/י. מותר לקשר רק לכתובת שראית בתוצאות החיפוש, בלי להמציא כתובות.

פתח/י בשורה אחת שמתארת את הנושאים המרכזיים שזיהית. אל תמליץ/י על ספרים שכבר נמצאים ברשימת המקורות: ${readSources || "(אין)"}.
${extra ? `\nבקשה נוספת מהמשתמש/ת: ${extra}` : ""}

<שיחות>
${material}
</שיחות>`,
    });
    const rec = { text, createdAt: now() };
    if (folderId && !conversationId) rec.folderId = folderId;
    if (conversationId) {
      find("conversations", conversationId).recommendations = rec;
      await save();
    }
    return rec;
  }],
];

export async function api(path, opts = {}) {
  const method = opts.method || "GET";
  for (const [m, re, handler] of routes) {
    const match = m === method && path.match(re);
    if (match) {
      try {
        return await handler(match.slice(1), opts.body || {});
      } catch (err) {
        console.error(err);
        throw new Error(apiErrorMessage(err));
      }
    }
  }
  throw new Error("נתיב לא מוכר: " + path);
}

// Send a message (or run the opening turn of a structured journal), streaming text to onDelta.
export async function sendMessage(cid, { text = "", addSourceIds = [] }, onDelta, onStatus) {
  const conv = find("conversations", cid);
  if (!conv) throw new Error("השיחה לא נמצאה");
  text = text.trim();
  const addSources = addSourceIds.filter((s) => find("sources", s) && !conv.sourceIds.includes(s));
  if (text) {
    const msg = { role: "user", content: text, ts: now() };
    if (addSources.length) {
      msg.addedSourceIds = addSources;
      conv.sourceIds.push(...addSources);
    }
    conv.messages.push(msg);
  } else if (conv.messages.at(-1)?.role !== "user") {
    throw new Error("הודעה ריקה");
  }

  let reply = "";
  let error = null;
  try {
    // Once the chat has gone over to passages, sources added later are searched too.
    if (addSources.length && conv.mode === "full" && !(await fitsWhole(conv.sourceIds, onStatus))) conv.mode = "library";
    await prepareSources(conv, onStatus);
    onStatus?.(null);
    const stream = client().beta.messages.stream({
      model: MODEL,
      max_tokens: 64000,
      betas: [FALLBACK_BETA],
      fallbacks: "default",
      thinking: { type: "adaptive" },
      output_config: { effort: "medium" },
      cache_control: { type: "ephemeral" },
      system: conv.system,
      messages: await buildMessages(conv),
    });
    stream.on("text", (delta) => {
      reply += delta;
      onDelta(delta);
    });
    const final = await stream.finalMessage();
    if (final.stop_reason === "refusal" && !reply) {
      reply = "אני לא יכול/ה להשיב על זה בצורה הזו. אפשר לנסח מחדש?";
      onDelta(reply);
    }
  } catch (err) {
    console.error(err);
    error = apiErrorMessage(err);
  }

  if (reply) {
    conv.messages.push({ role: "assistant", content: reply, ts: now() });
  } else if (text) {
    // Nothing came back: drop the user turn so the history stays well-formed.
    conv.messages.pop();
    if (addSources.length) conv.sourceIds = conv.sourceIds.filter((s) => !addSources.includes(s));
  }
  conv.updatedAt = now();
  await save();
  if (error) throw new Error(error);
  return reply;
}

// ---------- backup ----------

async function gzip(text) {
  const blob = new Blob([text], { type: "application/json" });
  if (typeof CompressionStream === "undefined") return { blob, gz: false };
  const stream = blob.stream().pipeThrough(new CompressionStream("gzip"));
  return { blob: await new Response(stream).blob(), gz: true };
}

async function readPackFile(file) {
  const head = new Uint8Array(await file.slice(0, 2).arrayBuffer());
  if (head[0] === 0x1f && head[1] === 0x8b) {
    if (typeof DecompressionStream === "undefined") throw new Error("הדפדפן לא תומך בקובץ דחוס. עדכנו את הדפדפן.");
    return new Response(file.stream().pipeThrough(new DecompressionStream("gzip"))).text();
  }
  return file.text();
}

async function packFiles(sources) {
  const files = {};
  for (const s of sources) {
    const data = await getFile(s.id);
    if (data == null) continue;
    files[s.id] = s.type === "pdf" ? { b64: toBase64(data) } : { text: data };
  }
  return files;
}

// Full backup: everything on this device. Returns { blob, gz }.
export async function exportBackup() {
  const files = await packFiles(db.sources);
  return gzip(JSON.stringify({ app: "journal", kind: "backup", version: 2, exportedAt: now(), db, files }));
}

// Sources only, for moving some of them to another device. Returns { blob, gz }.
export async function exportSources(sourceIds) {
  const sources = db.sources.filter((s) => sourceIds.includes(s.id));
  const files = await packFiles(sources);
  const meta = sources.map(({ archived, ...s }) => s);
  return gzip(JSON.stringify({ app: "journal", kind: "sources", version: 2, exportedAt: now(), sources: meta, files }));
}

// Reads a backup or sources file. A sources file is added to what is here;
// a full backup replaces everything (the caller confirms first).
export async function readPack(file) {
  let data;
  try {
    data = JSON.parse(await readPackFile(file));
  } catch {
    throw new Error("לא הצלחתי לקרוא את הקובץ. ודאו שזה קובץ שנשמר מהיומן.");
  }
  if (data.app !== "journal") throw new Error("זה לא קובץ של היומן");
  return data;
}

export async function applyPack(data) {
  const putAll = async (ids) => {
    for (const fid of ids) {
      const f = data.files?.[fid];
      if (f) await putFile(fid, f.b64 != null ? fromBase64(f.b64) : f.text);
    }
  };
  if (data.kind === "sources") {
    const fresh = (data.sources || []).filter((s) => data.files?.[s.id]);
    const existing = new Map(db.sources.map((s) => [s.id, s]));
    let added = 0;
    let skipped = 0;
    for (const s of fresh) {
      const here = existing.get(s.id);
      if (here && !here.archived) {
        skipped++;
        continue;
      }
      await putAll([s.id]);
      if (here) here.archived = false;
      else db.sources.push(s);
      added++;
    }
    await save();
    return { kind: "sources", added, skipped };
  }
  if (!data.db) throw new Error("קובץ הגיבוי פגום");
  await putAll(Object.keys(data.files || {}));
  db = { ...emptyDb(), ...data.db };
  db.memory = { ...emptyMemory(), ...db.memory };
  fixTitles();
  await save();
  return { kind: "backup" };
}
