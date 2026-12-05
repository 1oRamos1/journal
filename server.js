import express from "express";
import multer from "multer";
import Anthropic from "@anthropic-ai/sdk";
import fs from "fs/promises";
import { existsSync, mkdirSync } from "fs";
import path from "path";
import crypto from "crypto";
import { fileURLToPath } from "url";

const here = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.JOURNAL_DATA_DIR || path.join(here, "data");
const SOURCES_DIR = path.join(DATA_DIR, "sources");
const DB_FILE = path.join(DATA_DIR, "db.json");
const PORT = Number(process.env.PORT) || 3000;
const MODEL = "claude-opus-5-5";
// On a safety-classifier refusal, the API re-runs the request on a fallback model.
const FALLBACK_BETA = "server-side-fallback-2026-07-01";

mkdirSync(SOURCES_DIR, { recursive: true });

const client = new Anthropic();

// ---------- storage ----------

const emptyDb = () => ({ sources: [], folders: [], templates: [], conversations: [] });
let db = emptyDb();
if (existsSync(DB_FILE)) {
  db = { ...emptyDb(), ...JSON.parse(await fs.readFile(DB_FILE, "utf8")) };
}

let saveChain = Promise.resolve();
function save() {
  saveChain = saveChain.then(async () => {
    const tmp = DB_FILE + ".tmp";
    await fs.writeFile(tmp, JSON.stringify(db, null, 2));
    await fs.rename(tmp, DB_FILE);
  });
  return saveChain;
}

const id = () => crypto.randomUUID();
const now = () => new Date().toISOString();
const find = (list, itemId) => db[list].find((x) => x.id === itemId);

function sourceFile(src) {
  return path.join(SOURCES_DIR, src.id + (src.type === "pdf" ? ".pdf" : ".txt"));
}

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

async function documentBlocks(sourceIds) {
  const blocks = [];
  for (const sid of sourceIds) {
    const src = find("sources", sid);
    if (!src) continue;
    if (src.type === "pdf") {
      const data = (await fs.readFile(sourceFile(src))).toString("base64");
      blocks.push({
        type: "document",
        source: { type: "base64", media_type: "application/pdf", data },
        title: src.title,
      });
    } else {
      const data = await fs.readFile(sourceFile(src), "utf8");
      blocks.push({
        type: "document",
        source: { type: "text", media_type: "text/plain", data },
        title: src.title,
      });
    }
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

function textOf(message) {
  return message.content
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("");
}

async function oneShot({ system, content, effort = "medium" }) {
  const stream = client.beta.messages.stream({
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
  if (message.stop_reason === "refusal") {
    throw new Error("הבקשה נדחתה על ידי המודל. נסו לנסח אחרת.");
  }
  return textOf(message);
}

function apiErrorMessage(err) {
  if (err instanceof Anthropic.AuthenticationError) return "מפתח ה-API של Anthropic חסר או לא תקין.";
  if (err instanceof Anthropic.RateLimitError) return "יותר מדי בקשות כרגע. נסו שוב בעוד רגע.";
  if (err instanceof Anthropic.BadRequestError) return "הבקשה נדחתה: " + err.message;
  if (err instanceof Anthropic.APIError) return `שגיאת API (${err.status}): ${err.message}`;
  return err?.message || "שגיאה לא צפויה";
}

// ---------- app ----------

const app = express();
app.use(express.json({ limit: "20mb" }));
app.use(express.static(path.join(here, "public")));

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 30 * 1024 * 1024 } });

const wrap = (fn) => (req, res) =>
  Promise.resolve(fn(req, res)).catch((err) => {
    console.error(err);
    if (!res.headersSent) res.status(500).json({ error: apiErrorMessage(err) });
  });

app.get("/api/state", (req, res) => {
  res.json({
    sources: db.sources,
    folders: db.folders,
    templates: db.templates,
    conversations: db.conversations.map(({ messages, ...c }) => ({
      ...c,
      messageCount: messages.filter((m) => !m.hidden).length,
    })),
  });
});

// sources
app.post(
  "/api/sources",
  upload.single("file"),
  wrap(async (req, res) => {
    const src = { id: id(), createdAt: now() };
    if (req.file) {
      const name = Buffer.from(req.file.originalname, "latin1").toString("utf8");
      const isPdf = req.file.mimetype === "application/pdf" || /\.pdf$/i.test(name);
      src.type = isPdf ? "pdf" : "text";
      src.title = req.body.title?.trim() || name.replace(/\.[^.]+$/, "");
      await fs.writeFile(sourceFile(src), isPdf ? req.file.buffer : req.file.buffer.toString("utf8"));
      src.size = req.file.size;
    } else {
      const text = req.body.text?.trim();
      if (!text) return res.status(400).json({ error: "חסר תוכן למקור" });
      src.type = "text";
      src.title = req.body.title?.trim() || text.slice(0, 40);
      await fs.writeFile(sourceFile(src), text);
      src.size = Buffer.byteLength(text);
    }
    src.description = req.body.description?.trim() || "";
    db.sources.push(src);
    await save();
    res.json(src);
  })
);

app.get(
  "/api/sources/:id/content",
  wrap(async (req, res) => {
    const src = find("sources", req.params.id);
    if (!src) return res.status(404).end();
    if (src.type === "pdf") return res.sendFile(sourceFile(src));
    res.json({ text: await fs.readFile(sourceFile(src), "utf8") });
  })
);

app.delete(
  "/api/sources/:id",
  wrap(async (req, res) => {
    const src = find("sources", req.params.id);
    if (!src) return res.status(404).end();
    const inUse = db.conversations.some(
      (c) => c.sourceIds.includes(src.id) || c.messages.some((m) => m.addedSourceIds?.includes(src.id))
    );
    if (inUse) {
      // Conversations replay their sources on every turn, so keep the file
      // and only hide the source from the library.
      src.archived = true;
    } else {
      db.sources = db.sources.filter((s) => s.id !== src.id);
      await fs.rm(sourceFile(src), { force: true });
    }
    db.templates.forEach((t) => (t.sourceIds = t.sourceIds.filter((s) => s !== src.id)));
    await save();
    res.json({ ok: true });
  })
);

// folders
app.post(
  "/api/folders",
  wrap(async (req, res) => {
    const name = req.body.name?.trim();
    if (!name) return res.status(400).json({ error: "חסר שם לתיקייה" });
    const folder = { id: id(), name, icon: req.body.icon || "📁", createdAt: now() };
    db.folders.push(folder);
    await save();
    res.json(folder);
  })
);

app.patch(
  "/api/folders/:id",
  wrap(async (req, res) => {
    const folder = find("folders", req.params.id);
    if (!folder) return res.status(404).end();
    if (req.body.name?.trim()) folder.name = req.body.name.trim();
    if (req.body.icon) folder.icon = req.body.icon;
    await save();
    res.json(folder);
  })
);

app.delete(
  "/api/folders/:id",
  wrap(async (req, res) => {
    db.folders = db.folders.filter((f) => f.id !== req.params.id);
    db.conversations.forEach((c) => {
      if (c.folderId === req.params.id) c.folderId = null;
    });
    await save();
    res.json({ ok: true });
  })
);

// templates (structured journals / task trackers)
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

app.post(
  "/api/templates",
  wrap(async (req, res) => {
    const t = cleanTemplate(req.body);
    if (!t.name || !t.questions.length) return res.status(400).json({ error: "צריך שם ולפחות שאלה אחת" });
    const template = { id: id(), createdAt: now(), ...t };
    db.templates.push(template);
    await save();
    res.json(template);
  })
);

app.put(
  "/api/templates/:id",
  wrap(async (req, res) => {
    const template = find("templates", req.params.id);
    if (!template) return res.status(404).end();
    const t = cleanTemplate(req.body);
    if (!t.name || !t.questions.length) return res.status(400).json({ error: "צריך שם ולפחות שאלה אחת" });
    Object.assign(template, t);
    await save();
    res.json(template);
  })
);

app.delete(
  "/api/templates/:id",
  wrap(async (req, res) => {
    db.templates = db.templates.filter((t) => t.id !== req.params.id);
    await save();
    res.json({ ok: true });
  })
);

// conversations
app.post(
  "/api/conversations",
  wrap(async (req, res) => {
    const template = req.body.templateId ? find("templates", req.body.templateId) : null;
    const sourceIds = (req.body.sourceIds || template?.sourceIds || []).filter((s) => find("sources", s));
    const date = new Date().toLocaleDateString("he-IL");
    const conv = {
      id: id(),
      title: req.body.title?.trim() || (template ? `${template.name} · ${date}` : `שיחה חדשה · ${date}`),
      folderId: req.body.folderId ?? template?.folderId ?? null,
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
    if (template) {
      conv.messages.push({ role: "user", content: "בוא/י נתחיל.", hidden: true, ts: now() });
    }
    db.conversations.push(conv);
    await save();
    res.json(conv);
  })
);

app.get("/api/conversations/:id", (req, res) => {
  const conv = find("conversations", req.params.id);
  if (!conv) return res.status(404).json({ error: "השיחה לא נמצאה" });
  res.json(conv);
});

app.patch(
  "/api/conversations/:id",
  wrap(async (req, res) => {
    const conv = find("conversations", req.params.id);
    if (!conv) return res.status(404).end();
    if (req.body.title?.trim()) conv.title = req.body.title.trim();
    if ("folderId" in req.body) conv.folderId = req.body.folderId || null;
    if ("pinned" in req.body) conv.pinned = !!req.body.pinned;
    await save();
    res.json(conv);
  })
);

app.delete(
  "/api/conversations/:id",
  wrap(async (req, res) => {
    db.conversations = db.conversations.filter((c) => c.id !== req.params.id);
    await save();
    res.json({ ok: true });
  })
);

// Send a message (or run the opening turn of a structured journal) and stream the reply as SSE.
app.post(
  "/api/conversations/:id/messages",
  wrap(async (req, res) => {
    const conv = find("conversations", req.params.id);
    if (!conv) return res.status(404).json({ error: "השיחה לא נמצאה" });

    const text = req.body.text?.trim();
    const addSources = (req.body.addSourceIds || []).filter(
      (s) => find("sources", s) && !conv.sourceIds.includes(s)
    );
    if (text) {
      const msg = { role: "user", content: text, ts: now() };
      if (addSources.length) {
        msg.addedSourceIds = addSources;
        conv.sourceIds.push(...addSources);
      }
      conv.messages.push(msg);
    } else if (conv.messages.at(-1)?.role !== "user") {
      return res.status(400).json({ error: "הודעה ריקה" });
    }
    conv.updatedAt = now();
    await save();

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

    const controller = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) controller.abort();
    });

    let reply = "";
    try {
      const stream = client.beta.messages.stream(
        {
          model: MODEL,
          max_tokens: 64000,
          betas: [FALLBACK_BETA],
          fallbacks: "default",
          thinking: { type: "adaptive" },
          output_config: { effort: "medium" },
          cache_control: { type: "ephemeral" },
          system: conv.system,
          messages: await buildMessages(conv),
        },
        { signal: controller.signal }
      );
      stream.on("text", (delta) => {
        reply += delta;
        send("delta", { text: delta });
      });
      const final = await stream.finalMessage();
      if (final.stop_reason === "refusal" && !reply) {
        reply = "אני לא יכול/ה להשיב על זה בצורה הזו. אפשר לנסח מחדש?";
        send("delta", { text: reply });
      }
    } catch (err) {
      if (controller.signal.aborted) {
        // client went away; keep whatever arrived
      } else {
        console.error(err);
        send("error", { error: apiErrorMessage(err) });
      }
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
    send("done", { ok: !!reply });
    res.end();
  })
);

// Summary: overview, key points, conclusions, insights.
app.post(
  "/api/conversations/:id/summary",
  wrap(async (req, res) => {
    const conv = find("conversations", req.params.id);
    if (!conv) return res.status(404).end();
    if (!conv.messages.some((m) => m.role === "assistant")) {
      return res.status(400).json({ error: "אין עדיין מספיק תוכן לסיכום" });
    }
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
    res.json(conv.summary);
  })
);

// Book recommendations based on one conversation, a folder, or everything.
app.post(
  "/api/recommendations",
  wrap(async (req, res) => {
    const { conversationId, folderId, extra } = req.body;
    let convs;
    if (conversationId) convs = [find("conversations", conversationId)].filter(Boolean);
    else if (folderId) convs = db.conversations.filter((c) => c.folderId === folderId);
    else convs = db.conversations;
    convs = convs.filter((c) => c.messages.some((m) => m.role === "assistant"));
    if (!convs.length) return res.status(400).json({ error: "אין עדיין שיחות להמליץ על פיהן" });

    // Use summaries where they exist; otherwise the (recent part of the) transcript.
    const material = convs
      .slice(-25)
      .map((c) => {
        const body = c.summary?.text || transcript(c).slice(-12000);
        return `### ${c.title}\n${body}`;
      })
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
      const conv = find("conversations", conversationId);
      conv.recommendations = rec;
      await save();
    }
    res.json(rec);
  })
);

app.get("*", (req, res) => res.sendFile(path.join(here, "public", "index.html")));

app.listen(PORT, () => {
  console.log(`📔 היומן פועל בכתובת http://localhost:${PORT}`);
});
