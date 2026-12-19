// Full-screen PDF reader inside the app. An iPhone home-screen app can't open a
// PDF in a new tab, so pages are drawn here with pdf.js, as they scroll into view.

const BASE = new URL("./vendor/pdfjs/", import.meta.url).href;
let pdfjs;

async function loadPdfjs() {
  if (!pdfjs) {
    pdfjs = await import("./vendor/pdfjs/pdf.min.mjs?v=202612191617");
    pdfjs.GlobalWorkerOptions.workerSrc = BASE + "pdf.worker.min.mjs";
  }
  return pdfjs;
}

export async function openPdfViewer(title, data) {
  const overlay = document.createElement("div");
  overlay.className = "pdf-viewer";
  overlay.innerHTML = `
    <div class="pdf-bar">
      <button class="icon-btn" data-close aria-label="סגירה">✕</button>
      <div class="pdf-title"></div>
      <div class="pdf-count"></div>
    </div>
    <div class="pdf-pages"><div class="pdf-loading"><span class="spinner"></span> פותח את הקובץ…</div></div>`;
  overlay.querySelector(".pdf-title").textContent = title;
  document.body.append(overlay);
  document.body.style.overflow = "hidden";

  let doc, observer;
  const close = () => {
    observer?.disconnect();
    doc?.destroy();
    overlay.remove();
    document.body.style.overflow = "";
    removeEventListener("keydown", onKey);
  };
  const onKey = (e) => e.key === "Escape" && close();
  addEventListener("keydown", onKey);
  overlay.querySelector("[data-close]").addEventListener("click", close);

  const pagesEl = overlay.querySelector(".pdf-pages");
  try {
    const lib = await loadPdfjs();
    doc = await lib.getDocument({
      data: new Uint8Array(data.slice(0)),
      cMapUrl: BASE + "cmaps/",
      cMapPacked: true,
      standardFontDataUrl: BASE + "standard_fonts/",
    }).promise;
  } catch (err) {
    pagesEl.innerHTML = `<div class="pdf-loading">לא הצלחתי לפתוח את הקובץ (${err.message || err}).</div>`;
    return;
  }
  if (!overlay.isConnected) return doc.destroy();
  pagesEl.innerHTML = "";
  const count = overlay.querySelector(".pdf-count");
  count.textContent = `${doc.numPages} עמ׳`;

  const width = Math.min(pagesEl.clientWidth - 16, 900);
  const first = await doc.getPage(1);
  const ratio = first.getViewport({ scale: 1 }).height / first.getViewport({ scale: 1 }).width;
  const slots = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const slot = document.createElement("div");
    slot.className = "pdf-page";
    slot.dataset.page = n;
    slot.style.width = width + "px";
    slot.style.height = Math.round(width * ratio) + "px";
    pagesEl.append(slot);
    slots.push(slot);
  }

  const drawn = new Set();
  const draw = async (slot) => {
    const n = +slot.dataset.page;
    if (drawn.has(n)) return;
    drawn.add(n);
    try {
      const page = await doc.getPage(n);
      const base = page.getViewport({ scale: 1 });
      const scale = width / base.width;
      const dpr = Math.min(devicePixelRatio || 1, 2);
      const vp = page.getViewport({ scale: scale * dpr });
      const canvas = document.createElement("canvas");
      canvas.width = Math.floor(vp.width);
      canvas.height = Math.floor(vp.height);
      slot.style.height = Math.round(vp.height / dpr) + "px";
      await page.render({ canvasContext: canvas.getContext("2d"), viewport: vp }).promise;
      slot.replaceChildren(canvas);
    } catch {
      drawn.delete(n);
    }
  };

  // Draw pages near the screen; free far-away ones so long books don't run the phone out of memory.
  observer = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        const n = +e.target.dataset.page;
        if (e.isIntersecting) {
          draw(e.target);
        } else if (drawn.has(n) && Math.abs(e.boundingClientRect.top) > innerHeight * 6) {
          drawn.delete(n);
          e.target.replaceChildren();
        }
      }
    },
    { root: pagesEl, rootMargin: "800px 0px" }
  );
  slots.forEach((s) => observer.observe(s));
  const showPage = () => {
    const mid = pagesEl.scrollTop + pagesEl.clientHeight / 3;
    const cur = slots.find((s) => s.offsetTop + s.offsetHeight > mid) || slots[slots.length - 1];
    count.textContent = `עמ׳ ${cur.dataset.page} מתוך ${doc.numPages}`;
  };
  pagesEl.addEventListener("scroll", showPage, { passive: true });
  showPage();
}
