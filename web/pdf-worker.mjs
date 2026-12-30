/**
 * Dedicated Web Worker for heavy PDF engine operations (pdf-lib parsing, baking, page transforms).
 * Keeps background auto-bakes and page edits completely off the main UI thread so Apple Pencil
 * writing never freezes.
 */

globalThis.__PDF_STUDIO_FONTS_BASE__ = new URL("../resources/fonts/", import.meta.url).href;

const ALLOWED_OPS = new Set([
  "parsePdf",
  "mergeAnnotations",
  "deletePages",
  "rotatePages",
  "perform",
  "createPdf",
  "insertPageWithTemplate",
]);

let enginePromise = null;
function loadEngine() {
  return (enginePromise ??= import("./pdf-engine.mjs"));
}

function collectTransfers(result) {
  const transfers = [];
  const maybeAdd = (value) => {
    if (
      value instanceof Uint8Array &&
      value.byteOffset === 0 &&
      value.byteLength === value.buffer.byteLength &&
      !transfers.includes(value.buffer)
    ) {
      transfers.push(value.buffer);
    }
  };
  maybeAdd(result);
  if (result && typeof result === "object") {
    maybeAdd(result.viewBytes);
  }
  return transfers;
}

self.addEventListener("message", async (event) => {
  const { id, op, args = [] } = event.data ?? {};
  if (id === undefined || !ALLOWED_OPS.has(op)) {
    self.postMessage({ id, ok: false, error: `Unsupported pdf worker op: ${String(op)}` });
    return;
  }
  try {
    const engine = await loadEngine();
    const fn = engine[op];
    if (typeof fn !== "function") {
      throw new Error(`Missing pdf engine export: ${op}`);
    }
    const result = await fn(...args);
    const transfers = collectTransfers(result);
    self.postMessage({ id, ok: true, result }, transfers);
  } catch (err) {
    self.postMessage({ id, ok: false, error: err?.message || String(err) });
  }
});
