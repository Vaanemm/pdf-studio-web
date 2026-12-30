/**
 * GoodNotes-style Lasso selection tool: circle or tap annotations (including individual strokes
 * inside multi-stroke ink runs), move (even across pages), resize (proportional corners + side
 * stretch handles), recolor/restyle, copy, cut, paste (across pages & PDFs), duplicate, and delete.
 */
import * as model from "./annotations.mjs";
import { ICON, PALETTES, h, hexToRgb, iconNode, pdfApp, rgbToHex } from "./core.mjs";
import { bbox, contains, fromFrac, inflate, lassoCaptureAnnotation, mapPoints, outlinePoints, roundPt, toFrac } from "./geometry.mjs";
import { baseViewport, currentPage, drawLayer, htmlLayer, pageAt, preview, previewedThread, redraw, registerPageOverlay, svg, toPdfPoint } from "./layers.mjs";
import { activeTool, chooseTool, onToolChange } from "./tools.mjs";
import { closeMenu, openPopover } from "./ui.mjs";

const COLORABLE_KINDS = new Set(["ink", "line", "square", "circle", "highlight", "underline", "strikeout", "squiggly", "freetext", "note"]);
const WIDTH_KINDS = new Set(["ink", "line", "square", "circle", "underline", "strikeout", "squiggly"]);
const DASH_KINDS = new Set(["ink", "line", "square", "circle"]);
const LASSO_COLORS = [{ name: "Black", color: "#000000" }, ...PALETTES.markup];
const LASSO_WIDTHS = [1, 2, 3, 5, 8, 12];

let lassoTrail = null; // { page, points: number[], pathEl: SVGPathElement | null }
let lassoSel = null; // { page, fullIds: Set<string>, partialInk: Map<string, Set<number>> }
let lassoClipboard = null; // { items: Array<object>, width: number, height: number, preferSystem: boolean }
let lassoBar = null;
let lassoBarFrame = 0;
let lassoPasteEl = null;
let lassoPasteState = null; // { page, pdfX, pdfY, clientX, clientY, scrollLeft, scrollTop, openedAt, pointerId }
let lassoResizePreview = null; // { page, touchedIds: Set<string> }
let lastPastePos = null; // { page, vx, vy } for offsetting repeated Cmd+V pastes

const lassoWatchers = new Set();

export function onLassoChange(cb) {
  lassoWatchers.add(cb);
  return () => lassoWatchers.delete(cb);
}

function notifyLasso() {
  lassoWatchers.forEach((cb) => cb(lassoSel));
}

export const hasLassoSelection = () => Boolean(lassoSel && (lassoSel.fullIds.size > 0 || lassoSel.partialInk.size > 0));
export const lassoPage = () => lassoSel?.page ?? null;
export const hasLassoClipboard = () => Boolean(lassoClipboard?.items?.length);
export const prefersSystemClipboardForPaste = () => Boolean(lassoClipboard?.preferSystem);

function dispatchToast(message) {
  window.dispatchEvent(new CustomEvent("ps:toast", { detail: { message } }));
}

function allSelectedIds(sel = lassoSel) {
  if (!sel) {
    return [];
  }
  return [...sel.fullIds, ...sel.partialInk.keys()];
}

function selectedCount(sel = lassoSel) {
  return sel ? sel.fullIds.size + sel.partialInk.size : 0;
}

function clearPreviewsFor(sel = lassoSel) {
  if (!sel) {
    return;
  }
  for (const id of allSelectedIds(sel)) {
    preview(id, null);
  }
}

function stripIdentity(a) {
  const { id: _id, ref: _ref, popup: _pop, replyTo: _rt, state: _st, created: _cr, modified: _mo, author: _au, ...clean } = a;
  return clean;
}

function trailPathD(points, viewport) {
  if (!viewport || points.length < 4) {
    return "";
  }
  const parts = [];
  for (let i = 0; i + 1 < points.length; i += 2) {
    const [vx, vy] = viewport.convertToViewportPoint(points[i], points[i + 1]);
    parts.push(`${i === 0 ? "M" : "L"}${roundPt(vx)} ${roundPt(vy)}`);
  }
  parts.push("Z");
  return parts.join(" ");
}

// --- Selection bounds & overlay ----------------------------------------------------------

function itemPoints(a, idxSet) {
  if (idxSet && a.ink) {
    const pts = [];
    for (const i of idxSet) {
      if (a.ink[i]) {
        pts.push(...a.ink[i]);
      }
    }
    return pts;
  }
  return outlinePoints(a);
}

function lassoPdfBbox(usePreview = true, sel = lassoSel) {
  if (!sel) {
    return null;
  }
  const pts = [];
  const lookup = (id) => (usePreview ? previewedThread(id) : model.find(id));
  for (const id of sel.fullIds) {
    const a = lookup(id);
    if (a) {
      pts.push(...itemPoints(a));
    }
  }
  for (const [id, idxSet] of sel.partialInk) {
    const a = lookup(id);
    if (a) {
      const base = model.find(id);
      const src = a.ink && base && a.ink.length === base.ink?.length ? a : base;
      if (src) {
        pts.push(...itemPoints(src, idxSet));
      }
    }
  }
  return pts.length >= 2 ? bbox(pts) : null;
}

function lassoFracBox(usePreview = true, sel = lassoSel) {
  if (!sel) {
    return null;
  }
  const vp = baseViewport(sel.page);
  const pdfBox = lassoPdfBbox(usePreview, sel);
  if (!vp || !pdfBox) {
    return null;
  }
  const [x1, y1, x2, y2] = pdfBox;
  const corners = [[x1, y1], [x2, y2], [x1, y2], [x2, y1]];
  return bbox(corners.flatMap(([x, y]) => toFrac(vp, x, y)));
}

function lassoScreenBox(usePreview = true) {
  if (!lassoSel) {
    return null;
  }
  const ui = htmlLayer(lassoSel.page);
  const fb = lassoFracBox(usePreview);
  if (!ui || !fb) {
    return null;
  }
  const pageRect = ui.getBoundingClientRect();
  return new DOMRect(
    pageRect.left + fb[0] * pageRect.width,
    pageRect.top + fb[1] * pageRect.height,
    (fb[2] - fb[0]) * pageRect.width,
    (fb[3] - fb[1]) * pageRect.height,
  );
}

export function isPointInLassoBox(point) {
  if (!lassoSel || !point || point.page !== lassoSel.page) {
    return false;
  }
  const box = lassoPdfBbox(false);
  if (!box) {
    return false;
  }
  return contains(point.x, point.y, inflate(box, 6 * (point.perPixel ?? 1)));
}

function renderLassoOverlay(index, viewport, layers, addHtml) {
  if (lassoTrail?.page === index && lassoTrail.points.length >= 4) {
    const pathEl = svg("path", { class: "pdf-lasso-trail", d: trailPathD(lassoTrail.points, viewport) });
    layers.draw.append(pathEl);
    lassoTrail.pathEl = pathEl;
  }
  if (!lassoSel || lassoSel.page !== index) {
    return;
  }
  const fb = lassoFracBox(true);
  if (!fb) {
    return;
  }
  const [fx1, fy1, fx2, fy2] = fb;
  const nodes = [];
  if (selectedCount() > 1) {
    const drawMember = (pts) => {
      if (pts.length < 2) {
        return;
      }
      const [mx1, my1, mx2, my2] = bbox(pts);
      const mfb = bbox([[mx1, my1], [mx2, my2], [mx1, my2], [mx2, my1]].flatMap(([x, y]) => toFrac(viewport, x, y)));
      const el = h("div", { className: "pdf-outline lasso-member" });
      Object.assign(el.style, {
        left: `${mfb[0] * 100}%`,
        top: `${mfb[1] * 100}%`,
        width: `${(mfb[2] - mfb[0]) * 100}%`,
        height: `${(mfb[3] - mfb[1]) * 100}%`,
      });
      nodes.push(el);
    };
    for (const id of lassoSel.fullIds) {
      const a = previewedThread(id);
      if (a) {
        drawMember(itemPoints(a));
      }
    }
    for (const [id, idxSet] of lassoSel.partialInk) {
      const a = previewedThread(id);
      const base = model.find(id);
      const src = a?.ink && base && a.ink.length === base.ink?.length ? a : base;
      if (src) {
        drawMember(itemPoints(src, idxSet));
      }
    }
  }
  const frame = h("div", { className: "pdf-lasso-frame" });
  Object.assign(frame.style, {
    left: `${fx1 * 100}%`,
    top: `${fy1 * 100}%`,
    width: `${(fx2 - fx1) * 100}%`,
    height: `${(fy2 - fy1) * 100}%`,
  });
  nodes.push(frame);

  if (!model.readOnlyReason()) {
    const makeHandle = (name, fx, fy, extraClass = "") => {
      const node = h("div", {
        className: `pdf-handle pdf-lasso-handle${extraClass ? ` ${extraClass}` : ""}`,
        dataset: { lassoHandle: name },
      });
      Object.assign(node.style, { left: `${fx * 100}%`, top: `${fy * 100}%` });
      return node;
    };
    nodes.push(
      makeHandle("nw", fx1, fy1),
      makeHandle("ne", fx2, fy1),
      makeHandle("sw", fx1, fy2),
      makeHandle("se", fx2, fy2),
    );
    const midX = (fx1 + fx2) / 2;
    const midY = (fy1 + fy2) / 2;
    if ((fx2 - fx1) * viewport.width >= 28) {
      nodes.push(makeHandle("n", midX, fy1, "pdf-lasso-side"), makeHandle("s", midX, fy2, "pdf-lasso-side"));
    }
    if ((fy2 - fy1) * viewport.height >= 28) {
      nodes.push(makeHandle("w", fx1, midY, "pdf-lasso-side"), makeHandle("e", fx2, midY, "pdf-lasso-side"));
    }
  }
  addHtml(...nodes);
}

// --- Lasso loop drawing & selection ------------------------------------------------------

export function clearLassoSelection({ silent = false } = {}) {
  const prevPage = lassoSel?.page;
  clearPreviewsFor(lassoSel);
  lassoSel = null;
  lassoResizePreview = null;
  hideLassoBar();
  if (prevPage !== undefined) {
    redraw(prevPage);
  }
  if (!silent) {
    notifyLasso();
  }
}

export function startLassoLoop(page, x, y) {
  hideLassoPastePrompt();
  clearLassoSelection();
  model.select(null);
  lassoTrail = { page, points: [roundPt(x), roundPt(y)], pathEl: null };
}

export function updateLassoLoop(x, y) {
  if (!lassoTrail) {
    return;
  }
  const rx = roundPt(x);
  const ry = roundPt(y);
  const pts = lassoTrail.points;
  if (pts.length >= 2 && Math.hypot(rx - pts[pts.length - 2], ry - pts[pts.length - 1]) < 0.8) {
    return;
  }
  pts.push(rx, ry);
  const vp = baseViewport(lassoTrail.page);
  const layer = drawLayer(lassoTrail.page);
  if (!vp || !layer || pts.length < 4) {
    return;
  }
  if (!lassoTrail.pathEl || lassoTrail.pathEl.parentNode !== layer) {
    lassoTrail.pathEl = svg("path", { class: "pdf-lasso-trail" });
    layer.append(lassoTrail.pathEl);
  }
  lassoTrail.pathEl.setAttribute("d", trailPathD(pts, vp));
}

export function clearLassoLoop() {
  if (!lassoTrail) {
    return;
  }
  lassoTrail.pathEl?.remove();
  lassoTrail = null;
}

export function finishLassoLoop() {
  if (!lassoTrail) {
    return false;
  }
  const { page, points } = lassoTrail;
  clearLassoLoop();
  if (points.length < 6) {
    return false;
  }
  const fullIds = new Set();
  const partialInk = new Map();
  for (const a of model.threads()) {
    if (a.page !== page || a.kind === "other") {
      continue;
    }
    const match = lassoCaptureAnnotation(a, points);
    if (!match) {
      continue;
    }
    if (match.full) {
      fullIds.add(a.id);
    } else if (match.strokeIndices?.size) {
      partialInk.set(a.id, match.strokeIndices);
    }
  }
  if (fullIds.size === 0 && partialInk.size === 0) {
    notifyLasso();
    return false;
  }
  lassoSel = { page, fullIds, partialInk };
  redraw(page);
  notifyLasso();
  showLassoBar();
  return true;
}

export function selectSingleForLasso(id) {
  const a = model.find(id);
  if (!a || a.kind === "other") {
    return false;
  }
  hideLassoPastePrompt();
  clearLassoSelection({ silent: true });
  model.select(null);
  lassoSel = { page: a.page, fullIds: new Set([a.id]), partialInk: new Map() };
  redraw(a.page);
  notifyLasso();
  showLassoBar();
  return true;
}

// --- Atomic commit helper (with partial-ink splitting) -----------------------------------

function applyPatchToObject(target, transformFn, styleFn) {
  const geom = transformFn ? mapPoints(target, transformFn) : {};
  const style = styleFn ? styleFn(target) : {};
  return { ...geom, ...style };
}

function materializeAndCommit(transformFn, styleFn, label, { targetPage = lassoSel?.page, deleteSelected = false } = {}) {
  if (!lassoSel || model.readOnlyReason()) {
    return false;
  }
  const sel = lassoSel;
  const srcPage = sel.page;
  clearPreviewsFor(sel);
  const changes = [];
  const added = [];
  const nextFullIds = new Set();

  for (const id of sel.fullIds) {
    const a = model.find(id);
    if (!a) {
      continue;
    }
    if (deleteSelected) {
      changes.push([id, null]);
      continue;
    }
    const patch = applyPatchToObject(a, transformFn, styleFn);
    if (targetPage !== a.page) {
      patch.page = targetPage;
      patch.ref = undefined;
      patch.popup = undefined;
    }
    changes.push([id, patch]);
    nextFullIds.add(id);
  }

  for (const [id, idxSet] of sel.partialInk) {
    const a = model.find(id);
    if (!a || !Array.isArray(a.ink)) {
      continue;
    }
    const selected = [];
    const unselected = [];
    for (let i = 0; i < a.ink.length; i++) {
      if (idxSet.has(i)) {
        selected.push(a.ink[i]);
      } else {
        unselected.push(a.ink[i]);
      }
    }
    if (!selected.length) {
      continue;
    }
    if (unselected.length === 0) {
      if (deleteSelected) {
        changes.push([id, null]);
        continue;
      }
      const patch = applyPatchToObject(a, transformFn, styleFn);
      if (targetPage !== a.page) {
        patch.page = targetPage;
        patch.ref = undefined;
        patch.popup = undefined;
      }
      changes.push([id, patch]);
      nextFullIds.add(id);
      continue;
    }
    changes.push([id, { ink: unselected, rect: bbox(unselected.flat()) }]);
    if (!deleteSelected) {
      const clean = stripIdentity(a);
      const splitBase = model.create({ ...clean, page: targetPage, ink: selected, rect: bbox(selected.flat()) });
      const patch = applyPatchToObject(splitBase, transformFn, styleFn);
      const splitAnn = { ...splitBase, ...patch };
      for (const [key, value] of Object.entries(splitAnn)) {
        if (value === undefined) {
          delete splitAnn[key];
        }
      }
      added.push(splitAnn);
      nextFullIds.add(splitAnn.id);
    }
  }

  if (!changes.length && !added.length) {
    return false;
  }
  lassoSel = deleteSelected ? null : { page: targetPage, fullIds: nextFullIds, partialInk: new Map() };
  model.patchMany(changes, label, added);
  redraw(srcPage);
  if (targetPage !== undefined && targetPage !== srcPage) {
    redraw(targetPage);
  }
  notifyLasso();
  if (lassoSel) {
    showLassoBar();
  } else {
    hideLassoBar();
  }
  return true;
}

// --- Move & Resize -----------------------------------------------------------------------

function previewTransform(transformFn) {
  if (!lassoSel) {
    return;
  }
  for (const id of lassoSel.fullIds) {
    const a = model.find(id);
    if (a) {
      preview(id, mapPoints(a, transformFn));
    }
  }
  for (const [id, idxSet] of lassoSel.partialInk) {
    const a = model.find(id);
    if (!a?.ink) {
      continue;
    }
    const nextInk = a.ink.map((stroke, idx) => {
      if (!idxSet.has(idx)) {
        return stroke;
      }
      const out = [];
      for (let i = 0; i + 1 < stroke.length; i += 2) {
        out.push(...transformFn(stroke[i], stroke[i + 1]).map(roundPt));
      }
      return out;
    });
    preview(id, { ink: nextInk, rect: bbox(nextInk.flat()) });
  }
}

export function previewLassoMove(origin, point) {
  if (!lassoSel || !origin || !point) {
    return;
  }
  const dx = point.x - origin.x;
  const dy = point.y - origin.y;
  previewTransform((x, y) => [x + dx, y + dy]);
}

export function commitLassoMove(origin, clientX, clientY) {
  if (!lassoSel || !origin) {
    return;
  }
  const srcPage = lassoSel.page;
  const point = toPdfPoint(srcPage, clientX, clientY);
  const dx = point.x - origin.x;
  const dy = point.y - origin.y;
  if (Math.hypot(dx, dy) < 0.05) {
    clearPreviewsFor(lassoSel);
    redraw(srcPage);
    showLassoBar();
    return;
  }
  // Check whether the moved group center lands inside a different visible page.
  const srcBox = lassoPdfBbox(false);
  const srcVp = baseViewport(srcPage);
  const srcUi = htmlLayer(srcPage);
  if (srcBox && srcVp && srcUi) {
    const rect = srcUi.getBoundingClientRect();
    const midX = (srcBox[0] + srcBox[2]) / 2 + dx;
    const midY = (srcBox[1] + srcBox[3]) / 2 + dy;
    const [fx, fy] = toFrac(srcVp, midX, midY);
    const centerClientX = rect.left + fx * rect.width;
    const centerClientY = rect.top + fy * rect.height;
    const centerHit = pageAt(centerClientX, centerClientY);
    if (centerHit && centerHit.page !== srcPage) {
      const targetPage = centerHit.page;
      const crossTransform = (x, y) => {
        const [sfx, sfy] = toFrac(srcVp, x + dx, y + dy);
        const cx = rect.left + sfx * rect.width;
        const cy = rect.top + sfy * rect.height;
        const tp = toPdfPoint(targetPage, cx, cy);
        return [tp.x, tp.y];
      };
      materializeAndCommit(crossTransform, null, "Move", { targetPage });
      return;
    }
  }
  materializeAndCommit((x, y) => [x + dx, y + dy], null, "Move");
}

export function beginLassoResize(handle) {
  if (!lassoSel) {
    return null;
  }
  const fromPdf = lassoPdfBbox(false);
  const fromFracBox = lassoFracBox(false);
  if (!fromPdf || !fromFracBox) {
    return null;
  }
  lassoResizePreview = { page: lassoSel.page, touchedIds: new Set(allSelectedIds()) };
  return {
    handle,
    page: lassoSel.page,
    fromPdf,
    fromFracBox,
    lastTransform: null,
  };
}

export function previewLassoResize(state, point, constrain = false) {
  if (!lassoSel || !state || !point) {
    return;
  }
  const vp = baseViewport(state.page);
  if (!vp) {
    return;
  }
  const { handle, fromPdf, fromFracBox } = state;
  let to;
  if (handle.length === 2) {
    // Corner handle: default proportional scaling (since iPad has no Shift key); Shift unlocks free stretch.
    const oppFx = handle.includes("w") ? fromFracBox[2] : fromFracBox[0];
    const oppFy = handle.includes("n") ? fromFracBox[3] : fromFracBox[1];
    const [ax, ay] = fromFrac(vp, oppFx, oppFy);
    const rawW = fromPdf[2] - fromPdf[0];
    const rawH = fromPdf[3] - fromPdf[1];
    let w = Math.max(4, Math.abs(point.x - ax));
    let h = Math.max(4, Math.abs(point.y - ay));
    if (!constrain && rawW >= 1 && rawH >= 1) {
      const minScale = Math.max(4 / Math.min(rawW, rawH), 0.05);
      const s = Math.max(minScale, (w * rawW + h * rawH) / (rawW * rawW + rawH * rawH));
      w = rawW * s;
      h = rawH * s;
    }
    to = [
      point.x < ax ? ax - w : ax,
      point.y < ay ? ay - h : ay,
      point.x < ax ? ax : ax + w,
      point.y < ay ? ay : ay + h,
    ];
  } else {
    // Side handle: single-axis stretch in scale-1 viewport fractions.
    const [pfx, pfy] = toFrac(vp, point.x, point.y);
    let [nfx1, nfy1, nfx2, nfy2] = fromFracBox;
    const minFx = 4 / (vp.width || 1);
    const minFy = 4 / (vp.height || 1);
    if (handle === "w") {
      nfx1 = Math.min(pfx, nfx2 - minFx);
    } else if (handle === "e") {
      nfx2 = Math.max(pfx, nfx1 + minFx);
    } else if (handle === "n") {
      nfy1 = Math.min(pfy, nfy2 - minFy);
    } else if (handle === "s") {
      nfy2 = Math.max(pfy, nfy1 + minFy);
    }
    const c1 = fromFrac(vp, nfx1, nfy1);
    const c2 = fromFrac(vp, nfx2, nfy2);
    to = bbox([...c1, ...c2]);
  }
  const sx = (to[2] - to[0]) / (fromPdf[2] - fromPdf[0] || 1);
  const sy = (to[3] - to[1]) / (fromPdf[3] - fromPdf[1] || 1);
  const transformFn = (x, y) => [to[0] + (x - fromPdf[0]) * sx, to[1] + (y - fromPdf[1]) * sy];
  state.lastTransform = transformFn;
  previewTransform(transformFn);
}

export function commitLassoResize(state) {
  lassoResizePreview = null;
  if (!lassoSel || !state?.lastTransform) {
    clearPreviewsFor(lassoSel);
    if (lassoSel) {
      redraw(lassoSel.page);
      showLassoBar();
    }
    return;
  }
  materializeAndCommit(state.lastTransform, null, "Resize");
}

export function clearLassoResizePreview() {
  if (lassoResizePreview) {
    for (const id of lassoResizePreview.touchedIds) {
      preview(id, null);
    }
    redraw(lassoResizePreview.page);
    lassoResizePreview = null;
  }
}

export function cancelLassoPreview() {
  clearLassoResizePreview();
  if (lassoSel) {
    clearPreviewsFor(lassoSel);
    redraw(lassoSel.page);
  }
}

// --- Color & thickness -------------------------------------------------------------------

export function lassoSelectionStyle() {
  const empty = { color: null, mixedColor: false, hasColorable: false, width: null, hasWidth: false, dashed: false, mixedDashed: false, hasDashable: false };
  if (!lassoSel) {
    return empty;
  }
  const colors = new Set();
  const widths = new Set();
  const dashedValues = new Set();
  let hasColorable = false;
  let hasWidth = false;
  let hasDashable = false;
  for (const id of allSelectedIds()) {
    const a = model.find(id);
    if (!a) {
      continue;
    }
    if (COLORABLE_KINDS.has(a.kind)) {
      hasColorable = true;
      const hex = rgbToHex(a.color);
      if (hex) {
        colors.add(hex);
      }
    }
    if (WIDTH_KINDS.has(a.kind)) {
      hasWidth = true;
      if (typeof a.width === "number") {
        widths.add(a.width);
      }
    }
    if (DASH_KINDS.has(a.kind)) {
      hasDashable = true;
      dashedValues.add(Boolean(a.dashed));
    }
  }
  return {
    color: colors.size === 1 ? [...colors][0] : null,
    mixedColor: colors.size > 1,
    hasColorable,
    width: widths.size === 1 ? [...widths][0] : widths.size > 1 ? [...widths][0] : null,
    hasWidth,
    dashed: dashedValues.size === 1 ? [...dashedValues][0] : false,
    mixedDashed: dashedValues.size > 1,
    hasDashable,
  };
}

export function recolorLassoSelection(hex) {
  if (!lassoSel || !hex || model.readOnlyReason()) {
    return false;
  }
  const rgb = hexToRgb(hex);
  return materializeAndCommit(
    null,
    (a) => (COLORABLE_KINDS.has(a.kind) ? { color: rgb, ...(a.subject === "Dot" && a.fill ? { fill: rgb } : {}) } : {}),
    "Change Color",
  );
}

export function setLassoSelectionWidth(width) {
  const nextWidth = Math.max(0.5, Math.min(20, Number(width) || 2));
  if (!lassoSel || model.readOnlyReason()) {
    return false;
  }
  return materializeAndCommit(
    null,
    (a) => (WIDTH_KINDS.has(a.kind) ? { width: nextWidth } : {}),
    "Change Thickness",
  );
}

export function setLassoSelectionDashed(dashed) {
  const next = Boolean(dashed);
  if (!lassoSel || model.readOnlyReason()) {
    return false;
  }
  return materializeAndCommit(
    null,
    (a) => (DASH_KINDS.has(a.kind) ? { dashed: next ? true : undefined } : {}),
    next ? "Dashed Stroke" : "Solid Stroke",
  );
}

// --- Copy, Cut, Paste, Duplicate, Delete (rotation-safe & cross-document) ---------------

function mapGeometryPoints(template, mapPt) {
  const mapFlat = (flat) => {
    const out = [];
    for (let i = 0; i + 1 < flat.length; i += 2) {
      out.push(...mapPt(flat[i], flat[i + 1]).map(roundPt));
    }
    return out;
  };
  if (template.ink) {
    const ink = template.ink.map(mapFlat);
    return { ...template, ink, rect: bbox(ink.flat()) };
  }
  if (template.line) {
    const line = mapFlat(template.line);
    const out = { ...template, line };
    if (template.curve?.length === 2) {
      out.curve = mapFlat(template.curve);
      out.rect = bbox([...line, ...out.curve]);
    } else {
      out.rect = bbox(line);
    }
    return out;
  }
  if (template.quads) {
    const quads = mapFlat(template.quads);
    return { ...template, quads, rect: bbox(quads) };
  }
  if (template.rect) {
    const corners = mapFlat([
      template.rect[0], template.rect[1],
      template.rect[2], template.rect[1],
      template.rect[2], template.rect[3],
      template.rect[0], template.rect[3],
    ]);
    return { ...template, rect: bbox(corners) };
  }
  return template;
}

function serializeItems(page, entries) {
  const vp = baseViewport(page);
  if (!vp || !entries.length) {
    return null;
  }
  const vPts = [];
  for (const a of entries) {
    const pts = outlinePoints(a);
    for (let i = 0; i + 1 < pts.length; i += 2) {
      vPts.push(...vp.convertToViewportPoint(pts[i], pts[i + 1]));
    }
  }
  if (vPts.length < 2) {
    return null;
  }
  const [vx1, vy1, vx2, vy2] = bbox(vPts);
  const vcx = (vx1 + vx2) / 2;
  const vcy = (vy1 + vy2) / 2;
  const items = entries.map((a) => {
    const clean = stripIdentity(a);
    delete clean.page;
    return mapGeometryPoints(clean, (x, y) => {
      const [vx, vy] = vp.convertToViewportPoint(x, y);
      return [vx - vcx, vy - vcy];
    });
  });
  return { items, width: vx2 - vx1, height: vy2 - vy1, preferSystem: false };
}

function collectSelectedEntries(sel = lassoSel) {
  if (!sel) {
    return [];
  }
  const entries = [];
  for (const id of sel.fullIds) {
    const a = model.find(id);
    if (a) {
      entries.push(a);
    }
  }
  for (const [id, idxSet] of sel.partialInk) {
    const a = model.find(id);
    if (!a?.ink) {
      continue;
    }
    const strokes = a.ink.filter((_, idx) => idxSet.has(idx));
    if (strokes.length) {
      entries.push({ ...a, ink: strokes, rect: bbox(strokes.flat()) });
    }
  }
  return entries;
}

function instantiateClipboard(clip, page, tvx, tvy, { label = "Paste", selectInLasso = true } = {}) {
  const vp = baseViewport(page);
  if (!clip?.items?.length || !vp || model.readOnlyReason()) {
    return false;
  }
  const halfW = clip.width / 2;
  const halfH = clip.height / 2;
  let cx = tvx;
  let cy = tvy;
  if (clip.width < vp.width - 8) {
    cx = Math.max(halfW + 4, Math.min(vp.width - halfW - 4, cx));
  }
  if (clip.height < vp.height - 8) {
    cy = Math.max(halfH + 4, Math.min(vp.height - halfH - 4, cy));
  }
  const created = clip.items.map((tpl) => {
    const mapped = mapGeometryPoints(tpl, (dx, dy) => vp.convertToPdfPoint(cx + dx, cy + dy));
    if (mapped.kind === "line" && mapped.curve?.length === 2) {
      // Keep tight bbox for curved lines.
      const [x1, y1, x2, y2] = mapped.line;
      const [mx, my] = mapped.curve;
      mapped.rect = bbox([x1, y1, mx, my, x2, y2]);
    }
    return model.create({ ...mapped, page });
  });
  model.add(created, label);
  lastPastePos = { page, vx: cx, vy: cy };
  hideLassoPastePrompt();
  if (selectInLasso) {
    if (activeTool() !== "lasso") {
      chooseTool("lasso");
    }
    model.select(null);
    lassoSel = { page, fullIds: new Set(created.map((a) => a.id)), partialInk: new Map() };
    redraw(page);
    notifyLasso();
    showLassoBar();
  } else if (created.length === 1) {
    model.select(created[0].id);
  }
  return true;
}

export function copyLassoSelection() {
  if (!lassoSel) {
    return false;
  }
  const clip = serializeItems(lassoSel.page, collectSelectedEntries(lassoSel));
  if (!clip) {
    return false;
  }
  lassoClipboard = clip;
  dispatchToast("Copied selection");
  return true;
}

export function cutLassoSelection() {
  if (!lassoSel || model.readOnlyReason()) {
    return false;
  }
  const clip = serializeItems(lassoSel.page, collectSelectedEntries(lassoSel));
  if (!clip) {
    return false;
  }
  lassoClipboard = clip;
  materializeAndCommit(null, null, "Cut", { deleteSelected: true });
  dispatchToast("Cut selection");
  return true;
}

export function deleteLassoSelection() {
  if (!lassoSel || model.readOnlyReason()) {
    return false;
  }
  return materializeAndCommit(null, null, "Delete", { deleteSelected: true });
}

export function duplicateLassoSelection() {
  if (!lassoSel || model.readOnlyReason()) {
    return false;
  }
  const page = lassoSel.page;
  const vp = baseViewport(page);
  const pdfBox = lassoPdfBbox(false);
  if (!vp || !pdfBox) {
    return false;
  }
  const clip = serializeItems(page, collectSelectedEntries(lassoSel));
  if (!clip) {
    return false;
  }
  const [x1, y1, x2, y2] = pdfBox;
  const [vx1, vy1, vx2, vy2] = bbox([[x1, y1], [x2, y2], [x1, y2], [x2, y1]].flatMap(([x, y]) => vp.convertToViewportPoint(x, y)));
  return instantiateClipboard(clip, page, (vx1 + vx2) / 2 + 16, (vy1 + vy2) / 2 + 16, { label: "Duplicate", selectInLasso: true });
}

export function copySingleAnnotation(id) {
  const a = model.find(id);
  if (!a || a.kind === "other") {
    return false;
  }
  const clip = serializeItems(a.page, [a]);
  if (!clip) {
    return false;
  }
  lassoClipboard = clip;
  dispatchToast("Copied");
  return true;
}

export function cutSingleAnnotation(id) {
  const a = model.find(id);
  if (!a || a.kind === "other" || model.readOnlyReason()) {
    return false;
  }
  if (!copySingleAnnotation(id)) {
    return false;
  }
  model.remove(id, "Cut");
  dispatchToast("Cut");
  return true;
}

export function pasteLassoAt(page, pdfX, pdfY, { label = "Paste" } = {}) {
  if (!lassoClipboard?.items?.length || model.readOnlyReason()) {
    return false;
  }
  const vp = baseViewport(page);
  if (!vp) {
    return false;
  }
  let tvx;
  let tvy;
  if (typeof pdfX === "number" && typeof pdfY === "number") {
    [tvx, tvy] = vp.convertToViewportPoint(pdfX, pdfY);
  } else {
    const scroller = document.getElementById("viewerContainer");
    const ui = htmlLayer(page);
    if (scroller && ui) {
      const sr = scroller.getBoundingClientRect();
      const ur = ui.getBoundingClientRect();
      const cx = (sr.left + sr.right) / 2;
      const cy = (sr.top + sr.bottom) / 2;
      const fx = Math.max(0.05, Math.min(0.95, (cx - ur.left) / (ur.width || 1)));
      const fy = Math.max(0.05, Math.min(0.95, (cy - ur.top) / (ur.height || 1)));
      tvx = fx * vp.width;
      tvy = fy * vp.height;
    } else {
      tvx = vp.width / 2;
      tvy = vp.height / 2;
    }
    if (lastPastePos && lastPastePos.page === page && Math.hypot(tvx - lastPastePos.vx, tvy - lastPastePos.vy) < 4) {
      tvx = lastPastePos.vx + 16;
      tvy = lastPastePos.vy + 16;
    }
  }
  return instantiateClipboard(lassoClipboard, page, tvx, tvy, { label, selectInLasso: true });
}

export function pasteLassoClipboard() {
  return pasteLassoAt(currentPage(), undefined, undefined, { label: "Paste" });
}

// --- Floating Lasso action bar & Paste pill ----------------------------------------------

function actionBtn(icon, label, onclick, { text, ...props } = {}) {
  const btn = iconNode("button", icon, {
    type: "button",
    className: `pdf-icon-button${text ? " labeled" : ""}`,
    title: label,
    "aria-label": label,
    onmousedown: (event) => event.preventDefault(),
    onclick,
    ...props,
  });
  if (text) {
    btn.append(h("span", {}, text));
  }
  return btn;
}

function openLassoStylePopover(anchorBtn) {
  const style = lassoSelectionStyle();
  const holder = h("div", { className: "pdf-lasso-style-pop", role: "dialog", "aria-label": "Selection style" });

  const swatchRow = h("div", { className: "pdf-lasso-swatch-row" });
  for (const { name, color } of LASSO_COLORS) {
    const active = style.color === color.toUpperCase();
    swatchRow.append(
      h("button", {
        type: "button",
        className: `pdf-pencil-swatch${active ? " active" : ""}`,
        title: name,
        "aria-label": `${name} color`,
        style: { backgroundColor: color },
        onmousedown: (event) => event.preventDefault(),
        onclick: () => {
          recolorLassoSelection(color);
          closeMenu();
        },
      }),
    );
  }
  const customInput = h("input", {
    type: "color",
    className: "pdf-pencil-custom-input",
    "aria-label": "Choose any color",
    value: (style.color ?? "#000000").toLowerCase(),
  });
  customInput.addEventListener("change", () => {
    recolorLassoSelection(customInput.value);
    closeMenu();
  });
  const customSwatch = h(
    "div",
    { className: "pdf-pencil-swatch custom", title: "Custom color" },
    h("span", { className: "pdf-pencil-custom-inner", "aria-hidden": "true" }),
    customInput,
  );
  customSwatch.style.setProperty("--pdf-custom-swatch", style.color ?? "#ffffff");
  swatchRow.append(customSwatch);
  holder.append(swatchRow);

  if (style.hasWidth) {
    const widthRow = h("div", { className: "pdf-pencil-width-chips" });
    for (const w of LASSO_WIDTHS) {
      const dotSize = Math.min(18, Math.max(3, w * 1.4));
      widthRow.append(
        h(
          "button",
          {
            type: "button",
            className: `pdf-pencil-width-chip${style.width !== null && Math.abs(w - style.width) < 0.05 ? " active" : ""}`,
            title: `${w} pt`,
            "aria-label": `${w} pt`,
            onmousedown: (event) => event.preventDefault(),
            onclick: () => {
              setLassoSelectionWidth(w);
              closeMenu();
            },
          },
          h("span", { style: { width: `${dotSize}px`, height: `${dotSize}px` } }),
        ),
      );
    }
    holder.append(widthRow);
  }

  if (style.hasDashable) {
    const isDashedNow = !style.mixedDashed && Boolean(style.dashed);
    const makeDashBtn = (dashed, label, dashAttr) =>
      h(
        "button",
        {
          type: "button",
          className: `pdf-pencil-dash-btn${(dashed ? isDashedNow : !style.mixedDashed && !isDashedNow) ? " active" : ""}`,
          title: label,
          "aria-label": label,
          "aria-pressed": String(dashed ? isDashedNow : !style.mixedDashed && !isDashedNow),
          onmousedown: (event) => event.preventDefault(),
          onclick: () => {
            setLassoSelectionDashed(dashed);
            closeMenu();
          },
        },
        iconNode(
          "span",
          `<svg viewBox="0 0 28 10" width="24" height="10" aria-hidden="true"><line x1="2" y1="5" x2="26" y2="5" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"${dashAttr}/></svg>`,
          { className: "pdf-pencil-dash-icon", "aria-hidden": "true" },
        ),
        h("span", {}, label),
      );
    holder.append(
      h(
        "div",
        { className: "pdf-pencil-dash-row", role: "group", "aria-label": "Stroke style" },
        makeDashBtn(false, "Solid", ""),
        makeDashBtn(true, "Dashed", ' stroke-dasharray="5 4"'),
      ),
    );
  }

  const r = anchorBtn.getBoundingClientRect();
  openPopover(holder, r.left, r.bottom + 6);
}

export function hideLassoBar() {
  lassoBar?.remove();
  lassoBar = null;
  if (lassoBarFrame) {
    cancelAnimationFrame(lassoBarFrame);
    lassoBarFrame = 0;
  }
}

export function showLassoBar() {
  hideLassoBar();
  if (!hasLassoSelection()) {
    return;
  }
  const readOnly = Boolean(model.readOnlyReason());
  const style = lassoSelectionStyle();
  const buttons = [];

  if (!readOnly && (style.hasColorable || style.hasWidth)) {
    const dotBg = style.mixedColor
      ? "conic-gradient(#ff453a, #ffd60a, #30d158, #409cff, #af52de, #ff453a)"
      : (style.color ?? "#000000");
    const colorBtn = actionBtn(
      `<i class="pdf-color-dot" style="background: ${dotBg}"></i>`,
      "Color and thickness",
      (event) => openLassoStylePopover(event.currentTarget),
    );
    buttons.push(colorBtn);
  }
  buttons.push(actionBtn(ICON.copy, "Copy", () => copyLassoSelection()));
  if (!readOnly) {
    buttons.push(
      actionBtn(ICON.cut, "Cut", () => cutLassoSelection()),
      actionBtn(ICON.duplicate, "Duplicate", () => duplicateLassoSelection()),
      actionBtn(ICON.trash, "Delete", () => deleteLassoSelection()),
    );
  }

  lassoBar = h("div", { className: "pdf-actionbar pdf-lasso-bar", role: "toolbar", "aria-label": "Lasso selection actions" }, buttons);
  document.body.append(lassoBar);
  placeLassoBar();
}

function placeLassoBar() {
  lassoBarFrame = 0;
  if (!lassoBar || !lassoSel) {
    return;
  }
  const anchor = lassoScreenBox(true);
  const viewport = document.getElementById("viewerContainer")?.getBoundingClientRect();
  if (!anchor || !viewport) {
    return;
  }
  const { width, height } = lassoBar.getBoundingClientRect();
  const pencilBar = document.querySelector(".pdf-pencil-bar")?.getBoundingClientRect();
  const minTop = Math.max(viewport.top + 8, pencilBar ? pencilBar.bottom + 8 : 0);
  const onScreen = anchor.bottom > viewport.top && anchor.top < viewport.bottom;
  lassoBar.style.visibility = onScreen ? "" : "hidden";
  const left = Math.max(viewport.left + 8, Math.min(anchor.left + anchor.width / 2 - width / 2, viewport.right - width - 8));
  const top = anchor.top - height - 10 >= minTop ? anchor.top - height - 10 : Math.min(viewport.bottom - height - 8, anchor.bottom + 10);
  Object.assign(lassoBar.style, { left: `${Math.round(left)}px`, top: `${Math.round(top)}px` });
}

function queueLassoBar() {
  if (lassoBar && !lassoBarFrame) {
    lassoBarFrame = requestAnimationFrame(placeLassoBar);
  }
}

export const isLassoPastePromptRecent = () =>
  Boolean(lassoPasteState && performance.now() - lassoPasteState.openedAt < 800);

function placeLassoPastePrompt() {
  if (!lassoPasteEl || !lassoPasteState) {
    return;
  }
  const { page, pdfX, pdfY, clientX, clientY } = lassoPasteState;
  let anchorX = clientX;
  let anchorY = clientY;
  const vp = baseViewport(page);
  const ui = htmlLayer(page);
  if (vp && ui && typeof pdfX === "number" && typeof pdfY === "number") {
    const [fx, fy] = toFrac(vp, pdfX, pdfY);
    const ur = ui.getBoundingClientRect();
    anchorX = ur.left + fx * ur.width;
    anchorY = ur.top + fy * ur.height;
  }
  const { width, height } = lassoPasteEl.getBoundingClientRect();
  const pencilBar = document.querySelector(".pdf-pencil-bar")?.getBoundingClientRect();
  const minTop = Math.max(12, pencilBar ? pencilBar.bottom + 8 : 56);
  const left = Math.max(8, Math.min(anchorX - width / 2, window.innerWidth - width - 8));
  const top = anchorY - height - 14 >= minTop ? anchorY - height - 14 : Math.min(window.innerHeight - height - 8, anchorY + 14);
  Object.assign(lassoPasteEl.style, { left: `${Math.round(left)}px`, top: `${Math.round(top)}px` });
}

export function hideLassoPastePrompt() {
  lassoPasteEl?.remove();
  lassoPasteEl = null;
  lassoPasteState = null;
}

export function showLassoPastePrompt(page, pdfX, pdfY, clientX, clientY, { pointerId = null } = {}) {
  hideLassoPastePrompt();
  if (!hasLassoClipboard() || model.readOnlyReason()) {
    return;
  }
  const scroller = document.getElementById("viewerContainer");
  lassoPasteState = {
    page,
    pdfX,
    pdfY,
    clientX,
    clientY,
    scrollLeft: scroller?.scrollLeft ?? 0,
    scrollTop: scroller?.scrollTop ?? 0,
    openedAt: performance.now(),
    pointerId,
  };
  const btn = actionBtn(
    ICON.paste,
    "Paste",
    () => {
      hideLassoPastePrompt();
      pasteLassoAt(page, pdfX, pdfY);
    },
    {
      text: "Paste",
      onpointerdown: (event) => {
        event.preventDefault();
        event.stopPropagation();
      },
    },
  );
  lassoPasteEl = h("div", { className: "pdf-actionbar pdf-lasso-paste", role: "toolbar", "aria-label": "Paste selection" }, btn);
  document.body.append(lassoPasteEl);
  placeLassoPastePrompt();
}

// --- Initialization ----------------------------------------------------------------------

let initialized = false;

export function setupLasso() {
  if (initialized) {
    return;
  }
  initialized = true;
  registerPageOverlay(renderLassoOverlay);

  model.onChange((reason) => {
    if (reason === "load") {
      clearLassoLoop();
      clearLassoSelection();
      hideLassoPastePrompt();
      return;
    }
    if (reason === "replace" && lassoSel) {
      let changed = false;
      for (const id of [...lassoSel.fullIds]) {
        if (!model.find(id)) {
          lassoSel.fullIds.delete(id);
          changed = true;
        }
      }
      for (const id of [...lassoSel.partialInk.keys()]) {
        if (!model.find(id)) {
          lassoSel.partialInk.delete(id);
          changed = true;
        }
      }
      if (!hasLassoSelection()) {
        clearLassoSelection();
      } else if (changed) {
        redraw(lassoSel.page);
        notifyLasso();
        showLassoBar();
      }
    }
  });

  onToolChange((tool) => {
    if (tool !== "lasso") {
      clearLassoLoop();
      if (hasLassoSelection()) {
        clearLassoSelection();
      }
    }
  });

  const scroller = document.getElementById("viewerContainer");
  scroller?.addEventListener("scroll", () => {
    if (lassoPasteState) {
      if (Math.hypot(scroller.scrollLeft - lassoPasteState.scrollLeft, scroller.scrollTop - lassoPasteState.scrollTop) > 40) {
        hideLassoPastePrompt();
      } else {
        placeLassoPastePrompt();
      }
    }
    queueLassoBar();
  }, { passive: true });
  window.addEventListener("resize", () => {
    queueLassoBar();
    placeLassoPastePrompt();
  });
  window.addEventListener("blur", () => {
    if (lassoClipboard) {
      lassoClipboard.preferSystem = true;
    }
  });
  document.addEventListener(
    "pointerdown",
    (event) => {
      if (!lassoPasteEl || lassoPasteEl.contains(event.target)) {
        return;
      }
      if (lassoPasteState && (event.pointerId === lassoPasteState.pointerId || performance.now() - lassoPasteState.openedAt < 80)) {
        return;
      }
      hideLassoPastePrompt();
    },
    true,
  );
  for (const name of ["scalechanging", "rotationchanging", "pagerendered"]) {
    pdfApp().eventBus.on(name, queueLassoBar);
  }
}
