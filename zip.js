// Minimal ZIP reader for the browser (stored and deflate entries, ZIP64 offsets),
// plus plain-text extraction from Word .docx files, which are ZIPs themselves.

const u16 = (v, o) => v.getUint16(o, true);
const u32 = (v, o) => v.getUint32(o, true);
const u64 = (v, o) => Number(v.getBigUint64(o, true));

export function isZip(buf) {
  const b = new Uint8Array(buf, 0, Math.min(4, buf.byteLength));
  return b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04;
}

async function inflateRaw(bytes) {
  if (typeof DecompressionStream === "undefined") {
    throw new Error("הדפדפן לא תומך בפתיחת קבצי ZIP. עדכנו את מערכת ההפעלה או את הדפדפן.");
  }
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function decodeName(bytes, utf8Flag) {
  try {
    return new TextDecoder("utf-8", { fatal: !utf8Flag }).decode(bytes);
  } catch {
    // Old Windows zips use a legacy code page; Hebrew there is usually cp1255.
    try {
      return new TextDecoder("windows-1255").decode(bytes);
    } catch {
      return new TextDecoder("latin1").decode(bytes);
    }
  }
}

// Returns [{ name, data: Uint8Array }] for every file (folders skipped).
export async function readZip(buf) {
  const v = new DataView(buf);
  const bytes = new Uint8Array(buf);
  let eocd = -1;
  for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 65557); i--) {
    if (u32(v, i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("קובץ ה-ZIP פגום או לא שלם.");

  let count = u16(v, eocd + 10);
  let cdOffset = u32(v, eocd + 16);
  if (cdOffset === 0xffffffff || count === 0xffff) {
    const loc = eocd - 20;
    if (loc >= 0 && u32(v, loc) === 0x07064b50) {
      const z64 = u64(v, loc + 8);
      count = u64(v, z64 + 32);
      cdOffset = u64(v, z64 + 48);
    }
  }

  const out = [];
  let p = cdOffset;
  for (let n = 0; n < count; n++) {
    if (u32(v, p) !== 0x02014b50) throw new Error("קובץ ה-ZIP פגום.");
    const flags = u16(v, p + 8);
    const method = u16(v, p + 10);
    let compSize = u32(v, p + 20);
    let size = u32(v, p + 24);
    const nameLen = u16(v, p + 28);
    const extraLen = u16(v, p + 30);
    const commentLen = u16(v, p + 32);
    let local = u32(v, p + 42);
    const name = decodeName(bytes.subarray(p + 46, p + 46 + nameLen), flags & 0x800);

    // ZIP64 extra field carries the real sizes/offset when the 32-bit ones are maxed out.
    let e = p + 46 + nameLen;
    const eEnd = e + extraLen;
    while (e + 4 <= eEnd) {
      const id = u16(v, e);
      const len = u16(v, e + 2);
      if (id === 0x0001) {
        let q = e + 4;
        if (size === 0xffffffff) (size = u64(v, q)), (q += 8);
        if (compSize === 0xffffffff) (compSize = u64(v, q)), (q += 8);
        if (local === 0xffffffff) local = u64(v, q);
      }
      e += 4 + len;
    }
    p = eEnd + commentLen;

    if (name.endsWith("/")) continue;
    if (flags & 0x1) {
      out.push({ name, error: "הקובץ מוגן בסיסמה" });
      continue;
    }
    if (u32(v, local) !== 0x04034b50) throw new Error("קובץ ה-ZIP פגום.");
    const start = local + 30 + u16(v, local + 26) + u16(v, local + 28);
    const raw = bytes.subarray(start, start + compSize);
    if (method === 0) out.push({ name, data: raw.slice() });
    else if (method === 8) out.push({ name, data: await inflateRaw(raw) });
    else out.push({ name, error: "שיטת דחיסה לא נתמכת" });
  }
  return out;
}

const W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";

// Text of a .docx, paragraph by paragraph.
export async function docxToText(buf) {
  const entries = await readZip(buf);
  const doc = entries.find((x) => x.name === "word/document.xml" && x.data);
  if (!doc) throw new Error("זה לא קובץ Word תקין.");
  const xml = new DOMParser().parseFromString(new TextDecoder().decode(doc.data), "application/xml");
  const paras = [];
  for (const para of xml.getElementsByTagNameNS(W_NS, "p")) {
    let line = "";
    const walk = (node) => {
      for (const ch of node.childNodes) {
        if (ch.namespaceURI === W_NS && ch.localName === "t") line += ch.textContent;
        else if (ch.namespaceURI === W_NS && ch.localName === "tab") line += "\t";
        else if (ch.namespaceURI === W_NS && (ch.localName === "br" || ch.localName === "cr")) line += "\n";
        else if (ch.namespaceURI === W_NS && ch.localName === "p") continue; // nested paragraphs are visited on their own
        else if (ch.childNodes?.length) walk(ch);
      }
    };
    walk(para);
    paras.push(line);
  }
  return paras.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
