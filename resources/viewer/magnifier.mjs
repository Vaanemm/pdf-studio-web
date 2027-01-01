/**
 * macOS Preview-style rectangular Magnifier (Loupe) toggled with `<` (or `` ` `` on US keyboards).
 * Renders a crisp high-DPI clipped PDF tile around the cursor on an offscreen canvas with an
 * instant fallback from pdf.js's existing page canvas, and clones the page's annotation layers
 * (markup, draw, ui) directly into the lens so highlights blend via mix-blend-mode: multiply.
 */
import * as model from "./annotations.mjs";
import { h, pdfApp, pdfViewer } from "./core.mjs";

const LENS_W = 480;
const LENS_H = 260;
const HALF_W = 240;
const HALF_H = 130;
const LENS_MARGIN = 8;
const DEFAULT_MAG = 2.5;
const MIN_MAG = 1.5;
const MAX_MAG = 6.0;
const TILE_MULT = 2.2;
const MAX_TILE_W = 2048;
const MAX_TILE_H = 1536;
const MAX_RENDER_SCALE = 12;

let active = false;
let mag = DEFAULT_MAG;
let lastX = 0;
let lastY = 0;
let hasPointer = false;
let rafId = 0;
let badgeTimer = 0;
let generation = 0;
let initialized = false;

let root = null;
let lens = null;
let canvas = null;
let ctx = null;
let badge = null;

let clonedPageIndex = null;
let clonedLayers = null;
let annotationsDirty = true;
let lastLayoutW = 0;
let lastLayoutH = 0;

let cachedTile = null;
let pendingRender = null;

const getContainer = () => document.getElementById("viewerContainer");

function ensureDom() {
  if (root) {
    return;
  }
  canvas = h("canvas", { className: "pdf-magnifier-canvas" });
  ctx = canvas.getContext("2d");
  badge = h("div", { className: "pdf-magnifier-badge" });
  lens = h("div", { className: "pdf-magnifier-lens" }, canvas, badge);
  root = h("div", { className: "pdf-magnifier", hidden: true, "aria-hidden": "true" }, lens);
  document.body.append(root);
}

function hideLens() {
  if (root) {
    root.hidden = true;
  }
  getContainer()?.classList.remove("pdf-magnifier-active");
}

function cancelPendingRender() {
  if (!pendingRender) {
    return;
  }
  if (pendingRender.timer) {
    clearTimeout(pendingRender.timer);
  }
  try {
    pendingRender.task?.cancel();
  } catch {
    // Ignore cancellation errors on finished tasks.
  }
  pendingRender = null;
}

function invalidateTile() {
  generation += 1;
  cachedTile = null;
  cancelPendingRender();
}

function clearClonedLayers() {
  if (clonedLayers) {
    clonedLayers.image?.remove();
    clonedLayers.markup?.remove();
    clonedLayers.draw?.remove();
    clonedLayers.ui?.remove();
    clonedLayers = null;
  }
  clonedPageIndex = null;
  lastLayoutW = 0;
  lastLayoutH = 0;
}

function hideClonedLayers() {
  if (!clonedLayers) {
    return;
  }
  for (const el of [clonedLayers.image, clonedLayers.markup, clonedLayers.draw, clonedLayers.ui]) {
    if (el) {
      el.hidden = true;
    }
  }
}

function stripIds(node) {
  if (!node) {
    return;
  }
  if (node.removeAttribute) {
    node.removeAttribute("id");
  }
  for (const el of node.querySelectorAll?.("[id]") ?? []) {
    el.removeAttribute("id");
  }
}

function cloneLayer(pageDiv, selector, isUi = false) {
  const source = pageDiv.querySelector(`:scope > ${selector}`);
  if (!source) {
    return null;
  }
  const clone = source.cloneNode(true);
  stripIds(clone);
  if (isUi) {
    for (const unwanted of clone.querySelectorAll(".pdf-outline, .pdf-handle, .pdf-textbox-editor")) {
      unwanted.remove();
    }
  }
  return clone;
}

function syncClonedLayers(pageIndex, pageDiv, layoutW, layoutH, tx, ty) {
  if (pageIndex !== clonedPageIndex || annotationsDirty) {
    clearClonedLayers();
    const image = cloneLayer(pageDiv, ".pdf-image-layer");
    const markup = cloneLayer(pageDiv, ".pdf-markup-layer");
    const draw = cloneLayer(pageDiv, ".pdf-draw-layer");
    const ui = cloneLayer(pageDiv, ".pdf-ui-layer", true);
    for (const el of [image, markup, draw, ui]) {
      if (el) {
        lens.insertBefore(el, badge);
      }
    }
    clonedLayers = { image, markup, draw, ui };
    clonedPageIndex = pageIndex;
    annotationsDirty = false;
  }
  const sizeChanged = layoutW !== lastLayoutW || layoutH !== lastLayoutH;
  if (sizeChanged) {
    lastLayoutW = layoutW;
    lastLayoutH = layoutH;
  }
  const transform = `translate3d(${tx}px, ${ty}px, 0)`;
  for (const el of [clonedLayers.image, clonedLayers.markup, clonedLayers.draw, clonedLayers.ui]) {
    if (!el) {
      continue;
    }
    el.hidden = false;
    if (sizeChanged) {
      el.style.width = `${layoutW}px`;
      el.style.height = `${layoutH}px`;
    }
    el.style.transform = transform;
  }
}

function findTargetPage(viewerEl, x, y) {
  const pages = viewerEl.querySelectorAll(".page");
  const reachX = HALF_W / mag;
  const reachY = HALF_H / mag;
  const srcLeft = x - reachX;
  const srcRight = x + reachX;
  const srcTop = y - reachY;
  const srcBottom = y + reachY;

  let bestIntersecting = null;
  let bestDist = Infinity;

  for (const pageDiv of pages) {
    const refEl =
      pageDiv.querySelector(".pdf-ui-layer") ??
      pageDiv.querySelector(".canvasWrapper") ??
      pageDiv;
    const rect = refEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      continue;
    }
    if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
      return { pageDiv, rect };
    }
    const intersects =
      rect.right >= srcLeft &&
      rect.left <= srcRight &&
      rect.bottom >= srcTop &&
      rect.top <= srcBottom;
    if (intersects) {
      const dx = Math.max(rect.left - x, 0, x - rect.right);
      const dy = Math.max(rect.top - y, 0, y - rect.bottom);
      const dist = Math.hypot(dx, dy);
      if (dist < bestDist) {
        bestDist = dist;
        bestIntersecting = { pageDiv, rect };
      }
    }
  }
  return bestIntersecting;
}

function coversRect(tile, pageIndex, rotation, renderScale, needLeft, needTop, needRight, needBottom) {
  if (!tile) {
    return false;
  }
  if (tile.pageIndex !== pageIndex || tile.rotation !== rotation) {
    return false;
  }
  if (Math.abs(tile.renderScale - renderScale) / renderScale >= 0.02) {
    return false;
  }
  return (
    tile.originX <= needLeft + 1 &&
    tile.originY <= needTop + 1 &&
    tile.originX + tile.width >= needRight - 1 &&
    tile.originY + tile.height >= needBottom - 1
  );
}

function scheduleTileRender(pageView, pageIndex, rotation, renderScale, tileFullW, tileFullH, cxTile, cyTile) {
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  const tileMaxW = Math.min(MAX_TILE_W, Math.round(LENS_W * TILE_MULT * dpr));
  const tileMaxH = Math.min(MAX_TILE_H, Math.round(LENS_H * TILE_MULT * dpr));
  const fullCeilW = Math.max(1, Math.ceil(tileFullW));
  const fullCeilH = Math.max(1, Math.ceil(tileFullH));
  const tileW = Math.max(1, Math.min(tileMaxW, fullCeilW));
  const tileH = Math.max(1, Math.min(tileMaxH, fullCeilH));
  const originX = Math.max(0, Math.min(Math.round(cxTile - tileW / 2), Math.max(0, fullCeilW - tileW)));
  const originY = Math.max(0, Math.min(Math.round(cyTile - tileH / 2), Math.max(0, fullCeilH - tileH)));

  const hadPending = pendingRender !== null;
  cancelPendingRender();
  const gen = generation;

  const entry = {
    task: null,
    timer: 0,
    pageIndex,
    rotation,
    renderScale,
    originX,
    originY,
    width: tileW,
    height: tileH,
  };
  pendingRender = entry;

  const run = () => {
    entry.timer = 0;
    if (!active || gen !== generation || pendingRender !== entry) {
      return;
    }
    const offCanvas = document.createElement("canvas");
    offCanvas.width = tileW;
    offCanvas.height = tileH;
    const offCtx = offCanvas.getContext("2d");
    if (!offCtx) {
      if (pendingRender === entry) {
        pendingRender = null;
      }
      return;
    }
    offCtx.fillStyle = "#ffffff";
    offCtx.fillRect(0, 0, tileW, tileH);

    const tileViewport = pageView.viewport.clone({
      scale: renderScale,
      offsetX: -originX,
      offsetY: -originY,
    });
    const task = pageView.pdfPage.render({
      canvasContext: offCtx,
      viewport: tileViewport,
      annotationStorage: pdfViewer()?.pdfDocument?.annotationStorage,
    });
    entry.task = task;

    task.promise.then(
      () => {
        if (pendingRender === entry) {
          pendingRender = null;
        }
        if (gen !== generation || !active) {
          return;
        }
        cachedTile = {
          pageIndex,
          rotation,
          renderScale,
          originX,
          originY,
          width: tileW,
          height: tileH,
          canvas: offCanvas,
        };
        schedulePaint();
      },
      (error) => {
        if (pendingRender === entry) {
          pendingRender = null;
        }
        if (gen !== generation || error?.name === "RenderingCancelledException") {
          return;
        }
      },
    );
  };

  if (hadPending) {
    entry.timer = setTimeout(run, 35);
  } else {
    run();
  }
}

function paint() {
  rafId = 0;
  if (!active) {
    return;
  }
  const container = getContainer();
  const viewerEl = document.getElementById("viewer");
  if (!container || !viewerEl || !pdfViewer()?.pdfDocument) {
    hideLens();
    return;
  }
  ensureDom();

  const containerRect = container.getBoundingClientRect();
  if (
    lastX < containerRect.left ||
    lastX > containerRect.right ||
    lastY < containerRect.top ||
    lastY > containerRect.bottom
  ) {
    hideLens();
    return;
  }

  root.hidden = false;
  container.classList.add("pdf-magnifier-active");
  const minX = containerRect.left + LENS_MARGIN;
  const maxX = Math.max(minX, containerRect.right - LENS_W - LENS_MARGIN);
  const minY = containerRect.top + LENS_MARGIN;
  const maxY = Math.max(minY, containerRect.bottom - LENS_H - LENS_MARGIN);
  const lensX = Math.min(Math.max(lastX - HALF_W, minX), maxX);
  const lensY = Math.min(Math.max(lastY - HALF_H, minY), maxY);
  root.style.transform = `translate3d(${Math.round(lensX)}px, ${Math.round(lensY)}px, 0)`;

  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  const canvasW = Math.round(LENS_W * dpr);
  const canvasH = Math.round(LENS_H * dpr);
  if (canvas.width !== canvasW || canvas.height !== canvasH) {
    canvas.width = canvasW;
    canvas.height = canvasH;
  }

  ctx.save();
  ctx.fillStyle = getComputedStyle(container).backgroundColor || "#2a2a2e";
  ctx.fillRect(0, 0, canvasW, canvasH);

  const target = findTargetPage(viewerEl, lastX, lastY);
  if (!target) {
    ctx.restore();
    hideClonedLayers();
    return;
  }

  const { pageDiv, rect: pageRect } = target;
  const pageIndex = Number(pageDiv.dataset.pageNumber) - 1;
  const pageView = Number.isInteger(pageIndex) && pageIndex >= 0 ? pdfViewer()?.getPageView(pageIndex) : null;

  const localX = lastX - pageRect.left;
  const localY = lastY - pageRect.top;
  const tx = HALF_W - localX * mag;
  const ty = HALF_H - localY * mag;
  const layoutW = pageRect.width * mag;
  const layoutH = pageRect.height * mag;
  const fullW = layoutW * dpr;
  const fullH = layoutH * dpr;

  // White page backdrop.
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(tx * dpr, ty * dpr, fullW, fullH);

  // Instant fallback from pdf.js's existing page canvas.
  const srcCanvas = pageView?.canvas ?? pageDiv.querySelector(".canvasWrapper canvas");
  if (srcCanvas && srcCanvas.width > 0 && srcCanvas.height > 0) {
    try {
      ctx.drawImage(srcCanvas, tx * dpr, ty * dpr, fullW, fullH);
    } catch {
      // Ignore transient detached/invalid canvas draws.
    }
  }

  // Crisp high-DPI tile overlay & background render.
  if (pageView?.pdfPage && pageView?.viewport) {
    const baseVp = pageView.viewport.clone({ scale: 1 });
    if (baseVp.width > 0) {
      const desiredScale = fullW / baseVp.width;
      const renderScale = Math.min(desiredScale, MAX_RENDER_SCALE);
      const scaleRatio = renderScale / desiredScale;
      const rotation = pageView.viewport.rotation;

      if (
        cachedTile &&
        cachedTile.pageIndex === pageIndex &&
        cachedTile.rotation === rotation &&
        Math.abs(cachedTile.renderScale - renderScale) / renderScale < 0.02
      ) {
        ctx.drawImage(
          cachedTile.canvas,
          tx * dpr + cachedTile.originX / scaleRatio,
          ty * dpr + cachedTile.originY / scaleRatio,
          cachedTile.width / scaleRatio,
          cachedTile.height / scaleRatio,
        );
      }

      const tileFullW = fullW * scaleRatio;
      const tileFullH = fullH * scaleRatio;
      const cxTile = localX * mag * dpr * scaleRatio;
      const cyTile = localY * mag * dpr * scaleRatio;
      const halfTileX = HALF_W * dpr * scaleRatio;
      const halfTileY = HALF_H * dpr * scaleRatio;
      const needLeft = Math.max(0, cxTile - halfTileX);
      const needRight = Math.min(tileFullW, cxTile + halfTileX);
      const needTop = Math.max(0, cyTile - halfTileY);
      const needBottom = Math.min(tileFullH, cyTile + halfTileY);

      if (
        needRight > needLeft &&
        needBottom > needTop &&
        !coversRect(cachedTile, pageIndex, rotation, renderScale, needLeft, needTop, needRight, needBottom) &&
        !coversRect(pendingRender, pageIndex, rotation, renderScale, needLeft, needTop, needRight, needBottom)
      ) {
        scheduleTileRender(pageView, pageIndex, rotation, renderScale, tileFullW, tileFullH, cxTile, cyTile);
      }
    }
  }

  ctx.restore();
  syncClonedLayers(pageIndex, pageDiv, layoutW, layoutH, tx, ty);
}

function schedulePaint() {
  if (!active || rafId) {
    return;
  }
  rafId = requestAnimationFrame(paint);
}

function showBadge() {
  if (!badge) {
    return;
  }
  badge.textContent = `${Number.isInteger(mag) ? mag : mag.toFixed(1)}×`;
  badge.classList.add("visible");
  clearTimeout(badgeTimer);
  badgeTimer = setTimeout(() => {
    badge?.classList.remove("visible");
  }, 900);
}

export function magnifierOpen() {
  return active;
}

export function toggleMagnifier() {
  if (active) {
    closeMagnifier();
    return;
  }
  if (!pdfViewer()?.pdfDocument) {
    return;
  }
  ensureDom();
  if (!hasPointer) {
    const container = getContainer();
    if (container) {
      const rect = container.getBoundingClientRect();
      lastX = rect.left + rect.width / 2;
      lastY = rect.top + rect.height / 2;
      hasPointer = true;
    }
  }
  active = true;
  annotationsDirty = true;
  showBadge();
  schedulePaint();
}

export function closeMagnifier() {
  if (!active && (!root || root.hidden)) {
    return;
  }
  active = false;
  if (rafId) {
    cancelAnimationFrame(rafId);
    rafId = 0;
  }
  clearTimeout(badgeTimer);
  badge?.classList.remove("visible");
  invalidateTile();
  clearClonedLayers();
  hideLens();
}

export function adjustMagnifierZoom(delta) {
  if (!active) {
    return;
  }
  const next = Math.min(MAX_MAG, Math.max(MIN_MAG, Math.round((mag + delta) * 10) / 10));
  if (next !== mag) {
    mag = next;
    invalidateTile();
  }
  showBadge();
  schedulePaint();
}

export function setupMagnifier() {
  if (initialized) {
    return;
  }
  initialized = true;

  window.addEventListener(
    "pointermove",
    (event) => {
      lastX = event.clientX;
      lastY = event.clientY;
      hasPointer = true;
      if (active) {
        schedulePaint();
      }
    },
    true,
  );

  document.addEventListener("mouseleave", () => {
    if (active) {
      hideLens();
    }
  });

  window.addEventListener("blur", () => {
    if (active) {
      hideLens();
    }
  });

  const container = getContainer();
  container?.addEventListener(
    "scroll",
    () => {
      if (active) {
        schedulePaint();
      }
    },
    { passive: true },
  );

  container?.addEventListener(
    "wheel",
    (event) => {
      if (!active || !event.ctrlKey) {
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      const next = Math.min(MAX_MAG, Math.max(MIN_MAG, mag * Math.exp(-event.deltaY * 0.01)));
      if (Math.abs(next - mag) > 0.001) {
        mag = next;
        invalidateTile();
      }
      showBadge();
      schedulePaint();
    },
    { passive: false, capture: true },
  );

  window.addEventListener("resize", () => {
    if (active) {
      schedulePaint();
    }
  });

  model.onChange(() => {
    annotationsDirty = true;
    if (active) {
      schedulePaint();
    }
  });

  const bus = pdfApp()?.eventBus;
  if (bus) {
    bus.on("documentinit", () => closeMagnifier());
    for (const name of ["scalechanging", "rotationchanging", "pagesinit"]) {
      bus.on(name, () => {
        invalidateTile();
        if (active) {
          schedulePaint();
        }
      });
    }
    bus.on("pagerendered", () => {
      if (active) {
        schedulePaint();
      }
    });
  }
}
