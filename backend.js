// Runs entirely in the browser: data lives in IndexedDB on this device,
// and Claude is called directly with the user's own API key.
import Anthropic from "./vendor/anthropic.js";
import { isZip, docxToText } from "./zip.js";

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

const emptyDb = () => ({ sources: [], folders: [], templates: [], conversations: [] });
let db = { ...emptyDb(), ...((await idb("state", "readonly", (s) => s.get("db"))) || {}) };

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
  return t.replace(/_/g, " ").replace(/\s+/g, " ").trim() || fileName;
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
    if (!src) continue;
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

// History is append-only and replayed as text: the system prompt is frozen per
// conversation and sources are attached to the first user turn, so the
// cached prefix stays stable from turn to turn.
async function buildMessages(conv) {
  const messages = [];
  let docsAttached = false;
  for (const m of conv.messages) {
    if (m.role === "user") {
      const content = [];
      if (!docsAttached) {
        content.push(...(await documentBlocks(conv.sourceIds)));
        docsAttached = true;
      }
      if (m.addedSourceIds?.length) content.push(...(await documentBlocks(m.addedSourceIds)));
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

async function oneShot({ system, content, effort = "medium" }) {
  const stream = client().beta.messages.stream({
    model: MODEL,
    max_tokens: 64000,
    betas: [FALLBACK_BETA],
    fallbacks: "default",
    thinking: { type: "adaptive" },
    output_config: { effort },
    system,
    messages: [{ role: "user", content }],
  });
  const message = await stream.finalMessage();
  if (message.stop_reason === "refusal") fail("הבקשה נדחתה על ידי המודל. נסו לנסח אחרת.");
  return textOf(message);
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
  };
}

const routes = [
  ["GET", /^\/api\/state$/, () => ({
    sources: db.sources,
    folders: db.folders,
    templates: db.templates,
    conversations: db.conversations.map(({ messages, ...c }) => ({
      ...c,
      messageCount: messages.filter((m) => !m.hidden).length,
    })),
  })],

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
    }
    db.templates.forEach((t) => (t.sourceIds = t.sourceIds.filter((s) => s !== sid)));
    await save();
    return { ok: true };
  }],

  ["POST", /^\/api\/folders$/, async (_, body) => {
    const name = body.name?.trim() || fail("חסר שם לתיקייה");
    const folder = { id: id(), name, icon: body.icon || "📁", createdAt: now() };
    db.folders.push(folder);
    await save();
    return folder;
  }],

  ["PATCH", /^\/api\/folders\/([^/]+)$/, async ([fid], body) => {
    const folder = find("folders", fid) || fail("התיקייה לא נמצאה");
    if (body.name?.trim()) folder.name = body.name.trim();
    if (body.icon) folder.icon = body.icon;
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

  ["DELETE", /^\/api\/templates\/([^/]+)$/, async ([tid]) => {
    db.templates = db.templates.filter((t) => t.id !== tid);
    await save();
    return { ok: true };
  }],

  ["POST", /^\/api\/conversations$/, async (_, body) => {
    const template = body.templateId ? find("templates", body.templateId) : null;
    const sourceIds = (body.sourceIds || template?.sourceIds || []).filter((s) => find("sources", s));
    const date = new Date().toLocaleDateString("he-IL");
    const conv = {
      id: id(),
      title: body.title?.trim() || (template ? `${template.name} · ${date}` : `שיחה חדשה · ${date}`),
      folderId: body.folderId ?? template?.folderId ?? null,
      sourceIds,
      templateId: template?.id || null,
      // Frozen at creation so later template edits don't rewrite this conversation's prompt.
      system: template ? journalSystem(template) : BASE_SYSTEM,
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

  ["POST", /^\/api\/recommendations$/, async (_, body) => {
    const { conversationId, folderId, extra } = body;
    let convs;
    if (conversationId) convs = [find("conversations", conversationId)].filter(Boolean);
    else if (folderId) convs = db.conversations.filter((c) => c.folderId === folderId);
    else convs = db.conversations;
    convs = convs.filter((c) => c.messages.some((m) => m.role === "assistant"));
    if (!convs.length) fail("אין עדיין שיחות להמליץ על פיהן");

    // Use summaries where they exist; otherwise the (recent part of the) transcript.
    const material = convs
      .slice(-25)
      .map((c) => `### ${c.title}\n${c.summary?.text || transcript(c).slice(-12000)}`)
      .join("\n\n");
    const readSources = db.sources.map((s) => s.title).join(", ");

    const text = await oneShot({
      system:
        "את/ה ספרן/ית ומלווה רגשי/ת שממליץ/ה על ספרים בעברית. המלץ/י רק על ספרים אמיתיים שאת/ה בטוח/ה בקיומם, עם שם המחבר/ת הנכון. כתוב/כתבי ב-Markdown פשוט.",
      content: `על סמך הנושאים שעלו בשיחות היומן הבאות, המלץ/י על 5-7 ספרים שיכולים לעזור ולהעמיק.

לכל ספר:
### שם הספר - שם המחבר/ת
- **למה זה מתאים:** קישור ישיר לנושא שעלה בשיחות.
- **מה תקבלו ממנו:** משפט או שניים.
- **זמין בעברית:** כן / לא / לא בטוח.

פתח/י בשורה אחת שמתארת את הנושאים המרכזיים שזיהית. אל תמליץ/י על ספרים שכבר נמצאים ברשימת המקורות: ${readSources || "(אין)"}.
${extra ? `\nבקשה נוספת מהמשתמש/ת: ${extra}` : ""}

<שיחות>
${material}
</שיחות>`,
    });
    const rec = { text, createdAt: now() };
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
export async function sendMessage(cid, { text = "", addSourceIds = [] }, onDelta) {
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
  await save();
  return { kind: "backup" };
}
