import { readZip, isZip } from "./zip.js?v=202612191554";
export const APP_VERSION = "202612191554";
import { openPdfViewer } from "./pdfview.js?v=202612191554";
import { METHODS } from "./methods.js?v=202612191554";
import { api, updateMemory, checkPdfs, sendMessage as streamReply, getApiKey, setApiKey, exportBackup, exportSources, readPack, applyPack, storageStatus } from "./backend.js?v=202612191554";

// ---------- tiny helpers ----------
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s = "") =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const state = {
  sources: [],
  folders: [],
  templates: [],
  conversations: [],
  current: null, // full conversation object when in chat
  streaming: false,
  collapsed: new Set(JSON.parse(localStorage.getItem("collapsed") || "[]")),
  booksResult: null,
};

function toast(msg, isError = false) {
  const t = $("#toast");
  t.textContent = msg;
  t.className = "toast" + (isError ? " error" : "");
  t.hidden = false;
  t.onclick = () => (t.hidden = true);
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), isError ? 9000 : 3200);
}

const fmtDate = (iso) => {
  const d = new Date(iso);
  const today = new Date();
  if (d.toDateString() === today.toDateString())
    return d.toLocaleTimeString("he-IL", { hour: "2-digit", minute: "2-digit" });
  return d.toLocaleDateString("he-IL", { day: "numeric", month: "short" });
};
const fmtSize = (n = 0) => (n > 1e6 ? (n / 1e6).toFixed(1) + " MB" : Math.max(1, Math.round(n / 1e3)) + " KB");
const activeSources = () => state.sources.filter((s) => !s.archived);
const sourceName = (sid) => state.sources.find((s) => s.id === sid)?.title || "מקור שנמחק";

// Minimal, safe markdown: headings, lists, bold/italic, quotes, code, hr.
function md(text = "") {
  const inline = (s) =>
    esc(s)
      .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[^*])\*(?!\s)(.+?)\*(?!\*)/g, "$1<em>$2</em>")
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  const out = [];
  let list = null;
  let para = [];
  const flushPara = () => {
    if (para.length) out.push(`<p>${para.map(inline).join("<br>")}</p>`);
    para = [];
  };
  const closeList = () => {
    if (list) out.push(`</${list}>`);
    list = null;
  };
  for (const raw of text.split("\n")) {
    const line = raw.trimEnd();
    let m;
    if (!line.trim()) {
      flushPara();
      closeList();
    } else if ((m = line.match(/^(#{1,4})\s+(.*)$/))) {
      flushPara();
      closeList();
      const level = Math.min(Math.max(m[1].length, 2), 3);
      out.push(`<h${level}>${inline(m[2])}</h${level}>`);
    } else if (/^\s*(---|\*\*\*)\s*$/.test(line)) {
      flushPara();
      closeList();
      out.push("<hr>");
    } else if ((m = line.match(/^\s*[-*•]\s+(.*)$/)) || (m = line.match(/^\s*\d+[.)]\s+(.*)$/))) {
      flushPara();
      const type = /^\s*\d/.test(line) ? "ol" : "ul";
      if (list !== type) {
        closeList();
        out.push(`<${type}>`);
        list = type;
      }
      out.push(`<li>${inline(m[1])}</li>`);
    } else if ((m = line.match(/^>\s?(.*)$/))) {
      flushPara();
      closeList();
      out.push(`<blockquote>${inline(m[1])}</blockquote>`);
    } else {
      closeList();
      para.push(line);
    }
  }
  flushPara();
  closeList();
  return out.join("");
}

// ---------- data ----------
async function loadState() {
  const data = await api("/api/state");
  Object.assign(state, data);
  renderSidebar();
}

function convMeta(id) {
  return state.conversations.find((c) => c.id === id);
}

// ---------- sidebar ----------
function renderSidebar() {
  const q = $("#search").value.trim().toLowerCase();
  const route = location.hash;
  const convs = state.conversations
    .filter((c) => !c.day)
    .filter((c) => !q || c.title.toLowerCase().includes(q))
    .sort((a, b) => (b.pinned - a.pinned) || b.updatedAt.localeCompare(a.updatedAt));

  const convItem = (c) =>
    `<button class="conv-item ${route === "#/c/" + c.id ? "active" : ""}" data-open="${c.id}" title="${esc(c.title)}">${
      c.pinned ? "📌 " : ""
    }<span class="t">${esc(c.title)}</span><span class="date">${fmtDate(c.updatedAt)}</span></button>`;

  const dayItem = (c) =>
    `<button class="conv-item ${route === "#/day/" + c.day ? "active" : ""}" data-go="#/day/${c.day}">📅 <span class="t">${esc(dayTitle(c.day))}</span><span class="date">${esc(
      new Date(c.day + "T12:00:00").toLocaleDateString("he-IL", { day: "numeric", month: "numeric" })
    )}</span></button>`;
  const folderDays = (fid) =>
    state.conversations
      .filter((c) => c.day && c.folderId === fid && (c.entryLength || c.messageCount))
      .filter((c) => !q || (c.entryPreview || "").toLowerCase().includes(q))
      .sort((a, b) => b.day.localeCompare(a.day));
  const groups = state.folders.map((f) => ({ ...f, days: folderDays(f.id), items: convs.filter((c) => c.folderId === f.id) }));
  const loose = convs.filter((c) => !c.folderId || !state.folders.some((f) => f.id === c.folderId));

  let html = groups
    .map(
      (f) => `
    <div class="folder ${state.collapsed.has(f.id) ? "collapsed" : ""}">
      <div class="folder-head" data-toggle="${f.id}" role="button">
        <span class="caret">▼</span><span>${esc(f.icon)}</span>
        <span class="name">${esc(f.name)}</span>
        <span class="folder-tools">
          <button class="icon-btn small" data-folder-books="${f.id}" title="המלצות ספרים לתיקייה">📖</button>
          <button class="icon-btn small" data-folder-edit="${f.id}" title="עריכה">✎</button>
        </span>
        <span class="count">${f.items.length + f.days.length}</span>
      </div>
      <div class="conv-list">${[...f.days.map(dayItem), ...f.items.map(convItem)].join("") || '<div class="empty-note">אין שיחות עדיין</div>'}</div>
    </div>`
    )
    .join("");

  html += `
    <div class="folder ${state.collapsed.has("_loose") ? "collapsed" : ""}">
      <div class="folder-head" data-toggle="_loose" role="button">
        <span class="caret">▼</span><span>💬</span><span class="name">ללא תיקייה</span>
        <span class="count">${loose.length}</span>
      </div>
      <div class="conv-list">${loose.map(convItem).join("") || '<div class="empty-note">אין שיחות</div>'}</div>
    </div>`;
  $("#tree").innerHTML = html;

  $("#quickJournals").innerHTML = state.templates
    .slice(0, 6)
    .map((t) => `<button class="chip-btn" data-start-template="${t.id}">${esc(t.icon)} ${esc(t.name)}</button>`)
    .join("");

  const navRoute = route.startsWith("#/day/") ? "#/days" : route;
  $$(".nav-item").forEach((b) => b.classList.toggle("active", navRoute === "#/" + b.dataset.view));
  $('.nav-item[data-view="memory"]').classList.toggle("has-dot", !!state.memoryError);
  $('.nav-item[data-action="settings"]').classList.toggle("has-dot", backupDue());
}

$("#search").addEventListener("input", renderSidebar);

// ---------- routing ----------
const view = $("#view");

async function route() {
  const hash = location.hash || "#/";
  closeSidebar();
  await state.flushDay?.();
  state.flushDay = null;
  // Leaving a conversation or a journal day: fold what happened there into the memory.
  if (/^#\/(c|day)\//.test(state.lastRoute || "") && state.lastRoute !== hash) {
    await loadState().catch(() => {});
    maybeUpdateMemory();
  }
  state.lastRoute = hash;
  state.current = null;
  const m = hash.match(/^#\/c\/(.+)$/);
  const day = hash.match(/^#\/day\/(\d{4}-\d{2}-\d{2})$/);
  try {
    if (m) await renderChat(m[1]);
    else if (day) await renderDay(day[1]);
    else if (hash === "#/days") renderDays();
    else if (hash === "#/reminders") renderReminders();
    else if (hash === "#/memory") await renderMemory();
    else if (hash === "#/sources") renderSources();
    else if (hash === "#/templates") renderTemplates();
    else if (hash === "#/books") renderBooks();
    else renderHome();
  } catch (e) {
    toast(e.message, true);
    location.hash = "#/";
  }
  renderSidebar();
}
window.addEventListener("hashchange", route);

function setTopTitle(t) {
  $("#topbarTitle").textContent = t;
  document.title = t === "היומן שלי" ? t : `${t} · היומן שלי`;
}

// ---------- home ----------
function renderHome() {
  setTopTitle("היומן שלי");
  const hasSources = activeSources().length > 0;
  view.innerHTML = `
    <div class="page welcome">
      ${todayReminderCard()}
      <div class="big">📔</div>
      <h1>שלום, טוב שבאת</h1>
      <p class="lead">מקום שקט לכתוב, לחשוב ולשוחח - על בסיס הספרים והמקורות שבחרת.</p>
      ${
        getApiKey()
          ? ""
          : `<div class="card notice">🔑 כדי לשוחח עם המלווה צריך להגדיר פעם אחת מפתח API של Anthropic.
             <button class="btn btn-sm btn-primary" data-action="settings">הגדרת מפתח</button></div>`
      }
      ${
        backupDue()
          ? `<div class="card notice">💾 ${localStorage.getItem("lastBackupAt") ? `עברו יותר מ-${BACKUP_EVERY_DAYS} ימים מהגיבוי האחרון.` : "עוד לא שמרת גיבוי של היומן."}
             <span class="notice-actions"><button class="btn btn-sm btn-primary" data-action="backup-now">שמירת גיבוי</button>
             <button class="btn btn-sm" data-action="backup-later">אחר כך</button></span></div>`
          : ""
      }
      <div class="welcome-actions">
        <button class="btn btn-primary" data-go="#/day/${localDay()}">📅 לכתוב ביומן של היום</button>
        <button class="btn" data-action="new-conversation">💬 שיחה חדשה</button>
        <button class="btn" data-go="#/templates">🗒️ בניית יומן מובנה</button>
        <button class="btn" data-go="#/sources">📚 ${hasSources ? "המקורות שלי" : "הוספת מקור ראשון"}</button>
      </div>
      <div class="steps">
        <div class="card"><div class="n">1</div><b>מוסיפים מקורות</b><div class="card-meta">ספרים, מאמרים, סיכומים או הערות - PDF, קובץ טקסט או הדבקה.</div></div>
        <div class="card"><div class="n">2</div><b>כותבים</b><div class="card-meta">יומן יומי חופשי, או יומן לפי שיטה (CBT, ACT, עבודת צל ועוד), בתיקיות לפי נושא עם מקורות משלהן.</div></div>
        <div class="card"><div class="n">3</div><b>משוחחים ומסכמים</b><div class="card-meta">שיחה עם מלווה חם, סיכום תובנות בלחיצה, והמלצות לספרים להמשך.</div></div>
      </div>
    </div>`;
}

// ---------- daily journal ----------
// Dates are the phone's local date (toISOString would give the UTC date after midnight-ish hours).
const localDay = (d = new Date()) => d.toLocaleDateString("sv");
const shiftDay = (day, n) => {
  const d = new Date(day + "T12:00:00");
  d.setDate(d.getDate() + n);
  return localDay(d);
};
const dayTitle = (day) => {
  if (day === localDay()) return "היום";
  if (day === shiftDay(localDay(), -1)) return "אתמול";
  return new Date(day + "T12:00:00").toLocaleDateString("he-IL", { weekday: "long", day: "numeric", month: "long" });
};
const dayFull = (day) =>
  new Date(day + "T12:00:00").toLocaleDateString("he-IL", { weekday: "long", day: "numeric", month: "long", year: "numeric" });

function renderDays() {
  setTopTitle("יומן יומי");
  const filter = state.dayFilter || "";
  const days = state.conversations
    .filter((c) => c.day && (c.entryLength || c.messageCount))
    .filter((c) => !filter || (filter === "none" ? !c.folderId : c.folderId === filter))
    .sort((a, b) => b.day.localeCompare(a.day));
  const todayDone = days.some((c) => c.day === localDay());
  view.innerHTML = `
    <div class="page">
      <div class="page-head">
        <div><h1>📅 יומן יומי</h1><p class="lead">כל יום דף משלו. כותבים חופשי, ואם רוצים, מדברים על זה עם המלווה.${
          state.memory?.enabled ? " מה שכותבים נכנס לזיכרון, כדי שהמלווה יכיר/תכיר אותך לאורך זמן." : ""
        }</p></div>
        <button class="btn btn-primary" data-go="#/day/${localDay()}">✍️ ${todayDone ? "להמשיך את היום" : "לכתוב על היום"}</button>
      </div>
      <div class="row day-tools">
        <div class="field day-jump"><label>יום אחר</label><input class="input" type="date" id="dayPick" max="${localDay()}" value="${localDay()}"></div>
        ${
          state.folders.length
            ? `<div class="field day-jump"><label>הצגה</label><select class="select" id="dayFilter"><option value="">כל הימים</option><option value="none" ${state.dayFilter === "none" ? "selected" : ""}>ללא תיקייה</option>${state.folders
                .map((f) => `<option value="${f.id}" ${state.dayFilter === f.id ? "selected" : ""}>${esc(f.icon)} ${esc(f.name)}</option>`)
                .join("")}</select></div>`
            : ""
        }
      </div>
      ${
        days.length
          ? `<div class="day-list">${days
              .map(
                (c) => `
            <button class="card day-card" data-go="#/day/${c.day}">
              <div class="card-title">${esc(dayTitle(c.day))}${
                state.folders.find((f) => f.id === c.folderId) ? ` <span class="pill">${esc(state.folders.find((f) => f.id === c.folderId).icon)} ${esc(state.folders.find((f) => f.id === c.folderId).name)}</span>` : ""
              }<span class="card-meta">${c.day === localDay() || c.day === shiftDay(localDay(), -1) ? " · " + esc(dayFull(c.day)) : ""}</span></div>
              <div class="card-meta">${esc(c.entryPreview || "(לא נכתב, רק שיחה)")}${(c.entryLength || 0) > 160 ? "…" : ""}</div>
              ${c.messageCount ? `<div class="card-meta">💬 ${c.messageCount} הודעות בשיחה</div>` : ""}
            </button>`
              )
              .join("")}</div>`
          : `<div class="card empty-note">עוד אין דפים ביומן. מתחילים בכפתור "לכתוב על היום".</div>`
      }
    </div>`;
  $("#dayPick").addEventListener("change", (e) => e.target.value && (location.hash = "#/day/" + e.target.value));
  $("#dayFilter")?.addEventListener("change", (e) => {
    state.dayFilter = e.target.value;
    renderDays();
  });
}

async function renderDay(day) {
  if (day > localDay()) {
    location.hash = "#/day/" + localDay();
    return;
  }
  const data = await api(`/api/days/${day}`);
  setTopTitle(dayTitle(day) === "היום" ? "היומן של היום" : dayTitle(day));
  view.innerHTML = `
    <div class="page day-page">
      <div class="day-nav">
        <button class="icon-btn" id="dayPrev" aria-label="היום הקודם">→</button>
        <div class="day-head"><h1>${esc(dayTitle(day))}</h1><div class="card-meta">${esc(dayFull(day))}</div></div>
        <button class="icon-btn" id="dayNext" aria-label="היום הבא" ${day >= localDay() ? "disabled" : ""}>←</button>
      </div>
      <div class="day-folder"><button class="btn btn-sm day-folder-btn" id="dayFolder" type="button"></button></div>
      <textarea class="textarea day-entry" id="dayEntry" placeholder="מה היה היום? מה הרגשת? מה נשאר איתך?&#10;&#10;אפשר לכתוב חופשי, כמה שרוצים.">${esc(data.entry)}</textarea>
      <div class="day-foot">
        <span class="hint" id="daySaved">${data.entry ? "נשמר" : ""}</span>
        <button class="btn btn-primary" id="dayTalk">💬 ${data.messageCount ? `להמשיך את השיחה (${data.messageCount})` : "לדבר על היום"}</button>
      </div>
    </div>`;

  const box = $("#dayEntry");
  const saved = $("#daySaved");
  let timer = null;
  let last = data.entry;
  const flush = async () => {
    clearTimeout(timer);
    timer = null;
    const entry = box.value;
    if (entry === last) return;
    try {
      await api(`/api/days/${day}`, { method: "PUT", body: { entry } });
      last = entry;
      if (saved.isConnected) saved.textContent = "נשמר";
    } catch (err) {
      toast(err.message, true);
    }
  };
  state.flushDay = flush;
  box.addEventListener("input", () => {
    saved.textContent = "…";
    clearTimeout(timer);
    timer = setTimeout(flush, 800);
  });
  box.addEventListener("blur", flush);
  // A button with the app's own picker: a native select here could pop open on iPhone
  // when the keyboard closes under a tap on the button below it.
  let folderNow = data.folderId || "";
  const folderBtn = $("#dayFolder");
  const showFolder = () => {
    const f = state.folders.find((x) => x.id === folderNow);
    folderBtn.innerHTML = f
      ? `${esc(f.icon)} ${esc(f.name)}${f.sourceIds?.length ? ` · ${f.sourceIds.length} מקורות` : ""} <span class="caret-down">▾</span>`
      : `📁 שיוך לתיקייה <span class="caret-down">▾</span>`;
  };
  const setFolder = async (folderId) => {
    folderNow = folderId || "";
    await api(`/api/days/${day}`, { method: "PUT", body: { folderId: folderId || null } });
    await loadState();
    showFolder();
  };
  showFolder();
  folderBtn.addEventListener("click", () => {
    box.blur();
    openModal(`
      <h2>📁 תיקייה ליום הזה</h2>
      <span class="hint">המקורות של התיקייה ייכנסו לשיחה על היום, והדף יופיע בתוך התיקייה.</span>
      <div class="folder-pick">
        <button class="folder-opt ${!folderNow ? "on" : ""}" data-pick="">📔 ללא (יומן כללי)</button>
        ${state.folders
          .map(
            (f) => `<button class="folder-opt ${f.id === folderNow ? "on" : ""}" data-pick="${f.id}">${esc(f.icon)} ${esc(f.name)}<span class="meta">${
              f.sourceIds?.length ? `${f.sourceIds.length} מקורות` : "בלי מקורות"
            }</span></button>`
          )
          .join("")}
        <button class="folder-opt new" data-pick="__new">＋ תיקייה חדשה</button>
      </div>`);
    $$(".folder-pick [data-pick]").forEach((b) =>
      b.addEventListener("click", async () => {
        if (b.dataset.pick === "__new") return openFolderEditor(null, (f) => setFolder(f.id));
        closeModal();
        await setFolder(b.dataset.pick);
      })
    );
  });
  $("#dayPrev").addEventListener("click", () => (location.hash = "#/day/" + shiftDay(day, -1)));
  $("#dayNext").addEventListener("click", () => (location.hash = "#/day/" + shiftDay(day, 1)));
  $("#dayTalk").addEventListener("click", async () => {
    await flush();
    try {
      const { id } = await api(`/api/days/${day}/talk`, { method: "POST" });
      await loadState();
      location.hash = "#/c/" + id;
    } catch (err) {
      toast(err.message, true);
    }
  });
  if (!data.entry && !matchMedia("(pointer: coarse)").matches) box.focus();
}

// ---------- memory ----------
let memoryTimer = null;

// Runs in the background after a conversation or a journal day; failures are kept
// quiet here (the memory page shows them) and the work simply waits for next time.
function maybeUpdateMemory(delay = 1500) {
  clearTimeout(memoryTimer);
  memoryTimer = setTimeout(async () => {
    // While a conversation or journal day is open it waits until you leave it (or the app goes to the background).
    if (document.visibilityState === "visible" && /^#\/(c|day)\//.test(location.hash)) return;
    await loadState().catch(() => {});
    if (!getApiKey() || !state.memory?.enabled || !state.memory.pending) return;
    try {
      await updateMemory();
      state.memoryError = null;
    } catch (err) {
      state.memoryError = err.message;
      console.error(err);
    }
    await loadState().catch(() => {});
    if (location.hash === "#/memory") renderMemory();
  }, delay);
}

async function renderMemory() {
  setTopTitle("זיכרון");
  const mem = await api("/api/memory");
  view.innerHTML = `
    <div class="page">
      <div class="page-head">
        <div><h1>🧠 זיכרון</h1><p class="lead">מה שהמלווה זוכר/ת עליך משיחות ומהיומן. אחרי כל שיחה או יום ביומן, המלווה מעדכן/ת את זה בעצמו/ה, וכל שיחה חדשה מתחילה מכאן. אפשר לקרוא, לתקן ולמחוק.</p></div>
      </div>
      <label class="check memory-toggle"><input type="checkbox" id="memOn" ${mem.enabled ? "checked" : ""}> הזיכרון פעיל</label>
      ${
        state.memoryError
          ? `<div class="card notice">⚠️ העדכון האחרון של הזיכרון נכשל: ${esc(state.memoryError)}</div>`
          : ""
      }
      <div class="card memory-card">
        <div class="panel-head"><span class="card-meta">${
          mem.updatedAt ? `עודכן ${esc(fmtDate(mem.updatedAt))}` : "עוד ריק"
        }${mem.pending ? ` · ${mem.pending} שיחות/ימים עוד לא נכנסו` : ""}</span>
          <span class="memory-tools">
            ${mem.enabled && mem.pending ? `<button class="btn btn-sm btn-primary" id="memUpdate">עדכון עכשיו</button>` : ""}
            <button class="btn btn-sm" id="memEdit">✎ עריכה</button>
          </span></div>
        <div id="memBody" class="md">${
          mem.text.trim()
            ? md(mem.text)
            : `<p class="card-meta">${
                mem.pending
                  ? "הזיכרון ייבנה מהשיחות והיומן שכבר יש לך. אפשר ללחוץ \"עדכון עכשיו\", או שזה יקרה לבד בפעם הבאה שתצא/י משיחה."
                  : "אחרי השיחה הראשונה או היום הראשון ביומן, יופיע כאן מה שהמלווה למד/ה עליך."
              }</p>`
        }</div>
      </div>
      <div class="modal-actions">
        ${mem.previous ? `<button class="btn btn-sm" id="memUndo">↩ ביטול העדכון האחרון</button>` : ""}
        ${mem.text.trim() ? `<button class="btn btn-sm btn-danger" id="memClear">מחיקת הזיכרון</button>` : ""}
      </div>
      <p class="hint">העדכון נעשה עם מפתח ה-API שלך (בערך סנט-שניים לכל עדכון). הזיכרון שמור רק בטלפון ונכלל בגיבוי.</p>
    </div>`;

  $("#memOn").addEventListener("change", async (e) => {
    await api("/api/memory", { method: "PUT", body: { enabled: e.target.checked } });
    await loadState();
    renderMemory();
  });
  $("#memUpdate")?.addEventListener("click", async (e) => {
    if (!getApiKey()) return openSettings();
    e.target.disabled = true;
    e.target.innerHTML = '<span class="spinner"></span> מעדכן…';
    try {
      const r = await updateMemory();
      state.memoryError = null;
      toast(r.updated ? "הזיכרון עודכן" : "אין מה לעדכן");
    } catch (err) {
      state.memoryError = err.message;
      toast(err.message, true);
    }
    await loadState();
    renderMemory();
  });
  $("#memEdit").addEventListener("click", () => {
    $("#memBody").innerHTML = `<textarea class="textarea" id="memText" rows="18">${esc(mem.text)}</textarea>
      <div class="modal-actions"><button class="btn btn-primary" id="memSave">שמירה</button><button class="btn" id="memCancel">ביטול</button></div>`;
    $("#memEdit").hidden = true;
    $("#memCancel").addEventListener("click", renderMemory);
    $("#memSave").addEventListener("click", async () => {
      await api("/api/memory", { method: "PUT", body: { text: $("#memText").value } });
      toast("הזיכרון נשמר");
      await loadState();
      renderMemory();
    });
  });
  $("#memUndo")?.addEventListener("click", async () => {
    await api("/api/memory/undo", { method: "POST" });
    toast("חזרתי לגרסה הקודמת");
    renderMemory();
  });
  $("#memClear")?.addEventListener("click", async () => {
    if (!confirm("למחוק את כל הזיכרון? השיחות והיומן עצמם לא יימחקו, אבל המלווה לא יזכור/תזכור אותם.")) return;
    await api("/api/memory", { method: "DELETE" });
    await loadState();
    toast("הזיכרון נמחק");
    renderMemory();
  });
}

// ---------- reminders ----------
// Unread cards meant for today or earlier.
const pendingReminders = () =>
  (state.reminders || []).filter((r) => !r.done && r.forDay <= localDay()).sort((a, b) => b.createdAt.localeCompare(a.createdAt));

// One card for the morning: a single reminder as is, or several merged into one.
function todayReminderCard() {
  const pending = pendingReminders();
  if (!pending.length) return "";
  if (pending.length === 1) {
    const r = pending[0];
    return `<div class="card reminder-card">
      <div class="panel-head"><h3>☀️ התזכורת שלך ${r.forDay === localDay() ? "להיום" : `מ${esc(dayTitle(r.forDay))}`}</h3></div>
      <div class="card-meta">מתוך: <a href="#/c/${r.conversationId}">${esc(r.title)}</a></div>
      <div class="md">${md(r.text)}</div>
      <div class="card-actions">
        <button class="btn btn-sm btn-primary" data-reminder-done="${r.id}">✓ קראתי</button>
        <button class="btn btn-sm" data-go="#/reminders">כל התזכורות</button>
      </div>
    </div>`;
  }
  const ids = [...pending].reverse().map((r) => r.id).join();
  const m = state.morning;
  if (m && m.day === localDay() && m.reminderIds.join() === ids) {
    return `<div class="card reminder-card">
      <div class="panel-head"><h3>☀️ כרטיס הבוקר שלך</h3></div>
      <div class="card-meta">מתוך ${m.sources.length} שיחות: ${m.sources.map((x) => `<a href="#/c/${x.conversationId}">${esc(x.title)}</a>`).join(" · ")}</div>
      <div class="md">${md(m.text)}</div>
      <div class="card-actions">
        <button class="btn btn-sm btn-primary" data-action="morning-done">✓ קראתי</button>
        <button class="btn btn-sm" data-go="#/reminders">כל התזכורות</button>
      </div>
    </div>`;
  }
  // Not merged yet: merge now and show the card when it's ready.
  buildMorningCard();
  return `<div class="card reminder-card" id="morningCard">
    <div class="panel-head"><h3>☀️ כרטיס הבוקר שלך</h3></div>
    <div class="loading-line"><span class="spinner"></span> מאחד/ת ${pending.length} תזכורות לכרטיס אחד…</div>
  </div>`;
}

let morningBuild = null;
function buildMorningCard() {
  if (morningBuild || !getApiKey()) {
    if (!getApiKey()) setTimeout(() => showMorningFallback("כדי לאחד את התזכורות צריך מפתח API בהגדרות."), 0);
    return;
  }
  morningBuild = api("/api/morning", { method: "POST" })
    .then(async () => {
      await loadState();
      if (!location.hash || location.hash === "#/") renderHome();
    })
    .catch((err) => showMorningFallback(err.message))
    .finally(() => (morningBuild = null));
}

// If merging fails, the separate cards are still there to read.
function showMorningFallback(why) {
  const box = $("#morningCard");
  if (!box) return;
  box.innerHTML = `<div class="panel-head"><h3>☀️ התזכורות שלך</h3></div>
    <div class="card-meta">לא הצלחתי לאחד אותן לכרטיס אחד (${esc(why)}). אפשר לקרוא אותן אחת-אחת:</div>
    <div class="card-actions"><button class="btn btn-sm btn-primary" data-go="#/reminders">לתזכורות</button></div>`;
}

function renderReminders() {
  setTopTitle("תזכורות");
  const list = [...(state.reminders || [])].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  view.innerHTML = `
    <div class="page">
      <div class="page-head"><div><h1>☀️ תזכורות</h1>
        <p class="lead">כרטיסים מסוף השיחות: מה הבנת, איך לפעול ואפירמציות. בבוקר הם מתאחדים לכרטיס אחד במסך הראשי.</p></div></div>
      ${
        list.length
          ? list
              .map(
                (r) => `
        <div class="card reminder-card ${r.done ? "done" : ""}">
          <div class="panel-head"><h3>${esc(r.title)}</h3><span class="card-meta">ל${esc(reminderDayLabel(r.forDay))}${r.done ? " · נקרא" : ""}</span></div>
          <div class="md">${md(r.text)}</div>
          <div class="card-actions">
            ${r.done ? `<button class="btn btn-sm" data-reminder-again="${r.id}">↺ להציג שוב היום</button>` : `<button class="btn btn-sm btn-primary" data-reminder-done="${r.id}">✓ קראתי</button>`}
            <button class="btn btn-sm" data-open="${r.conversationId}">לשיחה</button>
            <button class="btn btn-sm btn-danger" data-reminder-del="${r.id}">מחיקה</button>
          </div>
        </div>`
              )
              .join("")
          : `<div class="card empty-note">עוד אין תזכורות. בסוף שיחה לוחצים "☀️ תזכורת", והיא תחכה כאן ובמסך הראשי.</div>`
      }
    </div>`;
}

// ---------- sources ----------
function renderSources() {
  setTopTitle("מקורות");
  // Broken PDFs are found in the background and marked when the page is drawn again.
  checkPdfs().then(async (bad) => {
    if (!bad.length || location.hash !== "#/sources") return;
    await loadState();
    if (location.hash === "#/sources" && $$(".source-bad").length < bad.length) renderSources();
  });
  const list = activeSources();
  view.innerHTML = `
    <div class="page">
      <div class="page-head">
        <div><h1>📚 מקורות</h1><p class="lead">הידע שעליו המלווה נשען. בוחרים אילו מקורות לכל שיחה או יומן.</p></div>
        <span class="row" style="flex:0 0 auto;gap:6px">
          <button class="btn" data-action="transfer-sources" title="העברת מקורות למכשיר אחר">📦 העברה</button>
          <button class="btn btn-primary" data-action="add-source">＋ הוספת מקור</button>
        </span>
      </div>
      ${
        list.length
          ? `<div class="grid">${list
              .map(
                (s) => `
            <div class="card">
              <div class="card-title">${s.type === "pdf" ? "📕" : "📄"} ${esc(s.title)}</div>
              ${s.description ? `<div class="card-meta">${esc(s.description)}</div>` : ""}
              <div class="card-meta">${s.type === "pdf" ? "PDF" : "טקסט"} · ${fmtSize(s.size)} · ${fmtDate(s.createdAt)}</div>
              ${s.unreadable ? `<div class="card-meta source-bad" style="color:#9a4a3a">⚠️ הקובץ פגום ולא נקרא. כדאי למחוק אותו ולהעלות שוב</div>` : ""}
              <div class="card-actions">
                <button class="btn btn-sm" data-view-source="${s.id}">צפייה</button>
                <button class="btn btn-sm" data-chat-source="${s.id}">💬 שיחה על המקור</button>
                <button class="btn btn-sm btn-danger" data-del-source="${s.id}">מחיקה</button>
              </div>
            </div>`
              )
              .join("")}</div>`
          : `<div class="card empty-chat"><div class="big">📚</div><p>עדיין אין מקורות. אפשר להעלות PDF של ספר, קובץ טקסט, או להדביק סיכום.</p></div>`
      }
    </div>`;
}

const SOURCE_EXT = /\.(pdf|docx|txt|md|markdown|csv|json)$/i;

function openAddSource() {
  let mode = "file";
  openModal(`
    <h2>הוספת מקור</h2>
    <div class="field"><div class="seg" id="srcMode"><button class="on" data-mode="file">📎 קובץ</button><button data-mode="link">🔗 קישור</button><button data-mode="text">✍️ טקסט</button></div></div>
    <div class="field" id="srcLinkField" hidden><label>קישור</label><input class="input" id="srcUrl" type="url" inputmode="url" dir="ltr" placeholder="https://…">
      <span class="hint">קישור לקובץ PDF, לדף באינטרנט או לקובץ ב-Google Drive שפתוח לכל מי שיש לו את הקישור. ספרים שנקראים רק בתוך אתר (כמו Kindle או Google Books) אי אפשר.</span></div>
    <div class="field" id="srcFileField"><label>קבצים</label><input class="input" type="file" id="srcFile" multiple accept=".pdf,.docx,.zip,.txt,.md,.markdown,.csv,.json,text/plain,application/pdf,application/zip,application/vnd.openxmlformats-officedocument.wordprocessingml.document">
      <span class="hint" id="srcFileHint">PDF (עד 30MB), Word, TXT או Markdown - או קובץ ZIP עם הרבה קבצים בפנים. אפשר לבחור כמה קבצים יחד; כל קובץ יהפוך למקור נפרד בשם שלו.</span></div>
    <div class="field" id="srcTitleField"><label>שם המקור</label><input class="input" id="srcTitle" placeholder="למשל: האדם מחפש משמעות - ויקטור פרנקל"></div>
    <div class="field" id="srcDescField"><label>תיאור קצר (לא חובה)</label><input class="input" id="srcDesc" placeholder="על מה המקור ולמה הוא חשוב לי"></div>
    <div class="field" id="srcTextField" hidden><label>תוכן</label><textarea class="textarea" id="srcText" rows="10" placeholder="הדביקו כאן את הטקסט…"></textarea></div>
    <div class="modal-actions"><button class="btn btn-primary" id="srcSave">שמירה</button><button class="btn" data-action="close-modal">ביטול</button></div>`);
  $$("#srcMode button").forEach((b) =>
    b.addEventListener("click", () => {
      mode = b.dataset.mode;
      $$("#srcMode button").forEach((x) => x.classList.toggle("on", x === b));
      $("#srcFileField").hidden = mode !== "file";
      $("#srcTextField").hidden = mode !== "text";
      $("#srcLinkField").hidden = mode !== "link";
      syncFields();
    })
  );
  // Files picked from Google Drive or iCloud on iPhone can turn unreadable if the
  // page waits before reading them, so they are copied into memory right away.
  let picked = [];
  let unreadable = [];
  let reading = null;
  const DEFAULT_HINT = "PDF (עד 30MB), Word, TXT או Markdown - או קובץ ZIP עם הרבה קבצים בפנים. אפשר לבחור כמה קבצים יחד; כל קובץ יהפוך למקור נפרד בשם שלו.";
  // With several files, each one is named after its file, so the name/description fields go away.
  const syncFields = () => {
    const many = mode === "file" && picked.length > 1;
    $("#srcTitleField").hidden = many;
    $("#srcDescField").hidden = many;
  };
  $("#srcFile").addEventListener("change", (e) => {
    const chosen = [...e.target.files];
    const hint = $("#srcFileHint");
    hint.style.color = "";
    hint.textContent = chosen.length ? `קורא ${chosen.length > 1 ? `${chosen.length} קבצים` : "את הקובץ"}…` : DEFAULT_HINT;
    reading = Promise.all(
      chosen.map((f) =>
        f.arrayBuffer().then(
          (buf) => ({ file: new File([buf], f.name, { type: f.type }) }),
          (err) => ({ name: f.name, err })
        )
      )
    ).then(async (results) => {
      picked = [];
      unreadable = results.filter((r) => r.err).map((r) => r.name);
      let zipped = 0;
      const skipped = [];
      for (const r of results.filter((x) => x.file)) {
        const buf = await r.file.arrayBuffer();
        if (!(/\.zip$/i.test(r.file.name) || (isZip(buf) && !/\.docx$/i.test(r.file.name)))) {
          picked.push(r.file);
          continue;
        }
        hint.textContent = `פותח את ${r.file.name}…`;
        try {
          for (const entry of await readZip(buf)) {
            const base = entry.name.split("/").pop();
            if (!base || base.startsWith(".") || entry.name.startsWith("__MACOSX/")) continue;
            if (entry.error || !SOURCE_EXT.test(base)) {
              skipped.push(base);
              continue;
            }
            picked.push(new File([entry.data], base));
            zipped++;
          }
        } catch (err) {
          unreadable.push(`${r.file.name} (${err.message})`);
        }
      }
      const bad = results.filter((r) => r.err);
      const skippedNote = skipped.length ? ` דולגו (סוג לא נתמך): ${skipped.join(", ")}.` : "";
      if (zipped && !bad.length) {
        hint.textContent = `נמצאו ${zipped} קבצים בתוך ה-ZIP${picked.length > zipped ? ` ועוד ${picked.length - zipped} קבצים` : ""} - כל אחד יישמר כמקור.${skippedNote}`;
      } else if (unreadable.length && !bad.length) {
        hint.style.color = "var(--danger)";
        hint.textContent = `לא הצלחתי לפתוח: ${unreadable.join(", ")}.${skippedNote}`;
      } else if (bad.length) {
        hint.style.color = "var(--danger)";
        hint.textContent =
          `לא הצלחתי לקרוא: ${bad.map((b) => b.name).join(", ")}. ` +
          "באייפון זה קורה לפעמים עם קבצים מ-Google Drive. נסו לבחור אותם שוב, או להוריד אותם קודם לטלפון (באפליקציית Drive: ⋯ ← פתח באמצעות ← שמור בקבצים) ולבחור משם.";
        console.error(bad.map((b) => `${b.name}: ${b.err?.name} ${b.err?.message}`).join("\n"));
      } else if (picked.length > 1) {
        hint.textContent = `נבחרו ${picked.length} קבצים - כל אחד יישמר כמקור בשם הקובץ.`;
      } else if (picked.length === 1) {
        hint.textContent = `נבחר: ${picked[0].name} (${fmtSize(picked[0].size)})`;
      } else {
        hint.textContent = DEFAULT_HINT;
      }
      syncFields();
    });
  });
  $("#srcSave").addEventListener("click", async (e) => {
    if (mode === "file" && reading) {
      e.target.disabled = true;
      e.target.innerHTML = '<span class="spinner"></span> קורא קבצים…';
      await reading;
      e.target.disabled = false;
      e.target.textContent = "שמירה";
    }
    const files = picked;
    if (mode === "file" && !files.length && unreadable.length) {
      return toast(`לא הצלחתי לקרוא את ${unreadable.join(", ")}. נסו לבחור שוב, או להוריד קודם לטלפון ולבחור משם.`, true);
    }
    if (mode === "file" && (files.length > 1 || unreadable.length)) return addManySources(files, e.target, unreadable);
    const fd = new FormData();
    fd.append("title", $("#srcTitle").value);
    fd.append("description", $("#srcDesc").value);
    if (mode === "file") {
      const f = files[0];
      if (!f) return toast("בחרו קובץ", true);
      fd.append("file", f);
    } else if (mode === "link") {
      if (!$("#srcUrl").value.trim()) return toast("הדביקו קישור", true);
      fd.append("url", $("#srcUrl").value.trim());
    } else {
      if (!$("#srcText").value.trim()) return toast("הדביקו טקסט", true);
      fd.append("text", $("#srcText").value);
    }
    e.target.disabled = true;
    e.target.innerHTML = mode === "link" ? '<span class="spinner"></span> פותח את הקישור…' : '<span class="spinner"></span> מעלה…';
    try {
      await api("/api/sources", { method: "POST", body: fd });
      closeModal();
      await loadState();
      if (location.hash === "#/sources") renderSources();
      toast("המקור נוסף");
    } catch (err) {
      toast(err.message, true);
      e.target.disabled = false;
      e.target.textContent = "שמירה";
    }
  });
}

async function addManySources(files, button, unreadable = []) {
  button.disabled = true;
  const failed = unreadable.map((n) => `${n}: לא ניתן היה לקרוא את הקובץ (נסו להוריד אותו קודם לטלפון)`);
  for (const [i, f] of files.entries()) {
    button.innerHTML = `<span class="spinner"></span> מוסיף ${i + 1} מתוך ${files.length}…`;
    const fd = new FormData();
    fd.append("file", f);
    try {
      await api("/api/sources", { method: "POST", body: fd });
    } catch (err) {
      failed.push(`${f.name}: ${err.message}`);
    }
  }
  closeModal();
  await loadState();
  if (location.hash === "#/sources") renderSources();
  const added = files.length - (failed.length - unreadable.length);
  if (failed.length) toast(`נוספו ${added} מקורות. לא נוספו: ${failed.join(" · ")}`, true);
  else toast(`נוספו ${added} מקורות`);
}

async function viewSource(id) {
  const s = state.sources.find((x) => x.id === id);
  const { text, url } = await api(`/api/sources/${id}/content`);
  if (url) {
    const data = await (await fetch(url)).arrayBuffer();
    URL.revokeObjectURL(url);
    return openPdfViewer(s.title, data);
  }
  // Markdown (.md files, and text that is written in markdown) is shown formatted.
  const isMd = s.format === "md" || /^#{1,6} \S|^\s*[-*] \S.*\n\s*[-*] \S|\*\*\S[^*\n]*\*\*/m.test(text.slice(0, 20000));
  openModal(`<h2>${esc(s.title)}</h2>${isMd ? `<div class="source-preview md-preview">${md(text)}</div>` : `<div class="source-preview">${esc(text)}</div>`}
    <div class="modal-actions"><button class="btn" data-action="close-modal">סגירה</button></div>`, true);
}

// ---------- templates (structured journals) ----------
function renderTemplates() {
  setTopTitle("יומנים מובנים");
  const mine = state.templates;
  view.innerHTML = `
    <div class="page">
      <div class="page-head">
        <div><h1>🗒️ יומנים מובנים</h1><p class="lead">יומנים לפי שיטות מוכרות. המלווה מכיר/ה את השיטה, מוביל/ה אותך שלב אחרי שלב ומתאים/ה את השאלות למה שאת/ה כותב/ת.</p></div>
        <div class="head-actions">
          <button class="btn btn-primary" id="tAi">✨ יומן בהתאמה אישית</button>
          <button class="btn" data-action="new-template">＋ בנייה ידנית</button>
        </div>
      </div>
      ${
        mine.length
          ? `<h2 class="section-title">היומנים שלי</h2><div class="grid">${mine
              .map(
                (t) => `
            <div class="card">
              <div class="card-title">${esc(t.icon)} ${esc(t.name)}</div>
              <div class="card-meta"><span class="pill">${t.kind === "tasks" ? "מעקב משימות" : t.method ? "לפי שיטה" : "יומן"}</span> · ${t.questions.length} שאלות · ${t.sourceIds.length} מקורות${
                  state.folders.find((f) => f.id === t.folderId) ? ` · 📁 ${esc(state.folders.find((f) => f.id === t.folderId).name)}` : ""
                }</div>
              <div class="card-meta" style="margin-top:6px">${esc(t.about || t.questions.slice(0, 2).join(" · "))}</div>
              <div class="card-actions">
                <button class="btn btn-sm btn-primary" data-start-template="${t.id}">▶ התחלה</button>
                <button class="btn btn-sm" data-edit-template="${t.id}">עריכה</button>
                <button class="btn btn-sm btn-danger" data-del-template="${t.id}">מחיקה</button>
              </div>
            </div>`
              )
              .join("")}</div>`
          : ""
      }
      <h2 class="section-title">ספריית שיטות</h2>
      <div class="grid">${METHODS.map(
        (m) => `
        <div class="card">
          <div class="card-title">${esc(m.icon)} ${esc(m.name)}</div>
          <div class="card-meta">${esc(m.about)}</div>
          <div class="card-actions">
            <button class="btn btn-sm btn-primary" data-start-method="${m.key}">▶ התחלה</button>
            <button class="btn btn-sm" data-preset="${m.key}">התאמה ושמירה</button>
          </div>
        </div>`
      ).join("")}</div>
    </div>`;
  $("#tAi").addEventListener("click", openTemplateBuilder);
}

// Starting a method from the library saves it as one of "my journals" the first time.
async function startMethod(key) {
  const m = METHODS.find((x) => x.key === key);
  let t = state.templates.find((x) => x.methodKey === key);
  try {
    if (!t) {
      t = await api("/api/templates", {
        method: "POST",
        body: { name: m.name, icon: m.icon, kind: m.kind, questions: m.questions, method: m.method, methodKey: m.key, about: m.about, sourceIds: [] },
      });
      await loadState();
    }
    await startTemplate(t.id);
  } catch (err) {
    toast(err.message, true);
  }
}

function openTemplateBuilder() {
  openModal(`
    <h2>✨ יומן בהתאמה אישית</h2>
    <div class="field"><label>איזה יומן היית רוצה?</label>
      <textarea class="textarea" id="tWant" rows="5" placeholder="למשל: יומן לפני שינה שעוזר לי להפסיק לחשוב על העבודה. או: יומן להתמודדות עם פרידה, לפי ACT. או: מעקב הרגלים שבועי לספורט ותזונה."></textarea>
      <span class="hint">המלווה יבנה/תבנה יומן לפי שיטה מתאימה: שם, שאלות ומדריך. אחר כך אפשר לערוך הכל לפני השמירה.</span></div>
    <div class="modal-actions"><button class="btn btn-primary" id="tBuild">✨ בנייה</button><button class="btn" data-action="close-modal">ביטול</button></div>`);
  $("#tWant").focus();
  $("#tBuild").addEventListener("click", async (e) => {
    const description = $("#tWant").value.trim();
    if (!description) return toast("כתבו בכמה מילים איזה יומן אתם רוצים", true);
    if (!getApiKey()) return openSettings();
    e.target.disabled = true;
    e.target.innerHTML = '<span class="spinner"></span> בונה את היומן…';
    try {
      const t = await api("/api/templates/generate", { method: "POST", body: { description } });
      openTemplateEditor(null, { ...t, sourceIds: [], folderId: null, instructions: "" });
    } catch (err) {
      toast(err.message, true);
      e.target.disabled = false;
      e.target.textContent = "✨ בנייה";
    }
  });
}

function openTemplateEditor(t = null, preset = null) {
  const data = t || { name: "", kind: "journal", icon: "📔", questions: ["", "", ""], sourceIds: [], instructions: "", folderId: null, method: "", about: "", ...(preset || {}) };
  let kind = data.kind;
  const sourcesList = activeSources();
  openModal(
    `
    <h2>${t ? "עריכת יומן" : "יומן מובנה חדש"}</h2>
    <div class="row">
      <div class="field" style="flex:3"><label>שם</label><input class="input" id="tName" value="${esc(data.name)}" placeholder="למשל: יומן הכרת תודה"></div>
      <div class="field" style="flex:1;min-width:80px"><label>אייקון</label><input class="input" id="tIcon" value="${esc(data.icon)}" maxlength="4"></div>
    </div>
    <div class="field"><label>סוג</label><div class="seg" id="tKind">
      <button data-kind="journal" class="${kind === "journal" ? "on" : ""}">📔 יומן</button>
      <button data-kind="tasks" class="${kind === "tasks" ? "on" : ""}">✅ מעקב משימות</button></div></div>
    <div class="field"><label>שאלות</label><span class="hint">המלווה ישאל/תשאל אותן לפי הסדר, אחת בכל פעם.</span>
      <div class="q-list" id="qList"></div>
      <button class="btn btn-sm btn-soft" id="addQ" style="align-self:flex-start">＋ שאלה</button></div>
    <div class="field"><label>מקורות שהיומן יתבסס עליהם</label>
      ${
        sourcesList.length
          ? `<div class="checklist">${sourcesList
              .map((s) => `<label class="check"><input type="checkbox" value="${s.id}" ${data.sourceIds.includes(s.id) ? "checked" : ""}> ${esc(s.title)}</label>`)
              .join("")}</div>`
          : `<span class="hint">אין עדיין מקורות - אפשר להוסיף בעמוד "מקורות".</span>`
      }</div>
    <div class="field"><label>תיקייה לשיחות של היומן</label>${folderSelect("tFolder", data.folderId)}</div>
    <details class="field method-box" ${data.method ? "" : ""}><summary>📘 מדריך השיטה למלווה ${data.method ? "" : "(לא חובה)"}</summary>
      <span class="hint">איך המלווה מוביל/ה את היומן: עקרונות השיטה, איך להעמיק ואיך לסכם. השאלות למעלה הן העוגנים.</span>
      <textarea class="textarea" id="tMethod" rows="10" placeholder="למשל: היומן מבוסס על... בכל שלב...">${esc(data.method || "")}</textarea></details>
    <div class="field"><label>הנחיות נוספות למלווה (לא חובה)</label>
      <textarea class="textarea" id="tInstr" rows="3" placeholder="למשל: התמקד/י בכלים מעולם ה-CBT, ותזכיר/י לי לנשום.">${esc(data.instructions)}</textarea></div>
    <div class="modal-actions"><button class="btn btn-primary" id="tSave">שמירה</button><button class="btn" data-action="close-modal">ביטול</button></div>`,
    true
  );

  const qList = $("#qList");
  const renderQs = (qs) => {
    qList.innerHTML = qs
      .map(
        (q, i) => `<div class="q-row"><span class="num">${i + 1}</span><input class="input" value="${esc(q)}" placeholder="שאלה…">
        <button class="icon-btn small" data-q-up="${i}" title="למעלה">↑</button><button class="icon-btn small" data-q-del="${i}" title="מחיקה">✕</button></div>`
      )
      .join("");
  };
  const readQs = () => $$("input", qList).map((i) => i.value);
  renderQs(data.questions);
  $("#addQ").addEventListener("click", () => {
    renderQs([...readQs(), ""]);
    $$("input", qList).at(-1).focus();
  });
  qList.addEventListener("click", (e) => {
    const qs = readQs();
    if (e.target.dataset.qDel !== undefined) {
      qs.splice(+e.target.dataset.qDel, 1);
      renderQs(qs.length ? qs : [""]);
    } else if (e.target.dataset.qUp !== undefined) {
      const i = +e.target.dataset.qUp;
      if (i > 0) [qs[i - 1], qs[i]] = [qs[i], qs[i - 1]];
      renderQs(qs);
    }
  });
  $$("#tKind button").forEach((b) =>
    b.addEventListener("click", () => {
      kind = b.dataset.kind;
      $$("#tKind button").forEach((x) => x.classList.toggle("on", x === b));
    })
  );
  $("#tSave").addEventListener("click", async () => {
    const body = {
      name: $("#tName").value,
      icon: $("#tIcon").value || "📔",
      kind,
      questions: readQs(),
      sourceIds: $$(".checklist input:checked").map((i) => i.value),
      folderId: $("#tFolder").value || null,
      instructions: $("#tInstr").value,
      method: $("#tMethod").value,
      methodKey: data.methodKey || null,
      about: data.about || "",
    };
    try {
      await api(t ? `/api/templates/${t.id}` : "/api/templates", { method: t ? "PUT" : "POST", body });
      closeModal();
      await loadState();
      renderTemplates();
      toast("היומן נשמר");
    } catch (err) {
      toast(err.message, true);
    }
  });
}

function folderSelect(idAttr, selected) {
  return `<select class="select" id="${idAttr}"><option value="">ללא תיקייה</option>${state.folders
    .map((f) => `<option value="${f.id}" ${f.id === selected ? "selected" : ""}>${esc(f.icon)} ${esc(f.name)}</option>`)
    .join("")}</select>`;
}

// ---------- folders ----------
function openFolderEditor(folder = null, onSaved = null) {
  openModal(`
    <h2>${folder ? "עריכת תיקייה" : "תיקייה חדשה"}</h2>
    <div class="row">
      <div class="field" style="flex:3"><label>שם</label><input class="input" id="fName" value="${esc(folder?.name || "")}" placeholder="למשל: יומני בוקר, סיכומי ספרים, זוגיות"></div>
      <div class="field" style="flex:1;min-width:80px"><label>אייקון</label><input class="input" id="fIcon" value="${esc(folder?.icon || "📁")}" maxlength="4"></div>
    </div>
    <div class="field"><label>מקורות של התיקייה</label><span class="hint">ייבחרו אוטומטית בכל שיחה, יומן מובנה או דף יומן שמשויכים לתיקייה.</span>
      ${
        activeSources().length
          ? `<div class="checklist" id="fSources">${activeSources()
              .map((src) => `<label class="check"><input type="checkbox" value="${src.id}" ${(folder?.sourceIds || []).includes(src.id) ? "checked" : ""}> ${esc(src.title)}</label>`)
              .join("")}</div>`
          : `<span class="hint">אין עדיין מקורות. אפשר להוסיף בעמוד "מקורות" ולחזור לכאן.</span>`
      }</div>
    <div class="modal-actions">
      <button class="btn btn-primary" id="fSave">שמירה</button>
      <button class="btn" data-action="close-modal">ביטול</button>
      ${folder ? `<button class="btn btn-danger" id="fDel" style="margin-inline-start:auto">מחיקת תיקייה</button>` : ""}
    </div>`);
  $("#fName").focus();
  $("#fSave").addEventListener("click", async () => {
    try {
      const body = { name: $("#fName").value, icon: $("#fIcon").value, sourceIds: $$("#fSources input:checked").map((i) => i.value) };
      const saved = await api(folder ? `/api/folders/${folder.id}` : "/api/folders", { method: folder ? "PATCH" : "POST", body });
      closeModal();
      await loadState();
      onSaved?.(saved);
    } catch (err) {
      toast(err.message, true);
    }
  });
  $("#fDel")?.addEventListener("click", async () => {
    if (!confirm("למחוק את התיקייה? השיחות שבה יישמרו תחת \"ללא תיקייה\".")) return;
    await api(`/api/folders/${folder.id}`, { method: "DELETE" });
    closeModal();
    await loadState();
  });
}

// ---------- new conversation ----------
function openNewConversation(preselectSourceId = null) {
  const sourcesList = activeSources();
  const currentFolder = state.current?.folderId || null;
  openModal(
    `
    <h2>שיחה חדשה</h2>
    <div class="field"><label>נושא השיחה (לא חובה)</label><input class="input" id="cTitle" placeholder="למשל: מה מעסיק אותי השבוע"></div>
    <div class="field"><label>תיקייה</label>${folderSelect("cFolder", currentFolder)}</div>
    ${
      state.memory?.enabled && state.memory.hasText
        ? `<label class="check"><input type="checkbox" id="cMemory" checked> 🧠 להשתמש בזיכרון (מה שהמלווה כבר יודע/ת עליך)</label>`
        : ""
    }
    <div class="field"><label>מקורות לשיחה</label><span class="hint">המלווה יתבסס/תתבסס על המקורות שתבחרו.</span>
      ${
        sourcesList.length
          ? `<div class="checklist">${sourcesList
              .map(
                (s) =>
                  `<label class="check"><input type="checkbox" value="${s.id}" ${s.id === preselectSourceId ? "checked" : ""}> ${esc(s.title)}<span class="meta">${s.type === "pdf" ? "PDF" : "טקסט"}</span></label>`
              )
              .join("")}</div>`
          : `<span class="hint">אין עדיין מקורות. אפשר לשוחח גם בלי, או <a href="#/sources" data-action="close-modal">להוסיף מקור</a>.</span>`
      }</div>
    ${
      state.templates.length
        ? `<div class="field"><label>או התחלה מיומן מובנה</label><div class="quick-journals">${state.templates
            .map((t) => `<button class="chip-btn" data-start-template="${t.id}">${esc(t.icon)} ${esc(t.name)}</button>`)
            .join("")}</div></div>`
        : ""
    }
    <div class="modal-actions"><button class="btn btn-primary" id="cCreate">פתיחת שיחה</button><button class="btn" data-action="close-modal">ביטול</button></div>`
  );
  const syncFolderSources = () => {
    const fs = state.folders.find((f) => f.id === $("#cFolder").value)?.sourceIds || [];
    $$(".checklist input").forEach((i) => fs.includes(i.value) && (i.checked = true));
  };
  $("#cFolder").addEventListener("change", syncFolderSources);
  syncFolderSources();
  $("#cCreate").addEventListener("click", async () => {
    try {
      const conv = await api("/api/conversations", {
        method: "POST",
        body: {
          title: $("#cTitle").value,
          folderId: $("#cFolder").value || null,
          sourceIds: $$(".checklist input:checked").map((i) => i.value),
          useMemory: $("#cMemory") ? $("#cMemory").checked : true,
        },
      });
      closeModal();
      await loadState();
      location.hash = "#/c/" + conv.id;
    } catch (err) {
      toast(err.message, true);
    }
  });
}

async function startTemplate(templateId) {
  try {
    const conv = await api("/api/conversations", { method: "POST", body: { templateId } });
    closeModal();
    await loadState();
    state.autostart = conv.id;
    location.hash = "#/c/" + conv.id;
  } catch (err) {
    toast(err.message, true);
  }
}

// ---------- chat ----------
async function renderChat(id) {
  const conv = await api(`/api/conversations/${id}`);
  state.current = conv;
  setTopTitle(conv.title);
  const template = state.templates.find((t) => t.id === conv.templateId);
  view.innerHTML = `
    <div class="chat">
      <div class="chat-head">
        <input class="chat-title" id="chatTitle" value="${esc(conv.title)}" aria-label="שם השיחה">
        <div class="chat-tools">
          <button class="btn btn-sm btn-soft" id="btnSummary" title="סיכום, נקודות, מסקנות והארות">📝 סיכום<span class="hide-mobile"> ותובנות</span></button>
          <button class="btn btn-sm btn-soft" id="btnBooks" title="המלצות לספרים לפי השיחה">📖 ספרים</button>
          <button class="btn btn-sm" id="btnSources" title="מקורות השיחה">📎 מקורות<span class="hide-mobile"> (${conv.sourceIds.length})</span></button>
          <button class="btn btn-sm" id="btnMore" title="אפשרויות">⋯</button>
        </div>
      </div>
      <div class="chat-sources">${conv.day ? `<a class="source-chip" href="#/day/${conv.day}">📅 ${esc(dayTitle(conv.day))} · ליומן</a>` : ""}${template ? `<span class="source-chip">${esc(template.icon)} ${esc(template.name)}</span>` : ""}${
        conv.sourceIds.length > 2
          ? `<button class="source-chip" id="chipSources">📚 ${conv.sourceIds.length} מקורות${conv.mode === "library" ? " · קטעים רלוונטיים" : ""}</button>`
          : conv.sourceIds.map((s) => `<span class="source-chip">📄 ${esc(sourceName(s))}</span>`).join("")
      }</div>
      <div class="messages" id="messages"><div class="messages-inner" id="msgInner"></div></div>
      <div class="composer-wrap">
        <div class="composer">
          <textarea id="input" rows="1" placeholder="מה עובר עליך?"></textarea>
          <button class="send-btn" id="send" aria-label="שליחה">➤</button>
        </div>
        <div class="composer-hint">Enter לשליחה · Shift+Enter לשורה חדשה</div>
      </div>
    </div>`;

  renderMessages();

  $("#chatTitle").addEventListener("change", async (e) => {
    const title = e.target.value.trim();
    if (!title) return;
    await api(`/api/conversations/${conv.id}`, { method: "PATCH", body: { title } });
    conv.title = title;
    setTopTitle(title);
    await loadState();
  });

  const input = $("#input");
  const autosize = () => {
    input.style.height = "auto";
    input.style.height = Math.min(input.scrollHeight, 200) + "px";
  };
  input.addEventListener("input", autosize);
  input.addEventListener("keydown", (e) => {
    const touch = matchMedia("(pointer: coarse)").matches;
    if (e.key === "Enter" && !e.shiftKey && !touch && !e.isComposing) {
      e.preventDefault();
      sendMessage();
    }
  });
  $("#send").addEventListener("click", () => sendMessage());
  $("#btnSummary").addEventListener("click", () => runSummary());
  $("#btnBooks").addEventListener("click", () => runConversationBooks());
  $("#btnSources").addEventListener("click", () => openConversationSources());
  $("#chipSources")?.addEventListener("click", () => openConversationSources());
  $("#btnMore").addEventListener("click", () => openConversationMenu());

  if (state.autostart === conv.id || (conv.messages.length && conv.messages.at(-1).role === "user" && conv.messages.at(-1).hidden)) {
    state.autostart = null;
    sendMessage({ opening: true });
  } else if (!matchMedia("(pointer: coarse)").matches) {
    input.focus();
  }
}

function msgHtml(m) {
  return `<div class="msg ${m.role}"><div class="bubble md">${md(m.content)}</div>${m.ts ? `<div class="time">${fmtDate(m.ts)}</div>` : ""}</div>`;
}

function renderMessages(openPanel) {
  const conv = state.current;
  const inner = $("#msgInner");
  if (!inner) return;
  const visible = conv.messages.filter((m) => !m.hidden);
  let html = visible.length
    ? visible.map(msgHtml).join("")
    : `<div class="empty-chat"><div class="big">🕯️</div><p>זה מקום בטוח. אפשר להתחיל מכל מקום - מה שעל הלב עכשיו.</p></div>`;
  if (visible.some((m) => m.role === "assistant")) {
    html += `<div class="end-actions"><span>סיימת לעכשיו?</span>
      <button class="btn btn-sm btn-soft" data-end="summary">📝 סיכום ותובנות</button>
      <button class="btn btn-sm btn-primary" data-end="reminder">☀️ תזכורת ${new Date().getHours() >= 12 ? "למחר בבוקר" : "להיום"}</button></div>`;
  }
  // Saved results stay folded under the conversation, so opening a chat shows the chat.
  if (conv.reminder) html += insightPanel("reminder", `☀️ תזכורת ל${reminderDayLabel(conv.reminder.forDay)}`, conv.reminder, openPanel);
  if (conv.summary) html += insightPanel("summary", "📝 סיכום ותובנות", conv.summary, openPanel);
  if (conv.recommendations) html += insightPanel("books", "📖 ספרים מומלצים", conv.recommendations, openPanel);
  inner.innerHTML = html;
  bindPanelButtons();
  scrollDown();
}

function insightPanel(kind, title, data, openPanel) {
  return `<details class="panel fold" id="panel-${kind}"${openPanel === kind ? " open" : ""}>
    <summary class="panel-head"><h3>${title}</h3><span class="fold-hint"></span></summary>
    <div class="panel-tools"><span class="card-meta">נוצר ${fmtDate(data.createdAt)}</span>
      <span><button class="btn btn-sm" data-copy="${kind}">העתקה</button>
      <button class="btn btn-sm" data-refresh="${kind}">רענון</button></span></div>
    <div class="md">${md(data.text)}</div>
    <button class="btn btn-sm fold-close" data-fold="${kind}">▲ סגירה וחזרה לשיחה</button></details>`;
}

function bindPanelButtons() {
  $$("[data-copy]").forEach((b) =>
    b.addEventListener("click", async () => {
      const kind = b.dataset.copy;
      const text = { summary: state.current.summary, books: state.current.recommendations, reminder: state.current.reminder }[kind].text;
      await navigator.clipboard.writeText(text);
      toast("הועתק");
    })
  );
  $$("[data-refresh]").forEach((b) =>
    b.addEventListener("click", () => ({ summary: runSummary, books: runConversationBooks, reminder: runReminder })[b.dataset.refresh]())
  );
  $$("[data-fold]").forEach((b) =>
    b.addEventListener("click", () => {
      $(`#panel-${b.dataset.fold}`).open = false;
      scrollDown();
    })
  );
  $$("[data-end]").forEach((b) => b.addEventListener("click", () => (b.dataset.end === "summary" ? runSummary() : runReminder())));
}

function scrollDown() {
  const box = $("#messages");
  if (box) box.scrollTop = box.scrollHeight;
}

async function sendMessage({ opening = false, addSourceIds = [] } = {}) {
  if (state.streaming) return;
  const conv = state.current;
  const input = $("#input");
  const text = opening ? "" : input.value.trim();
  if (!opening && !text) return;

  state.streaming = true;
  $("#send").disabled = true;
  if (!opening) {
    conv.messages.push({ role: "user", content: text, ts: new Date().toISOString() });
    input.value = "";
    input.style.height = "auto";
  }
  renderMessages();
  $(".empty-chat", $("#msgInner"))?.remove();

  const holder = document.createElement("div");
  holder.className = "msg assistant";
  holder.innerHTML = `<div class="bubble md"><span class="typing"><i></i><i></i><i></i></span></div>`;
  const panelAnchor = $(".panel", $("#msgInner"));
  $("#msgInner").insertBefore(holder, panelAnchor);
  scrollDown();

  let reply = "";
  let failed = null;
  try {
    const bubble = $(".bubble", holder);
    await streamReply(conv.id, { text, addSourceIds }, (delta) => {
      $(".typing-status", holder)?.remove();
      reply += delta;
      bubble.innerHTML = md(reply);
      const box = $("#messages");
      if (box && box.scrollHeight - box.scrollTop - box.clientHeight < 160) scrollDown();
    }, (status) => {
      if (reply) return;
      let line = $(".typing-status", holder);
      if (!status) return line?.remove();
      if (!line) {
        line = document.createElement("div");
        line.className = "typing-status";
        bubble.appendChild(line);
      }
      line.textContent = status;
    });
  } catch (err) {
    failed = err.message;
  }

  if (state.current !== conv) {
    state.streaming = false;
    return;
  }
  if (reply) {
    conv.messages.push({ role: "assistant", content: reply, ts: new Date().toISOString() });
  } else if (!opening) {
    conv.messages.pop();
    input.value = text;
  }
  if (failed) toast(failed, true);
  if (!getApiKey()) openSettings();
  state.streaming = false;
  $("#send").disabled = false;
  renderMessages();
  loadState();
}

async function runSummary() {
  const conv = state.current;
  const anchor = $("#panel-summary") || document.createElement("div");
  if (!anchor.id) {
    anchor.className = "panel";
    anchor.id = "panel-summary";
    $("#msgInner").appendChild(anchor);
  }
  anchor.innerHTML = `<div class="loading-line"><span class="spinner"></span> מסכם/ת את השיחה ומחלץ/ת תובנות…</div>`;
  anchor.scrollIntoView({ behavior: "smooth", block: "start" });
  try {
    conv.summary = await api(`/api/conversations/${conv.id}/summary`, { method: "POST" });
  } catch (err) {
    toast(err.message, true);
  }
  if (state.current === conv) {
    renderMessages("summary");
    $("#panel-summary")?.scrollIntoView({ behavior: "smooth", block: "start" });
  }
}

const reminderDayLabel = (day) => (day === localDay() ? "היום" : day === shiftDay(localDay(), 1) ? "מחר בבוקר" : dayTitle(day));

async function runReminder() {
  const conv = state.current;
  if (!getApiKey()) return openSettings();
  $(".end-actions")?.remove();
  const anchor = $("#panel-reminder") || document.createElement("div");
  if (!anchor.id) {
    anchor.className = "panel";
    anchor.id = "panel-reminder";
    $("#msgInner").appendChild(anchor);
  }
  anchor.innerHTML = `<div class="loading-line"><span class="spinner"></span> כותב/ת תזכורת: מסקנות, איך לפעול ואפירמציות…</div>`;
  anchor.scrollIntoView({ behavior: "smooth", block: "start" });
  try {
    const r = await api(`/api/conversations/${conv.id}/reminder`, { method: "POST" });
    conv.reminder = { text: r.text, createdAt: r.createdAt, id: r.id, forDay: r.forDay };
    toast(r.forDay === localDay() ? "התזכורת תחכה לך במסך הראשי היום" : "התזכורת תיכנס לכרטיס הבוקר של מחר");
    loadState();
  } catch (err) {
    toast(err.message, true);
  }
  if (state.current === conv) {
    renderMessages("reminder");
    $("#panel-reminder")?.scrollIntoView({ behavior: "smooth", block: "start" });
  }
}

async function runConversationBooks() {
  const conv = state.current;
  const anchor = $("#panel-books") || document.createElement("div");
  if (!anchor.id) {
    anchor.className = "panel";
    anchor.id = "panel-books";
    $("#msgInner").appendChild(anchor);
  }
  anchor.innerHTML = `<div class="loading-line"><span class="spinner"></span> מחפש/ת ספרים שמתאימים לנושאי השיחה…</div>`;
  anchor.scrollIntoView({ behavior: "smooth", block: "start" });
  try {
    conv.recommendations = await api("/api/recommendations", { method: "POST", body: { conversationId: conv.id } });
  } catch (err) {
    toast(err.message, true);
  }
  if (state.current === conv) {
    renderMessages("books");
    $("#panel-books")?.scrollIntoView({ behavior: "smooth", block: "start" });
  }
}

function sourceCheckLine(sid) {
  const bad = state.sources.find((x) => x.id === sid)?.unreadable;
  return `<div class="check">${bad ? "⚠️" : "📄"} ${esc(sourceName(sid))}${bad ? ` <span class="card-meta">· הקובץ פגום ולא נקרא. כדאי למחוק אותו ולהעלות שוב</span>` : ""}</div>`;
}

function openConversationSources() {
  const conv = state.current;
  const others = activeSources().filter((s) => !conv.sourceIds.includes(s.id));
  openModal(`
    <h2>מקורות השיחה</h2>
    ${
      conv.sourceIds.length
        ? `<div class="checklist" style="margin-bottom:14px">${conv.sourceIds.map((s) => sourceCheckLine(s)).join("")}</div>`
        : `<p class="card-meta">לשיחה הזו אין עדיין מקורות.</p>`
    }
    ${
      others.length
        ? `<div class="field"><label>הוספת מקורות לשיחה</label><span class="hint">המקורות יצורפו להודעה הבאה שלך ויהיו זמינים מכאן והלאה.</span>
           <div class="checklist" id="addSrcList">${others.map((s) => `<label class="check"><input type="checkbox" value="${s.id}"> ${esc(s.title)}</label>`).join("")}</div></div>
           <div class="field"><label>ההודעה שתישלח איתם</label><input class="input" id="addSrcMsg" value="הוספתי מקורות חדשים לשיחה. בוא/י נמשיך בהתחשב גם בהם."></div>
           <div class="modal-actions"><button class="btn btn-primary" id="addSrcGo">הוספה ושליחה</button><button class="btn" data-action="close-modal">סגירה</button></div>`
        : `<div class="modal-actions"><button class="btn" data-action="close-modal">סגירה</button><a class="btn" href="#/sources" data-action="close-modal">ניהול מקורות</a></div>`
    }`);
  $("#addSrcGo")?.addEventListener("click", () => {
    const ids = $$("#addSrcList input:checked").map((i) => i.value);
    if (!ids.length) return toast("בחרו מקור אחד לפחות", true);
    const msg = $("#addSrcMsg").value.trim() || "הוספתי מקורות חדשים לשיחה.";
    closeModal();
    $("#input").value = msg;
    sendMessage({ addSourceIds: ids }).then(() => route());
  });
}

function openConversationMenu() {
  const conv = state.current;
  openModal(`
    <h2>אפשרויות שיחה</h2>
    <div class="field"><label>שם השיחה</label><input class="input" id="mvTitle" value="${esc(conv.title)}"></div>
    <div class="field"><label>העברה לתיקייה</label>${folderSelect("mvFolder", conv.folderId)}</div>
    <div class="modal-actions">
      <button class="btn btn-primary" id="mvSave">שמירה</button>
      <button class="btn" id="pinBtn">${conv.pinned ? "ביטול הצמדה" : "📌 הצמדה"}</button>
      <button class="btn" id="exportBtn">⬇ ייצוא לטקסט</button>
      <button class="btn btn-danger" id="delConv" style="margin-inline-start:auto">מחיקת שיחה</button>
    </div>`);
  $("#mvSave").addEventListener("click", async () => {
    const title = $("#mvTitle").value.trim() || conv.title;
    await api(`/api/conversations/${conv.id}`, { method: "PATCH", body: { title, folderId: $("#mvFolder").value || null } });
    conv.folderId = $("#mvFolder").value || null;
    conv.title = title;
    $("#chatTitle").value = title;
    setTopTitle(title);
    closeModal();
    await loadState();
    toast("נשמר");
  });
  $("#pinBtn").addEventListener("click", async () => {
    conv.pinned = !conv.pinned;
    await api(`/api/conversations/${conv.id}`, { method: "PATCH", body: { pinned: conv.pinned } });
    closeModal();
    await loadState();
  });
  $("#exportBtn").addEventListener("click", () => {
    const lines = [`# ${conv.title}`, ""];
    conv.messages.filter((m) => !m.hidden).forEach((m) => lines.push(`**${m.role === "user" ? "אני" : "המלווה"}** (${new Date(m.ts).toLocaleString("he-IL")}):`, m.content, ""));
    if (conv.summary) lines.push("---", conv.summary.text, "");
    if (conv.recommendations) lines.push("---", conv.recommendations.text);
    const blob = new Blob([lines.join("\n")], { type: "text/markdown;charset=utf-8" });
    const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: `${conv.title}.md` });
    a.click();
    URL.revokeObjectURL(a.href);
  });
  $("#delConv").addEventListener("click", async () => {
    if (!confirm("למחוק את השיחה לצמיתות?")) return;
    await api(`/api/conversations/${conv.id}`, { method: "DELETE" });
    closeModal();
    await loadState();
    location.hash = "#/";
  });
}

// ---------- settings & backup ----------
const DAY = 24 * 60 * 60 * 1000;
const BACKUP_EVERY_DAYS = 14;
if (!localStorage.getItem("firstUseAt")) localStorage.setItem("firstUseAt", new Date().toISOString());

function backupDue() {
  if (!state.conversations.some((c) => c.messageCount > 0)) return false;
  if (Date.now() < Number(localStorage.getItem("backupSnoozeUntil") || 0)) return false;
  const since = localStorage.getItem("lastBackupAt") || localStorage.getItem("firstUseAt");
  return Date.now() - new Date(since).getTime() > BACKUP_EVERY_DAYS * DAY;
}

function lastBackupText() {
  const last = localStorage.getItem("lastBackupAt");
  if (!last) return "עדיין לא נשמר גיבוי.";
  const days = Math.floor((Date.now() - new Date(last).getTime()) / DAY);
  return `גיבוי אחרון: ${days === 0 ? "היום" : days === 1 ? "אתמול" : `לפני ${days} ימים`}.`;
}

// On a phone, the share sheet lets the files go straight to iCloud / Google Drive / Files.
// packs: [{ blob, gz, name }] - name without extension. Returns total bytes, or false if cancelled.
async function shareOrDownload(packs, title) {
  const files = packs.map(
    ({ blob, gz, name }) => new File([blob], name + (gz ? ".gz" : ".json"), { type: gz ? "application/gzip" : "application/json" })
  );
  const touch = matchMedia("(pointer: coarse)").matches;
  if (touch && navigator.canShare?.({ files })) {
    try {
      await navigator.share({ files, title });
    } catch (err) {
      if (err.name === "AbortError") return false;
      throw err;
    }
  } else {
    for (const [i, file] of files.entries()) {
      if (i) await new Promise((r) => setTimeout(r, 400)); // browsers drop downloads fired back to back
      const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(file), download: file.name });
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 30000);
    }
  }
  return files.reduce((n, f) => n + f.size, 0);
}

const today = () => new Date().toISOString().slice(0, 10);

async function saveBackup() {
  const size = await shareOrDownload([{ ...(await exportBackup()), name: `journal-backup-${today()}` }], "גיבוי - היומן שלי");
  if (!size) return false;
  localStorage.setItem("lastBackupAt", new Date().toISOString());
  localStorage.removeItem("backupSnoozeUntil");
  renderSidebar();
  toast(`הגיבוי נשמר (${fmtSize(size)})`);
  return true;
}

// Keeps each transfer file small enough for mail / messaging apps.
const PART_LIMIT = 15 * 1024 * 1024;

function splitIntoParts(items) {
  const parts = [];
  let cur = [];
  let size = 0;
  for (const it of items) {
    if (cur.length && size + it.size > PART_LIMIT) {
      parts.push(cur);
      cur = [];
      size = 0;
    }
    cur.push(it.id);
    size += it.size;
  }
  if (cur.length) parts.push(cur);
  return parts;
}

function openTransferSources() {
  const list = activeSources();
  if (!list.length) return toast("אין מקורות להעברה", true);
  openModal(`
    <h2>📦 העברת מקורות למכשיר אחר</h2>
    <p class="card-meta" style="margin-top:-6px">כל המקורות כבר מסומנים - אפשר פשוט ללחוץ "שמירה". אם יש הרבה, הם יתחלקו אוטומטית לכמה קבצים קטנים.
    במכשיר השני: "⚙️ הגדרות וגיבוי" ← "פתיחת קבצים", ובוחרים את כל הקבצים יחד. המקורות <b>נוספים</b> למה שכבר יש שם, בלי למחוק כלום.</p>
    <div class="field">
      <div class="row" style="align-items:center"><span class="label">מקורות</span>
        <button class="btn btn-sm" id="tAll" style="flex:0 0 auto">ניקוי הבחירה</button></div>
      <div class="checklist" id="tList" style="max-height:320px">${list
        .map((s) => `<label class="check"><input type="checkbox" checked value="${s.id}" data-size="${s.size || 0}"> ${s.type === "pdf" ? "📕" : "📄"} ${esc(s.title)}<span class="meta">${fmtSize(s.size)}</span></label>`)
        .join("")}</div>
      <span class="hint" id="tTotal"></span>
    </div>
    <div class="modal-actions"><button class="btn btn-primary" id="tGo">⬇ שמירה</button><button class="btn" data-action="close-modal">ביטול</button></div>`);
  const picked = () => $$("#tList input:checked").map((i) => ({ id: i.value, size: Number(i.dataset.size) }));
  const update = () => {
    const items = picked();
    const boxes = $$("#tList input");
    $("#tAll").textContent = boxes.every((b) => b.checked) ? "ניקוי הבחירה" : "בחירת הכל";
    $("#tGo").disabled = !items.length;
    if (!items.length) return ($("#tTotal").textContent = "לא נבחרו מקורות");
    const total = items.reduce((n, i) => n + i.size, 0);
    const parts = splitIntoParts(items).length;
    $("#tTotal").textContent = `נבחרו ${items.length} מקורות · בערך ${fmtSize(total)}${parts > 1 ? ` · יישמרו ב-${parts} קבצים` : ""}`;
  };
  update();
  $("#tList").addEventListener("change", update);
  $("#tAll").addEventListener("click", () => {
    const boxes = $$("#tList input");
    const all = boxes.every((b) => b.checked);
    boxes.forEach((b) => (b.checked = !all));
    update();
  });
  $("#tGo").addEventListener("click", async (e) => {
    const items = picked();
    const parts = splitIntoParts(items);
    e.target.disabled = true;
    try {
      const packs = [];
      for (const [i, ids] of parts.entries()) {
        e.target.innerHTML = `<span class="spinner"></span> מכין ${parts.length > 1 ? `קובץ ${i + 1} מתוך ${parts.length}` : "קובץ"}…`;
        const suffix = parts.length > 1 ? `-${i + 1}of${parts.length}` : "";
        packs.push({ ...(await exportSources(ids)), name: `journal-sources-${today()}${suffix}` });
      }
      const size = await shareOrDownload(packs, "מקורות - היומן שלי");
      if (size) {
        closeModal();
        toast(`נשמרו ${items.length} מקורות ב-${packs.length > 1 ? `${packs.length} קבצים` : "קובץ אחד"} (${fmtSize(size)})`);
        return;
      }
    } catch (err) {
      toast("השמירה נכשלה: " + err.message, true);
    }
    e.target.disabled = false;
    e.target.textContent = "⬇ שמירה";
  });
}

async function openPackFiles(files) {
  let added = 0;
  let skipped = 0;
  let restored = false;
  const failed = [];
  for (const f of files) {
    try {
      const data = await readPack(f);
      if (data.kind !== "sources" && !confirm(`"${f.name}" הוא גיבוי מלא. שחזור שלו יחליף את כל המידע שבמכשיר הזה. להמשיך?`)) continue;
      const res = await applyPack(data);
      if (res.kind === "sources") {
        added += res.added;
        skipped += res.skipped;
      } else restored = true;
    } catch (err) {
      failed.push(`${f.name}: ${err.message}`);
    }
  }
  closeModal();
  await loadState();
  const msgs = [];
  if (restored) msgs.push("הגיבוי שוחזר");
  if (added) msgs.push(`נוספו ${added} מקורות${skipped ? ` (${skipped} כבר היו קיימים)` : ""}`);
  else if (skipped) msgs.push("כל המקורות כבר קיימים כאן");
  if (failed.length) msgs.push("לא נפתחו: " + failed.join(" · "));
  toast(msgs.join(". ") || "לא נוסף כלום", failed.length > 0);
  location.hash = restored && !added ? "#/" : "#/sources";
  route();
}

function openSettings() {
  const key = getApiKey();
  openModal(`
    <h2>⚙️ הגדרות וגיבוי</h2>
    <div class="field"><label>מפתח API של Anthropic</label>
      <input class="input" id="sKey" type="password" dir="ltr" autocomplete="off" placeholder="sk-ant-..." value="${esc(key)}">
      <span class="hint">יוצרים מפתח ב-console.anthropic.com תחת API Keys. המפתח נשמר רק בדפדפן הזה, במכשיר הזה, ונשלח ישירות ל-Anthropic. כדאי להגדיר לו מגבלת הוצאה בקונסול.</span></div>
    <div class="modal-actions" style="margin-top:0">
      <button class="btn btn-primary" id="sSave">שמירת מפתח</button>
      ${key ? `<button class="btn btn-danger" id="sClear">מחיקת המפתח מהמכשיר</button>` : ""}
    </div>
    <hr style="border:0;border-top:1px solid var(--line);margin:22px 0 16px">
    <div class="field"><label>מה שמור במכשיר הזה</label><span class="hint" id="sStatus">בודק…</span></div>
    <div class="card-meta" style="text-align:center">גרסה ${APP_VERSION || "פיתוח"}</div>
    <div class="field"><label>גיבוי ושחזור</label>
      <span class="hint">כל היומנים, השיחות והמקורות שמורים במכשיר הזה בלבד. כדאי לשמור גיבוי ב-iCloud או ב-Google Drive מדי פעם. בעזרת הקובץ אפשר גם להעביר הכול למכשיר אחר.</span>
      <span class="hint"><b>${lastBackupText()}</b></span></div>
    <div class="modal-actions" style="margin-top:0">
      <button class="btn" id="sExport">⬇ שמירת גיבוי מלא</button>
      <button class="btn" id="sTransfer">📦 העברת מקורות</button>
      <label class="btn">⬆ פתיחת קבצים<input type="file" id="sImport" multiple hidden></label>
    </div>
    <span class="hint" style="display:block;margin-top:8px">ב"פתיחת קבצים" אפשר לבחור כמה קבצים יחד. קובץ מקורות מוסיף בלי למחוק; גיבוי מלא מחליף את הכול.</span>`);
  $("#sSave").addEventListener("click", () => {
    const v = $("#sKey").value.trim();
    if (!v) return toast("הדביקו מפתח", true);
    setApiKey(v);
    closeModal();
    toast("המפתח נשמר");
    if (!location.hash || location.hash === "#/") renderHome();
  });
  $("#sClear")?.addEventListener("click", () => {
    setApiKey("");
    closeModal();
    toast("המפתח נמחק מהמכשיר");
    if (!location.hash || location.hash === "#/") renderHome();
  });
  $("#sExport").addEventListener("click", async () => {
    try {
      if (await saveBackup()) closeModal();
    } catch (err) {
      toast("הגיבוי נכשל: " + err.message, true);
    }
  });
  $("#sTransfer").addEventListener("click", openTransferSources);
  storageStatus().then((st) => {
    const when = st.lastSavedAt ? fmtDate(st.lastSavedAt) : "עוד לא";
    const keep = st.persisted === true ? "האחסון מוגן ממחיקה אוטומטית" : st.persisted === false ? "הדפדפן עדיין לא אישר אחסון קבוע" : "";
    $("#sStatus").innerHTML = `${st.sources} מקורות · ${st.conversations} שיחות · ${st.templates} יומנים מובנים · ${fmtSize(st.used)}<br>
      שמירה אחרונה: ${esc(when)}${keep ? ` · ${keep}` : ""}${
        st.error ? `<br><b style="color:var(--danger)">השמירה האחרונה נכשלה: ${esc(st.error)}</b>` : ""
      }`;
  });
  $("#sImport").addEventListener("change", async (e) => {
    const files = [...e.target.files];
    e.target.value = "";
    if (files.length) await openPackFiles(files);
  });
}

// ---------- books page ----------
// "folder:<id>" for a whole folder, "conv:<id>" for one conversation or journal day.
function booksScopeOptions(selectedFolder) {
  const label = (c) => (c.day ? `📅 יומן · ${dayTitle(c.day)}` : c.title);
  const has = (c) => c.messageCount || c.entryLength;
  const convOptions = (list) =>
    list
      .filter(has)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((c) => `<option value="conv:${c.id}">${esc(label(c))}</option>`)
      .join("");
  const folders = state.folders
    .map((f) => `<option value="folder:${f.id}" ${f.id === selectedFolder ? "selected" : ""}>📁 כל התיקייה: ${esc(f.icon)} ${esc(f.name)}</option>`)
    .join("");
  const perFolder = state.folders
    .map((f) => {
      const opts = convOptions(state.conversations.filter((c) => c.folderId === f.id));
      return opts ? `<optgroup label="${esc(f.icon)} ${esc(f.name)}: שיחה מסוימת">${opts}</optgroup>` : "";
    })
    .join("");
  const loose = convOptions(state.conversations.filter((c) => !c.folderId || !state.folders.some((f) => f.id === c.folderId)));
  return `${folders ? `<optgroup label="תיקייה שלמה">${folders}</optgroup>` : ""}${perFolder}${loose ? `<optgroup label="ללא תיקייה: שיחה מסוימת">${loose}</optgroup>` : ""}`;
}

function scopeBody(value) {
  const [kind, id] = (value || "").split(":");
  return kind === "folder" ? { folderId: id } : kind === "conv" ? { conversationId: id } : {};
}

// Next to each recommended PDF: add it to the sources in one tap.
function addPdfButtons(root) {
  $$("a[href]", root).forEach((a) => {
    if (!/pdf/i.test(a.textContent + a.href) || a.nextElementSibling?.classList.contains("pdf-add")) return;
    const b = document.createElement("button");
    b.className = "btn btn-sm pdf-add";
    b.textContent = "＋ למקורות";
    b.addEventListener("click", async () => {
      b.disabled = true;
      b.innerHTML = '<span class="spinner"></span>';
      const li = a.closest("li, p");
      const heading = li?.closest(".md") ? [...li.closest(".md").querySelectorAll("h3")].filter((h) => h.compareDocumentPosition(li) & Node.DOCUMENT_POSITION_FOLLOWING).at(-1) : null;
      const fd = new FormData();
      fd.append("url", a.href);
      fd.append("title", heading?.textContent.trim() || "");
      try {
        await api("/api/sources", { method: "POST", body: fd });
        await loadState();
        b.textContent = "✓ נוסף";
        toast("הספר נוסף למקורות");
      } catch (err) {
        toast(err.message, true);
        b.disabled = false;
        b.textContent = "＋ למקורות";
      }
    });
    a.after(" ", b);
  });
}

function renderBooks() {
  const scopeFolder = state.booksScope || null;
  state.booksScope = null;
  setTopTitle("המלצות ספרים");
  view.innerHTML = `
    <div class="page">
      <div class="page-head"><div><h1>📖 המלצות ספרים</h1>
        <p class="lead">ספרים שמתאימים לנושאים שעלו בשיחות שלך.</p></div></div>
      <div class="card">
        <div class="row">
          <div class="field"><label>על בסיס</label>
            <select class="select" id="bScope"><option value="">כל השיחות והיומן</option>${booksScopeOptions(scopeFolder)}</select></div>
          <div class="field"><label>בקשה נוספת (לא חובה)</label><input class="input" id="bExtra" placeholder="למשל: רק ספרים קלים לקריאה, או ספרות יפה"></div>
        </div>
        <button class="btn btn-primary" id="bGo">📖 קבלת המלצות</button>
      </div>
      <div id="bResult" style="margin-top:16px">${
        state.booksResult ? `<div class="panel"><div class="md">${md(state.booksResult.text)}</div></div>` : ""
      }</div>
    </div>`;
  addPdfButtons($("#bResult"));
  $("#bGo").addEventListener("click", async (e) => {
    e.target.disabled = true;
    $("#bResult").innerHTML = `<div class="panel"><div class="loading-line"><span class="spinner"></span> קורא/ת את השיחות, בוחר/ת ספרים ומחפש/ת עותקי PDF חינמיים…</div></div>`;
    try {
      state.booksResult = await api("/api/recommendations", {
        method: "POST",
        body: { ...scopeBody($("#bScope").value), extra: $("#bExtra").value },
      });
      $("#bResult").innerHTML = `<div class="panel"><div class="md">${md(state.booksResult.text)}</div></div>`;
      addPdfButtons($("#bResult"));
    } catch (err) {
      $("#bResult").innerHTML = "";
      toast(err.message, true);
    }
    e.target.disabled = false;
  });
}

// ---------- modal & sidebar ----------
function openModal(html, wide = false) {
  $("#modal").className = "modal" + (wide ? " wide" : "");
  $("#modal").innerHTML = `<button class="icon-btn modal-close" data-action="close-modal" aria-label="סגירה">✕</button>` + html;
  $("#modalRoot").hidden = false;
}
function closeModal() {
  $("#modalRoot").hidden = true;
  $("#modal").innerHTML = "";
}
function openSidebar() {
  $(".app").classList.add("sidebar-open");
}
function closeSidebar() {
  $(".app").classList.remove("sidebar-open");
}

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !$("#modalRoot").hidden) closeModal();
});

// ---------- global click delegation ----------
document.addEventListener("click", async (e) => {
  const t = e.target.closest("[data-action],[data-view],[data-go],[data-open],[data-toggle],[data-start-template],[data-edit-template],[data-del-template],[data-preset],[data-start-method],[data-reminder-done],[data-reminder-again],[data-reminder-del],[data-view-source],[data-chat-source],[data-del-source],[data-folder-edit],[data-folder-books]");
  if (!t) return;
  const d = t.dataset;

  if (d.folderEdit) {
    e.stopPropagation();
    return openFolderEditor(state.folders.find((f) => f.id === d.folderEdit));
  }
  if (d.folderBooks) {
    e.stopPropagation();
    state.booksScope = d.folderBooks;
    if (location.hash === "#/books") renderBooks();
    else location.hash = "#/books";
    return;
  }

  switch (d.action) {
    case "new-conversation":
      closeSidebar();
      return openNewConversation();
    case "new-folder":
      return openFolderEditor();
    case "settings":
      closeSidebar();
      return openSettings();
    case "backup-now":
      try {
        if (await saveBackup()) renderHome();
      } catch (err) {
        toast("הגיבוי נכשל: " + err.message, true);
      }
      return;
    case "morning-done":
      await api("/api/morning/done", { method: "POST" });
      await loadState();
      return renderHome();
    case "backup-later":
      localStorage.setItem("backupSnoozeUntil", String(Date.now() + 3 * DAY));
      renderSidebar();
      return renderHome();
    case "transfer-sources":
      return openTransferSources();
    case "add-source":
      return openAddSource();
    case "new-template":
      return openTemplateEditor();
    case "close-modal":
      return closeModal();
    case "open-sidebar":
      return openSidebar();
    case "close-sidebar":
      return closeSidebar();
  }
  if (d.view) location.hash = "#/" + d.view;
  else if (d.go) location.hash = d.go;
  else if (d.open) location.hash = "#/c/" + d.open;
  else if (d.toggle) {
    state.collapsed.has(d.toggle) ? state.collapsed.delete(d.toggle) : state.collapsed.add(d.toggle);
    localStorage.setItem("collapsed", JSON.stringify([...state.collapsed]));
    renderSidebar();
  } else if (d.startTemplate) startTemplate(d.startTemplate);
  else if (d.editTemplate) openTemplateEditor(state.templates.find((x) => x.id === d.editTemplate));
  else if (d.reminderDone || d.reminderAgain) {
    await api(`/api/reminders/${d.reminderDone || d.reminderAgain}`, {
      method: "PATCH",
      body: d.reminderDone ? { done: true } : { done: false, forDay: localDay() },
    });
    await loadState();
    location.hash === "#/reminders" ? renderReminders() : renderHome();
    if (d.reminderAgain) toast("התזכורת תופיע במסך הראשי");
  } else if (d.reminderDel) {
    if (!confirm("למחוק את התזכורת?")) return;
    await api(`/api/reminders/${d.reminderDel}`, { method: "DELETE" });
    await loadState();
    renderReminders();
  } else if (d.preset) {
    const { key, ...m } = METHODS.find((x) => x.key === d.preset);
    openTemplateEditor(null, { ...m, methodKey: key, sourceIds: [], folderId: null, instructions: "" });
  } else if (d.startMethod) startMethod(d.startMethod);
  else if (d.delTemplate) {
    if (!confirm("למחוק את היומן המובנה? שיחות שכבר נוצרו ממנו יישמרו.")) return;
    await api(`/api/templates/${d.delTemplate}`, { method: "DELETE" });
    await loadState();
    renderTemplates();
  } else if (d.viewSource) viewSource(d.viewSource).catch((err) => toast(err.message, true));
  else if (d.chatSource) openNewConversation(d.chatSource);
  else if (d.delSource) {
    if (!confirm("למחוק את המקור?")) return;
    await api(`/api/sources/${d.delSource}`, { method: "DELETE" });
    await loadState();
    renderSources();
  }
});

// ---------- boot ----------
await loadState().catch((e) => toast(e.message, true));
route();
maybeUpdateMemory(4000);
document.addEventListener("visibilitychange", async () => {
  if (document.visibilityState !== "hidden") return;
  await state.flushDay?.();
  await loadState().catch(() => {});
  maybeUpdateMemory(0);
});
// Ask the browser not to evict this site's data under storage pressure.
navigator.storage?.persisted?.().then((done) => done || navigator.storage.persist()).catch(() => {});
