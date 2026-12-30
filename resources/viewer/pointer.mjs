/**
 * Mouse and pen input on the pages: presses, drags, clicks, hover and right-click. A single `gesture` record
 * tracks each press until release, whatever it turns out to be; drags show a live preview and save once at the end.
 */
import * as model from "./annotations.mjs";
import { cardId, closeCard, hidePeek, openCard, queuePeek } from "./card.mjs";
import { hasSelection, hideObjectBar, hideSelectionBar, markSelection, openThreadMenu, selectionMenu, showObjectBar, showSelectionBar, snapshotSelection, startNote } from "./commands.mjs";
import { hexToRgb, hostCommand, isTextInput, nameOf, pdfViewer } from "./core.mjs";
import { bbox, curveFromMidpoint, defaultArchControl, fitArcControl, fitBox, inQuads, lineToHighlightQuad, markStrokes, moveBy, outlinePoints, polylineDistance, quadraticExtremaPoints, roundPt, smoothInkStroke, snapMarkerLine, transformCurveForEndpoints } from "./geometry.mjs";
import { askSignature, commitTextBox, editTextBox, insertPicture, isTyping, newTextBox, pictureAt, signatureAt, storedSignature } from "./insert.mjs";
import { beginLassoResize, cancelLassoPreview, clearLassoLoop, clearLassoResizePreview, clearLassoSelection, commitLassoMove, commitLassoResize, finishLassoLoop, hasLassoClipboard, hasLassoSelection, hideLassoBar, hideLassoPastePrompt, isLassoPastePromptRecent, isPointInLassoBox, lassoPage, pasteLassoAt, previewLassoMove, previewLassoResize, selectSingleForLasso, showLassoBar, showLassoPastePrompt, startLassoLoop, updateLassoLoop } from "./lasso.mjs";
import { baseViewport, canMove, currentPage, hitTest, pageAt, pageNear, preview, setHovered, toPdfPoint, topmostAt } from "./layers.mjs";
import { activePencilTool, isPalmLockEnabled, notifyPenSeen, previousWritingTool, setLastPencilTool } from "./pencil.mjs";
import { cancelPinchSession } from "./pinch.mjs";
import { cancelTextSelection, createSelectionSession, finishTextSelection, updateTextSelection } from "./selection.mjs";
import { matchArrowheadForLine, recognizeShape, snapLineEndpoint } from "./shapes.mjs";
import { thumbnailContextMenu } from "./thumbnails.mjs";
import { DRAG_TOOLS, TEXT_MARKS, activeTool, afterUse, chooseTool, eraserSize, fieldsFor, markerHeight, onToolChange, toolStyle } from "./tools.mjs";
import { closeMenu, openMenu } from "./ui.mjs";

/** CSS pixels a press must travel to become a drag; also how far apart a double click may land. */
const DRAG_PX = 4;
const LONG_PRESS_MS = 400;
const LONG_PRESS_MOVE_PX = 12;
const PEN_HOLD_ERASE_MS = 450;
const PEN_HOLD_ERASE_MOVE_PX = 5;
const UI_EXCLUDED_FOR_PASTE =
  ".pdf-textbox-editor, .pdf-pencil-bar, .pdf-pencil-width-pop, .pdf-pencil-image-pop, .pdf-actionbar, .pdf-quickbar, .pdf-menu-root, .pdf-card, .pdf-popup, .pdf-handle, .pdf-note";
/** A pen stroke this soon after the last one joins the same drawing. */
const STROKE_JOIN_MS = 3000;
const DOUBLE_CLICK_MS = 450;
/** Fill & Sign marks placed with one click, centred on it: size in PDF points (0: the item brings its own). */
const MARK_SIZES = { check: 14, cross: 14, dot: 6, signature: 0, image: 0 };
const PAGE_COMMANDS = [
  ["Rotate Page", "pdf-editor.rotatePage"],
  ["Delete Page", "pdf-editor.deletePage"],
  ["Move Page Up", "pdf-editor.movePageUp"],
  ["Move Page Down", "pdf-editor.movePageDown"],
  ["Insert Blank Page Before", "pdf-editor.insertBlankPageBefore"],
  ["Insert Blank Page After", "pdf-editor.insertBlankPageAfter"],
];

let gesture = null;
let prevClick = null;
let textClick = null;
let inkRun = null;
let lastShapeLine = null;
let hoverRaf = 0;
let draftRaf = 0;
let pendingDraftFn = null;
let eraserCursorEl = null;
let touchHold = null;
let lastTextBoxBlurAt = 0;

function scheduleDraft(fn) {
  pendingDraftFn = fn;
  if (!draftRaf) {
    draftRaf = requestAnimationFrame(() => {
      draftRaf = 0;
      const run = pendingDraftFn;
      pendingDraftFn = null;
      run?.();
    });
  }
}

function cancelPendingDraft() {
  if (draftRaf) {
    cancelAnimationFrame(draftRaf);
    draftRaf = 0;
  }
  pendingDraftFn = null;
}

function resolvePasteTarget(clientX, clientY) {
  const direct = pageAt(clientX, clientY);
  if (direct) {
    return direct;
  }
  const near = pageNear(clientX, clientY, 180);
  if (!near) {
    return null;
  }
  return toPdfPoint(near.page, clientX, clientY, { clamp: true });
}

function cancelTouchHold() {
  if (touchHold?.timer) {
    clearTimeout(touchHold.timer);
  }
  touchHold = null;
}

function clearLongPressTimer(g) {
  if (g?.longPressTimer) {
    clearTimeout(g.longPressTimer);
    g.longPressTimer = 0;
  }
}

function clearHoldEraseTimer(g) {
  if (g?.holdEraseTimer) {
    clearTimeout(g.holdEraseTimer);
    g.holdEraseTimer = 0;
  }
}

function armPenHoldEraser(g) {
  if (!canEdit()) {
    return;
  }
  g.holdEraseX = g.startX;
  g.holdEraseY = g.startY;
  g.holdEraseTimer = setTimeout(() => {
    g.holdEraseTimer = 0;
    if (gesture !== g || g.kind !== "draw" || g.tool !== "ink") {
      return;
    }
    // Clear any micro-jitter ink draft so holding to erase never leaves a dot.
    model.setDraft(model.drafts().filter((a) => !a.id.startsWith("pdf-")));
    g.kind = "erase";
    g.tool = "eraser";
    g.dragging = true;
    g.removedIds = new Set();
    g.trimmedInk = new Map();
    g.fromPenHold = true;
    showEraserCursor(g.holdEraseX, g.holdEraseY);
    sweepErase(g, toPdfPoint(g.page, g.holdEraseX, g.holdEraseY));
  }, PEN_HOLD_ERASE_MS);
}

function armLongPressPaste(g) {
  if (!hasLassoClipboard() || !canEdit()) {
    return;
  }
  g.travelPx = 0;
  g.lastClientX = g.startX;
  g.lastClientY = g.startY;
  g.longPressTimer = setTimeout(() => {
    g.longPressTimer = 0;
    if (gesture !== g) {
      return;
    }
    const pt = resolvePasteTarget(g.lastClientX, g.lastClientY);
    if (!pt) {
      return;
    }
    clearLassoLoop();
    cancelLassoPreview();
    if (g.selSession) {
      cancelTextSelection(g.selSession);
    }
    if (g.id) {
      preview(g.id, null);
    }
    clearLassoSelection();
    model.select(null);
    getSelection()?.removeAllRanges();
    hideSelectionBar();
    hideObjectBar();
    showLassoPastePrompt(pt.page, pt.x, pt.y, g.lastClientX, g.lastClientY, { pointerId: g.pointerId });
    g.kind = "long-press-pasted";
  }, LONG_PRESS_MS);
}

function showEraserCursor(clientX, clientY) {
  const d = eraserSize();
  if (!eraserCursorEl) {
    eraserCursorEl = document.createElement("div");
    eraserCursorEl.className = "pdf-eraser-cursor";
    eraserCursorEl.setAttribute("aria-hidden", "true");
    document.body.append(eraserCursorEl);
  }
  eraserCursorEl.style.width = `${d}px`;
  eraserCursorEl.style.height = `${d}px`;
  eraserCursorEl.style.transform = `translate3d(${Math.round(clientX - d / 2)}px, ${Math.round(clientY - d / 2)}px, 0)`;
  eraserCursorEl.hidden = false;
}

function hideEraserCursor() {
  if (eraserCursorEl) {
    eraserCursorEl.hidden = true;
  }
}

function nextClickCount(x, y) {
  const now = performance.now();
  const count = textClick && now - textClick.time < DOUBLE_CLICK_MS && Math.hypot(x - textClick.x, y - textClick.y) < 8
    ? (textClick.count % 3) + 1
    : 1;
  textClick = { count, time: now, x, y };
  return count;
}

const scroller = () => document.getElementById("viewerContainer");
const noteIconOf = (target) => target?.closest?.(".pdf-note");
const canEdit = () => !model.readOnlyReason();

export function setupPointer() {
  const container = scroller();
  const UI_EXCLUDED = ".pdf-textbox-editor, .pdf-pencil-bar, .pdf-pencil-width-pop, .pdf-pencil-image-pop";

  let penHovering = false;
  let hoverTimer = 0;

  const clearHover = () => {
    clearTimeout(hoverTimer);
    hoverTimer = 0;
    penHovering = false;
    hideEraserCursor();
  };

  const isWebTouchPan = Boolean(globalThis.__PDF_STUDIO_WEB__);
  let touchPan = null;
  let momentumRaf = 0;

  const stopTouchMomentum = () => {
    if (momentumRaf) {
      cancelAnimationFrame(momentumRaf);
      momentumRaf = 0;
    }
  };
  const cancelTouchPan = () => {
    touchPan = null;
    stopTouchMomentum();
  };
  const startTouchMomentum = (initVx, initVy) => {
    stopTouchMomentum();
    let vx = initVx;
    let vy = initVy;
    let lastTs = performance.now();
    const step = (ts) => {
      momentumRaf = 0;
      const dt = Math.max(1, Math.min(40, ts - lastTs));
      lastTs = ts;
      const prevLeft = container.scrollLeft;
      const prevTop = container.scrollTop;
      container.scrollLeft -= vx * dt;
      container.scrollTop -= vy * dt;
      const decay = Math.pow(0.945, dt / 16.667);
      vx *= decay;
      vy *= decay;
      const hitWall = container.scrollLeft === prevLeft && container.scrollTop === prevTop;
      if (hitWall || Math.hypot(vx, vy) < 0.08) {
        return;
      }
      momentumRaf = requestAnimationFrame(step);
    };
    momentumRaf = requestAnimationFrame(step);
  };

  document.addEventListener(
    "pointermove",
    (event) => {
      if (event.pointerType !== "pen") return;
      if (event.buttons === 0) {
        penHovering = true;
        cancelTouchPan();
        clearTimeout(hoverTimer);
        hoverTimer = setTimeout(() => {
          hoverTimer = 0;
          penHovering = false;
        }, 120);
      } else {
        clearHover();
      }
    },
    { capture: true, passive: true },
  );

  for (const type of ["pointerleave", "pointercancel", "pointerup"]) {
    document.addEventListener(
      type,
      (event) => {
        if (event.pointerType === "pen") {
          clearHover();
        }
      },
      { capture: true, passive: true },
    );
  }
  window.addEventListener("blur", cancelTouchPan);

  // On iPadOS Safari, #viewerContainer uses touch-action: none so UIKit never captures Apple Pencil
  // into momentum scrolling. Direct-touch 1-finger panning + momentum runs here instead, and stops
  // immediately whenever the Pencil hovers or touches down.
  const hasStylusTouch = (event) =>
    [...(event.changedTouches ?? []), ...(event.touches ?? [])].some((t) => t.touchType === "stylus");

  container.addEventListener(
    "touchstart",
    (event) => {
      if (event.touches.length > 1) {
        cancelTouchHold();
        cancelTouchPan();
      }
      if (event.target?.closest?.(UI_EXCLUDED)) {
        return;
      }
      if (event.touches.length === 1 && event.target?.closest?.(".pdf-handle")) {
        cancelTouchPan();
        event.preventDefault();
        return;
      }
      if (hasStylusTouch(event)) {
        cancelTouchHold();
        cancelPinchSession();
        cancelTouchPan();
        event.preventDefault();
        return;
      }
      if (isWebTouchPan && event.touches.length === 1) {
        stopTouchMomentum();
        if (!isPalmLockEnabled() && !penHovering) {
          const t = event.touches[0];
          touchPan = {
            id: t.identifier,
            startX: t.clientX,
            startY: t.clientY,
            lastX: t.clientX,
            lastY: t.clientY,
            lastTime: performance.now(),
            vx: 0,
            vy: 0,
            moved: false,
          };
        }
      }
    },
    { passive: false, capture: true },
  );

  container.addEventListener(
    "touchmove",
    (event) => {
      if (event.target?.closest?.(UI_EXCLUDED)) {
        return;
      }
      if (hasStylusTouch(event)) {
        cancelTouchPan();
        event.preventDefault();
        return;
      }
      if (event.touches.length > 1) {
        cancelTouchPan();
        return;
      }
      if (event.touches.length === 1 && (isPalmLockEnabled() || penHovering || gesture?.capture)) {
        cancelTouchPan();
        event.preventDefault();
        return;
      }
      if (isWebTouchPan && touchPan) {
        if (event.touches.length !== 1) {
          touchPan = null;
          return;
        }
        const t = [...event.touches].find((item) => item.identifier === touchPan.id);
        if (!t) {
          touchPan = null;
          return;
        }
        const now = performance.now();
        const dx = t.clientX - touchPan.lastX;
        const dy = t.clientY - touchPan.lastY;
        const dt = Math.max(4, Math.min(50, now - touchPan.lastTime));
        if (!touchPan.moved && Math.hypot(t.clientX - touchPan.startX, t.clientY - touchPan.startY) > 4) {
          touchPan.moved = true;
          cancelTouchHold();
        }
        if (touchPan.moved) {
          container.scrollLeft -= dx;
          container.scrollTop -= dy;
          touchPan.vx = touchPan.vx * 0.45 + (dx / dt) * 0.55;
          touchPan.vy = touchPan.vy * 0.45 + (dy / dt) * 0.55;
          touchPan.lastX = t.clientX;
          touchPan.lastY = t.clientY;
          touchPan.lastTime = now;
        }
      }
    },
    { passive: false, capture: true },
  );
  for (const type of ["touchend", "touchcancel"]) {
    container.addEventListener(
      type,
      (event) => {
        if (!isWebTouchPan || !touchPan) {
          return;
        }
        const stillDown = [...(event.touches ?? [])].some((item) => item.identifier === touchPan.id);
        if (stillDown) {
          return;
        }
        const pan = touchPan;
        touchPan = null;
        if (
          type === "touchend" &&
          pan.moved &&
          !gesture?.capture &&
          !penHovering &&
          performance.now() - pan.lastTime < 90 &&
          Math.hypot(pan.vx, pan.vy) > 0.15
        ) {
          startTouchMomentum(pan.vx, pan.vy);
        }
      },
      { passive: true, capture: true },
    );
  }
  document.addEventListener(
    "focusout",
    (event) => {
      if (event.target?.closest?.(".pdf-textbox-editor")) {
        lastTextBoxBlurAt = performance.now();
      }
    },
    true,
  );
  container.addEventListener("pointerdown", (event) => {
    if (event.pointerType === "touch") {
      if (!event.isPrimary) {
        cancelTouchHold();
      } else if (hasLassoClipboard() && canEdit() && !event.target?.closest?.(UI_EXCLUDED_FOR_PASTE)) {
        cancelTouchHold();
        const hold = {
          pointerId: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          lastX: event.clientX,
          lastY: event.clientY,
          timer: 0,
        };
        hold.timer = setTimeout(() => {
          if (touchHold !== hold) {
            return;
          }
          touchHold = null;
          const pt = resolvePasteTarget(hold.lastX, hold.lastY);
          if (!pt) {
            return;
          }
          getSelection()?.removeAllRanges();
          hideSelectionBar();
          hideObjectBar();
          clearLassoSelection();
          model.select(null);
          showLassoPastePrompt(pt.page, pt.x, pt.y, hold.lastX, hold.lastY, { pointerId: hold.pointerId });
          if (gesture && gesture.pointerId === hold.pointerId) {
            gesture.longPressPasted = true;
          }
        }, LONG_PRESS_MS);
        touchHold = hold;
      }
    } else {
      cancelTouchHold();
      if (event.pointerType === "pen") {
        cancelTouchPan();
      }
    }
    // A press inside the text box being edited just moves its caret; anywhere else commits the box first.
    let justCommittedTextBox = performance.now() - lastTextBoxBlurAt < 250;
    if (!event.target.closest?.(".pdf-textbox-editor")) {
      if (isTyping()) {
        justCommittedTextBox = true;
      }
      commitTextBox();
    }
    onPointerDown(event, { justCommittedTextBox });
  }, true);
  // A press outside the pages (toolbar, menus, cards) means the next click cannot be a double click.
  document.addEventListener("pointerdown", (event) => {
    if (!container.contains(event.target)) {
      prevClick = null;
      textClick = null;
    }
  }, true);
  document.addEventListener("pointermove", onPointerMove, true);
  document.addEventListener("pointerup", onPointerUp, true);
  document.addEventListener("pointercancel", cancelGesture);
  // Strokes join only the drawing made just before: a reload, an undo/redo or a tool switch ends the run.
  model.onChange((reason) => {
    if (reason === "load" || reason === "replace") {
      inkRun = null;
      lastShapeLine = null;
    }
  });
  onToolChange(() => {
    inkRun = null;
    lastShapeLine = null;
    if (activeTool() !== "eraser") {
      hideEraserCursor();
    }
  });
  window.addEventListener("blur", hideEraserCursor);
  document.addEventListener("contextmenu", onContextMenu, true);
  container.addEventListener("pointerleave", () => {
    setHovered(null);
    hidePeek();
    hideEraserCursor();
  });
}

// --- Press and drag ----------------------------------------------------------------------

function startGesture(event, fields) {
  gesture = { startX: event.clientX, startY: event.clientY, pointerId: event.pointerId, dragging: false, ...fields };
  if (fields.capture) {
    event.preventDefault();
    event.stopPropagation();
    try {
      scroller().setPointerCapture(event.pointerId);
    } catch {
      // Safari may reject capture for synthetic/cancelled pointers; document listeners still track the drag.
    }
  }
}

const ERASABLE_KINDS = new Set(["ink", "highlight", "underline", "strikeout", "squiggly", "line", "square", "circle"]);

const coalescedOf = (event) => {
  const list = event.getCoalescedEvents?.();
  return list?.length ? list : [event];
};

/** Add a point to an ink stroke, dropping tiny jitter (with velocity-adaptive EMA when `smooth` is true). */
function appendInkPoint(points, x, y, { smooth = false } = {}) {
  if (smooth && points.length >= 2) {
    const px = points[points.length - 2];
    const py = points[points.length - 1];
    const d = Math.hypot(x - px, y - py);
    if (d < 0.65) {
      return;
    }
    const alpha = Math.min(0.88, Math.max(0.45, d / 6));
    points.push(roundPt(px + alpha * (x - px)), roundPt(py + alpha * (y - py)));
    return;
  }
  const rx = roundPt(x);
  const ry = roundPt(y);
  if (points.length >= 2) {
    const dx = rx - points[points.length - 2];
    const dy = ry - points[points.length - 1];
    if (Math.hypot(dx, dy) < 0.4) {
      return;
    }
  }
  points.push(rx, ry);
}

/** Erase any stroke or mark touched at `point`, showing a live preview until release. */
function sweepErase(g, point) {
  const radius = (eraserSize() / 2) * point.perPixel;
  for (const a of model.threads()) {
    if (a.page !== g.page || !ERASABLE_KINDS.has(a.kind) || g.removedIds.has(a.id)) {
      continue;
    }
    if (a.kind === "ink" && (a.ink?.length ?? 0) > 1) {
      const current = g.trimmedInk.get(a.id) ?? a.ink;
      const reach = (a.width ?? 2) / 2 + radius;
      const remaining = current.filter((stroke) => polylineDistance(point.x, point.y, stroke) > reach);
      if (remaining.length < current.length) {
        if (remaining.length === 0) {
          g.trimmedInk.delete(a.id);
          g.removedIds.add(a.id);
          preview(a.id, { opacity: 0.12 });
        } else {
          g.trimmedInk.set(a.id, remaining);
          preview(a.id, { ink: remaining, rect: bbox(remaining.flat()) });
        }
      }
    } else if (TEXT_MARKS.includes(a.kind) ? inQuads(point.x, point.y, a.quads ?? [], radius) : hitTest(a, point.x, point.y, radius)) {
      g.removedIds.add(a.id);
      preview(a.id, { opacity: 0.12 });
    }
  }
}

function clearErasePreviews(g) {
  for (const id of g.removedIds) {
    preview(id, null);
  }
  for (const id of g.trimmedInk.keys()) {
    preview(id, null);
  }
}

function onPointerDown(event, { justCommittedTextBox = false } = {}) {
  const { target } = event;
  if (event.button !== 0 || target.closest?.(".pdf-textbox-editor")) {
    return;
  }
  const isPen = event.pointerType === "pen";
  const isTouch = event.pointerType === "touch";
  if (isPen) {
    notifyPenSeen();
  }
  // Beside the pages: Select picks drawings sticking out past a page edge; Lasso long-press/tap shows Paste near a page.
  if (!target.closest?.(".page")) {
    const toolNow = activeTool();
    const isLassoOutside = toolNow === "lasso" || (toolNow === "hand" && isPen && activePencilTool() === "lasso");
    if (!isTouch && isLassoOutside && hasLassoClipboard() && canEdit()) {
      const nearPt = resolvePasteTarget(event.clientX, event.clientY);
      if (nearPt) {
        hidePeek();
        hideLassoPastePrompt();
        startGesture(event, { kind: "lasso-margin-press", page: nearPt.page, origin: nearPt, isPen, capture: true });
        armLongPressPaste(gesture);
        return;
      }
    }
    const point = toolNow === "select" && !isTouch ? pageNear(event.clientX, event.clientY) : undefined;
    if (point && topmostAt(point)) {
      hidePeek();
      startToolPress(event, "select", point, { isPen });
    }
    return;
  }
  hidePeek();
  const baseTool = activeTool();
  // Lasso resize handles work with Apple Pencil, mouse, or finger.
  const lassoHandleEl = target.closest?.(".pdf-lasso-handle");
  if (lassoHandleEl && baseTool === "lasso" && hasLassoSelection() && canEdit()) {
    const handle = lassoHandleEl.dataset.lassoHandle;
    const resizeState = beginLassoResize(handle);
    if (resizeState) {
      hideLassoBar();
      startGesture(event, { kind: "lasso-resize", handle, resizeState, page: lassoPage(), capture: true });
      return;
    }
  }
  // Annotation resize handles work with finger, Apple Pencil, or mouse whenever editable.
  const handleEl = target.closest?.(".pdf-handle:not(.pdf-lasso-handle)");
  if (handleEl && canEdit()) {
    const a = model.find(handleEl.dataset.id);
    if (a) {
      const from = bbox(outlinePoints(a));
      const grab = toPdfPoint(a.page, event.clientX, event.clientY);
      // Pin the corner opposite the grabbed handle, axis by axis, so this holds on rotated pages as well.
      const anchor = [
        Math.abs(grab.x - from[0]) < Math.abs(grab.x - from[2]) ? from[2] : from[0],
        Math.abs(grab.y - from[1]) < Math.abs(grab.y - from[3]) ? from[3] : from[1],
      ];
      startGesture(event, { kind: "resize", id: a.id, handle: handleEl.dataset.handle, page: a.page, from, anchor, capture: true });
      return;
    }
  }
  // Fingers keep touch for scrolling and pinch-zoom, while also allowing note taps, Text Box / Image placement,
  // dragging inside a lasso selection, and moving/resizing/selecting Text Boxes.
  if (isTouch) {
    if (baseTool === "lasso" && hasLassoSelection() && canEdit()) {
      const pt = pageAt(event.clientX, event.clientY);
      if (pt && isPointInLassoBox(pt)) {
        hideLassoBar();
        startGesture(event, { kind: "lasso-move", page: pt.page, origin: pt, capture: true });
        return;
      }
    }
    if (baseTool === "lasso" && hasLassoClipboard() && canEdit()) {
      const point = pageAt(event.clientX, event.clientY);
      if (point) {
        startGesture(event, { kind: "touch-lasso-tap", page: point.page, origin: point, capture: false });
      }
      return;
    }
    if (baseTool === "image" && canEdit()) {
      const point = pageAt(event.clientX, event.clientY);
      if (point) {
        event.preventDefault();
        stamp("image", point);
      }
      return;
    }
    if (baseTool === "freetext" && canEdit()) {
      const point = pageAt(event.clientX, event.clientY);
      if (point) {
        startGesture(event, { kind: "touch-textbox", page: point.page, origin: point, capture: false });
      }
      return;
    }
    const icon = noteIconOf(target);
    if (icon) {
      const a = model.find(icon.dataset.id);
      const origin = toPdfPoint(a.page, event.clientX, event.clientY);
      startGesture(event, { kind: "click", id: a.id, page: a.page, origin, clickAction: "toggle-card", cardWasOpen: cardId() === a.id, capture: false });
      return;
    }
    const selectedId = model.selectedId();
    const selected = selectedId ? model.find(selectedId) : null;
    const touchPoint = pageAt(event.clientX, event.clientY);
    if (selected && touchPoint && selected.page === touchPoint.page && canMove(selected) && canEdit() && hitTest(selected, touchPoint.x, touchPoint.y, 12 * touchPoint.perPixel)) {
      startGesture(event, { kind: "move", id: selected.id, page: selected.page, origin: touchPoint, isTouch: true, capture: true });
      return;
    }
    if (touchPoint && canEdit()) {
      const hit = topmostAt(touchPoint);
      if (hit?.kind === "freetext") {
        startGesture(event, { kind: "touch-select", id: hit.id, page: hit.page, origin: touchPoint, capture: false });
        return;
      }
      if (selected && !justCommittedTextBox) {
        startGesture(event, { kind: "touch-deselect", page: touchPoint.page, origin: touchPoint, capture: false });
      }
    }
    return;
  }
  // With the hand tool (non-pen), the press belongs to pdf.js, which pans the document.
  if (baseTool === "hand" && !isPen) {
    return;
  }
  // Apple Pencil always drives the tool (never scrolls); in Hand mode it falls back to the last Pencil tool.
  let tool = baseTool;
  if (isPen) {
    event.preventDefault();
    if (baseTool === "hand") {
      tool = activePencilTool();
    } else if (baseTool === "ink" || baseTool === "shape" || baseTool === "highlight" || baseTool === "marker") {
      setLastPencilTool(baseTool);
    }
  }
  // Select and the text-mark tools can still grab note icons.
  const picking = tool === "select" || TEXT_MARKS.includes(tool);
  const icon = picking && noteIconOf(target);
  if (icon) {
    const a = model.find(icon.dataset.id);
    const origin = toPdfPoint(a.page, event.clientX, event.clientY);
    // Read-only notes stay where they are, but clicking still toggles their card.
    startGesture(event, { kind: canEdit() ? "move" : "click", id: a.id, page: a.page, origin, clickAction: "toggle-card", cardWasOpen: cardId() === a.id, capture: true });
    return;
  }
  const point = pageAt(event.clientX, event.clientY);
  if (point) {
    startToolPress(event, tool, point, { isPen });
  }
}

function startToolPress(event, tool, point, { isPen = false } = {}) {
  if (tool === "lasso") {
    hideLassoPastePrompt();
    if (hasLassoSelection() && point.page === lassoPage() && isPointInLassoBox(point) && canEdit()) {
      hideLassoBar();
      startGesture(event, { kind: "lasso-move", page: point.page, origin: point, capture: true });
      armLongPressPaste(gesture);
      return;
    }
    const hadSelection = hasLassoSelection();
    clearLassoSelection();
    startLassoLoop(point.page, point.x, point.y);
    startGesture(event, { kind: "lasso-draw", page: point.page, origin: point, hadSelection, isPen, capture: true });
    armLongPressPaste(gesture);
    return;
  }
  if (tool === "note") {
    event.preventDefault();
    afterUse();
    startNote(point.page, point.x, point.y);
  } else if (tool in MARK_SIZES) {
    event.preventDefault();
    stamp(tool, point);
  } else if (tool === "freetext") {
    startGesture(event, { kind: "textbox", page: point.page, origin: point, capture: true });
  } else if (tool === "marker") {
    if (!canEdit()) {
      return;
    }
    startGesture(event, { kind: "marker", tool: "marker", page: point.page, origin: point, isPen, capture: true });
  } else if (tool === "eraser") {
    if (!canEdit()) {
      return;
    }
    showEraserCursor(event.clientX, event.clientY);
    const g = { kind: "erase", page: point.page, isPen, removedIds: new Set(), trimmedInk: new Map(), capture: true };
    startGesture(event, g);
    sweepErase(g, point);
  } else if (tool === "shape") {
    if (!canEdit()) {
      return;
    }
    startGesture(event, {
      kind: "draw",
      tool: "shape",
      page: point.page,
      origin: point,
      points: [point.x, point.y],
      isPen,
      holdTimer: 0,
      holdOrigin: { x: point.x, y: point.y },
      snappedLine: null,
      snappedPreview: null,
      capture: true,
    });
  } else if (DRAG_TOOLS.includes(tool)) {
    startGesture(event, { kind: "draw", tool, page: point.page, origin: point, points: [point.x, point.y], isPen, capture: true });
    if (tool === "ink" && isPen) {
      armPenHoldEraser(gesture);
    }
  } else if ((tool === "select" || TEXT_MARKS.includes(tool)) && !event.target.closest(".annotationLayer :is(a, input, textarea, select, button)")) {
    const isMarkup = TEXT_MARKS.includes(tool);
    const hit = isMarkup ? undefined : topmostAt(point);
    const movable = hit && canMove(hit) && canEdit();
    if (movable) {
      startGesture(event, { kind: "move", id: hit.id, page: point.page, origin: point, clickAction: "select", capture: true });
      armLongPressPaste(gesture);
      return;
    }
    if (isTextInput(document.activeElement) && !document.activeElement.closest?.(".pdf-textbox-editor")) {
      document.activeElement.blur();
    }
    let clickCount = nextClickCount(event.clientX, event.clientY);
    // Double-clicking an existing annotation keeps opening its comment card instead of selecting a word.
    if (!isMarkup && hit && clickCount >= 2) {
      clickCount = 1;
    }
    const selSession = createSelectionSession({
      startX: event.clientX,
      startY: event.clientY,
      clickCount,
      shiftKey: event.shiftKey,
      isMarkupTool: isMarkup,
      scroller: scroller(),
    });
    // Highlighting over non-selectable text, scanned slides, formulas, or diagrams falls back to a straight-line highlight bar.
    if (tool === "highlight" && !selSession.anchor && canEdit()) {
      cancelTextSelection(selSession);
      startGesture(event, { kind: "marker", tool: "highlight", page: point.page, origin: point, isPen, capture: true });
      return;
    }
    startGesture(event, { kind: "text-select", id: isMarkup ? undefined : hit?.id, tool, page: point.page, origin: point, clickAction: "select", selSession, capture: true });
    if (tool === "select") {
      armLongPressPaste(gesture);
    }
  }
}

function onPointerMove(event) {
  if (touchHold && event.pointerId === touchHold.pointerId) {
    if (Math.hypot(event.clientX - touchHold.startX, event.clientY - touchHold.startY) > LONG_PRESS_MOVE_PX) {
      cancelTouchHold();
    } else {
      touchHold.lastX = event.clientX;
      touchHold.lastY = event.clientY;
    }
  }
  if (!gesture) {
    const tool = activeTool();
    const isEraserActive =
      tool === "eraser" || (tool === "hand" && event.pointerType === "pen" && activePencilTool() === "eraser");
    if (isEraserActive && event.buttons === 0 && canEdit() && event.target?.closest?.(".page")) {
      showEraserCursor(event.clientX, event.clientY);
    } else {
      hideEraserCursor();
    }
    queueHover(event);
    return;
  }
  if (event.pointerId !== undefined && event.pointerId !== gesture.pointerId) {
    return;
  }
  if (gesture.kind === "long-press-pasted" || gesture.longPressPasted) {
    return;
  }
  if (gesture.longPressTimer) {
    gesture.travelPx = (gesture.travelPx ?? 0) + Math.hypot(event.clientX - gesture.lastClientX, event.clientY - gesture.lastClientY);
    gesture.lastClientX = event.clientX;
    gesture.lastClientY = event.clientY;
    if (Math.hypot(event.clientX - gesture.startX, event.clientY - gesture.startY) > LONG_PRESS_MOVE_PX || gesture.travelPx > 24) {
      clearLongPressTimer(gesture);
    }
  }
  if (gesture.holdEraseTimer) {
    gesture.holdEraseX = event.clientX;
    gesture.holdEraseY = event.clientY;
    if (Math.hypot(event.clientX - gesture.startX, event.clientY - gesture.startY) > PEN_HOLD_ERASE_MOVE_PX) {
      clearHoldEraseTimer(gesture);
    }
  }
  if (gesture.kind === "erase") {
    showEraserCursor(event.clientX, event.clientY);
  }
  const threshold = gesture.isPen && (gesture.tool === "ink" || gesture.tool === "shape" || gesture.kind === "marker")
    ? 1.5
    : gesture.isPen && gesture.kind === "lasso-draw"
      ? 2
      : gesture.kind === "touch-lasso-tap"
        ? 10
        : DRAG_PX;
  if (!gesture.dragging && Math.hypot(event.clientX - gesture.startX, event.clientY - gesture.startY) < threshold) {
    return;
  }
  gesture.dragging = true;
  if (gesture.kind === "touch-textbox" || gesture.kind === "touch-lasso-tap" || gesture.kind === "touch-select" || gesture.kind === "touch-deselect" || gesture.kind === "lasso-margin-press") {
    return;
  }
  if (gesture.kind === "lasso-draw") {
    for (const sample of coalescedOf(event)) {
      const p = toPdfPoint(gesture.page, sample.clientX, sample.clientY);
      updateLassoLoop(p.x, p.y);
    }
    return;
  }
  if (gesture.kind === "lasso-move") {
    const p = toPdfPoint(gesture.page, event.clientX, event.clientY);
    previewLassoMove(gesture.origin, p);
    return;
  }
  if (gesture.kind === "lasso-resize") {
    const p = toPdfPoint(gesture.page, event.clientX, event.clientY);
    previewLassoResize(gesture.resizeState, p, event.shiftKey);
    return;
  }
  if (gesture.kind === "marker") {
    const point = toPdfPoint(gesture.page, event.clientX, event.clientY, { clamp: true });
    const g = gesture;
    const constrain = event.shiftKey;
    scheduleDraft(() => {
      if (gesture !== g) {
        return;
      }
      const draft = markerDraft(g, point, constrain);
      model.setDraft(draft ? [draft] : []);
    });
    return;
  }
  if (gesture.kind === "text-select") {
    updateTextSelection(gesture.selSession, event.clientX, event.clientY);
    return;
  }
  if (gesture.kind === "erase") {
    for (const sample of coalescedOf(event)) {
      sweepErase(gesture, toPdfPoint(gesture.page, sample.clientX, sample.clientY));
    }
    return;
  }
  if (gesture.kind === "draw" && gesture.tool === "shape") {
    const point = toPdfPoint(gesture.page, event.clientX, event.clientY, { clamp: true });
    if (gesture.snappedLine) {
      model.setDraft([snappedShapeDraft(gesture, { kind: "line", line: shapeLineCoords(gesture.snappedLine, point, event.shiftKey), shapeName: "Line" })]);
      return;
    }
    if (gesture.snappedPreview && Math.hypot(point.x - gesture.holdOrigin.x, point.y - gesture.holdOrigin.y) > 3.5) {
      gesture.snappedPreview = null;
    }
    if (gesture.snappedPreview) {
      return;
    }
    let lastPoint;
    const smooth = Boolean(gesture.isPen || globalThis.__PDF_STUDIO_WEB__);
    for (const sample of coalescedOf(event)) {
      lastPoint = toPdfPoint(gesture.page, sample.clientX, sample.clientY, { clamp: true });
      appendInkPoint(gesture.points, lastPoint.x, lastPoint.y, { smooth });
    }
    if (lastPoint) {
      if (Math.hypot(lastPoint.x - gesture.holdOrigin.x, lastPoint.y - gesture.holdOrigin.y) > 3.5) {
        gesture.holdOrigin = { x: lastPoint.x, y: lastPoint.y };
        clearTimeout(gesture.holdTimer);
        const activeGesture = gesture;
        activeGesture.holdTimer = setTimeout(() => {
          if (gesture !== activeGesture || activeGesture.snappedLine) {
            return;
          }
          const recognized = recognizeShape(activeGesture.points);
          if (!recognized) {
            return;
          }
          if (recognized.kind === "line" && !recognized.arrow) {
            activeGesture.snappedLine = { x1: recognized.line[0], y1: recognized.line[1] };
            model.setDraft([snappedShapeDraft(activeGesture, recognized)]);
          } else {
            activeGesture.snappedPreview = recognized;
            model.setDraft([snappedShapeDraft(activeGesture, recognized)]);
          }
        }, 550);
      }
      const g = gesture;
      const constrain = event.shiftKey;
      scheduleDraft(() => {
        if (gesture === g && !g.snappedLine && !g.snappedPreview) {
          model.setDraft([shapeDraft(g, lastPoint, constrain, { skipAppend: true })]);
        }
      });
    }
    return;
  }
  if (gesture.kind === "draw" && gesture.tool === "arrow") {
    let lastPoint;
    for (const sample of coalescedOf(event)) {
      lastPoint = toPdfPoint(gesture.page, sample.clientX, sample.clientY, { clamp: true });
      appendInkPoint(gesture.points, lastPoint.x, lastPoint.y, { smooth: false });
    }
    if (lastPoint) {
      const g = gesture;
      const constrain = event.shiftKey;
      const alt = event.altKey;
      scheduleDraft(() => {
        if (gesture === g) {
          model.setDraft([shapeDraft(g, lastPoint, constrain, { alt })]);
        }
      });
    }
    return;
  }
  if (gesture.kind === "draw" && gesture.tool === "ink") {
    let lastPoint;
    const smooth = Boolean(gesture.isPen || globalThis.__PDF_STUDIO_WEB__);
    for (const sample of coalescedOf(event)) {
      lastPoint = toPdfPoint(gesture.page, sample.clientX, sample.clientY, { clamp: true });
      appendInkPoint(gesture.points, lastPoint.x, lastPoint.y, { smooth });
    }
    if (lastPoint) {
      const g = gesture;
      const constrain = event.shiftKey;
      scheduleDraft(() => {
        if (gesture === g) {
          model.setDraft([shapeDraft(g, lastPoint, constrain, { skipAppend: true })]);
        }
      });
    }
    return;
  }
  const clampPoint = gesture.kind === "draw" || gesture.kind === "textbox";
  const point = toPdfPoint(gesture.page, event.clientX, event.clientY, { clamp: clampPoint });
  if (gesture.kind === "move") {
    closeCard();
    hideObjectBar();
    gesture.patch = moveBy(model.find(gesture.id), point.x - gesture.origin.x, point.y - gesture.origin.y);
    preview(gesture.id, gesture.patch);
  } else if (gesture.kind === "resize") {
    gesture.patch = resized(gesture, model.find(gesture.id), point, event.shiftKey);
    preview(gesture.id, gesture.patch);
  } else if (gesture.kind === "draw") {
    model.setDraft([shapeDraft(gesture, point, event.shiftKey)]);
  } else if (gesture.kind === "textbox") {
    model.setDraft([{ ...model.create({ ...fieldsFor("freetext"), page: gesture.page }), id: "pdf-textbox-draft", contents: "", rect: dragBox(gesture, point, false) }]);
  }
}

function dragBox(g, point, square) {
  const { x, y } = g.origin;
  let [dx, dy] = [point.x - x, point.y - y];
  if (square) {
    const side = Math.max(Math.abs(dx), Math.abs(dy));
    [dx, dy] = [Math.sign(dx || 1) * side, Math.sign(dy || 1) * side];
  }
  return bbox([x, y, x + dx, y + dy]).map(roundPt);
}

const SUBTYPE_OF_SHAPE = { line: "Line", square: "Square", circle: "Circle", ink: "Ink" };

function shapeLineCoords(snappedLine, point, constrain) {
  let { x, y } = point;
  const { x1, y1 } = snappedLine;
  if (constrain) {
    const angle = Math.round(Math.atan2(y - y1, x - x1) / (Math.PI / 4)) * (Math.PI / 4);
    const length = Math.hypot(x - x1, y - y1);
    return [x1, y1, x1 + length * Math.cos(angle), y1 + length * Math.sin(angle)].map(roundPt);
  }
  return snapLineEndpoint(x1, y1, x, y);
}

function shapeModelFields(page, recognized) {
  const style = fieldsFor("shape");
  const { shapeName: _name, ...shapeData } = recognized;
  const base = {
    page,
    color: style.color,
    width: style.width,
    opacity: style.opacity ?? 1,
    ...(style.dashed && { dashed: true }),
    kind: recognized.kind,
    subtype: SUBTYPE_OF_SHAPE[recognized.kind] ?? "Ink",
    ...shapeData,
  };
  if (recognized.kind === "line") {
    base.rect = bbox(recognized.line);
  }
  return base;
}

function snappedShapeDraft(g, recognized) {
  return { ...model.create(shapeModelFields(g.page, recognized)), id: "pdf-drawing-draft" };
}

function markerStyle(tool) {
  const marker = toolStyle("marker");
  const source = tool === "highlight" ? toolStyle("highlight") : marker;
  return {
    color: hexToRgb(source.color),
    opacity: source.opacity ?? 0.7,
    height: markerHeight(),
  };
}

function markerDraft(g, point, constrain) {
  const line = snapMarkerLine(g.origin.x, g.origin.y, point.x, point.y, constrain);
  if (!line) {
    return null;
  }
  const style = markerStyle(g.tool);
  const quads = lineToHighlightQuad(line[0], line[1], line[2], line[3], style.height);
  if (!quads) {
    return null;
  }
  return {
    ...model.create({ kind: "highlight", subtype: "Highlight", page: g.page, color: style.color, opacity: style.opacity, quads, rect: bbox(quads) }),
    id: "pdf-marker-draft",
  };
}

/** The drawing in progress as a draft annotation; each call adds `point` to a pen stroke, and `constrain` (Shift) snaps lines to 45° steps. */
function shapeDraft(g, point, constrain, { skipAppend = false, finalSmooth = false, alt = false } = {}) {
  const smooth = Boolean(g.isPen || globalThis.__PDF_STUDIO_WEB__);
  const fields = fieldsFor(g.tool);
  const base = { ...model.create({ ...fields, page: g.page, ...((g.tool === "ink" || g.tool === "shape") && { opacity: 1 }) }), id: "pdf-drawing-draft" };
  if (g.tool === "ink" || g.tool === "shape") {
    if (!skipAppend) {
      appendInkPoint(g.points, point.x, point.y, { smooth });
    }
    const pts = finalSmooth ? smoothInkStroke(g.points) : [...g.points];
    return { ...base, ink: [pts], rect: bbox(pts) };
  }
  if (fields.kind === "line") {
    let { x, y } = point;
    const { origin } = g;
    if (constrain) {
      const angle = Math.round(Math.atan2(y - origin.y, x - origin.x) / (Math.PI / 4)) * (Math.PI / 4);
      const length = Math.hypot(x - origin.x, y - origin.y);
      [x, y] = [origin.x + length * Math.cos(angle), origin.y + length * Math.sin(angle)];
    }
    const line = [origin.x, origin.y, x, y].map(roundPt);
    if (g.tool === "arrow") {
      const styleArched = toolStyle("arrow")?.style === "arched";
      const wantsArch = styleArched || alt;
      if (wantsArch) {
        const fitted = !constrain ? fitArcControl(g.points, line[0], line[1], line[2], line[3]) : null;
        const curve = fitted ?? defaultArchControl(line[0], line[1], line[2], line[3], { viewport: baseViewport(g.page), flip: styleArched && alt });
        if (curve) {
          return { ...base, line, curve, rect: bbox(quadraticExtremaPoints(line[0], line[1], curve[0], curve[1], line[2], line[3])) };
        }
      }
    }
    return { ...base, line, rect: bbox(line) };
  }
  return { ...base, rect: dragBox(g, point, constrain) };
}

/** The patch for a resize: one end or midpoint curve handle of a line/arrow, or a box from the pinned corner (images and Shift keep the aspect ratio). */
function resized(g, a, point, constrain) {
  if (g.handle === "curve") {
    const [x1, y1, x2, y2] = a.line;
    const midX = (x1 + x2) / 2;
    const midY = (y1 + y2) / 2;
    let mx = point.x;
    let my = point.y;
    if (constrain) {
      const len = Math.hypot(x2 - x1, y2 - y1);
      if (len > 1e-4) {
        const nx = -(y2 - y1) / len;
        const ny = (x2 - x1) / len;
        const h = (mx - midX) * nx + (my - midY) * ny;
        mx = midX + h * nx;
        my = midY + h * ny;
      }
    }
    if (Math.hypot(mx - midX, my - midY) <= 5 * point.perPixel) {
      return { curve: undefined, rect: bbox(a.line) };
    }
    const curve = curveFromMidpoint(a.line, mx, my);
    return { curve, rect: bbox(quadraticExtremaPoints(x1, y1, curve[0], curve[1], x2, y2)) };
  }
  if (g.handle === "start" || g.handle === "end") {
    const [fx, fy] = g.handle === "start" ? [a.line[2], a.line[3]] : [a.line[0], a.line[1]];
    let px = point.x;
    let py = point.y;
    if (constrain) {
      const angle = Math.round(Math.atan2(py - fy, px - fx) / (Math.PI / 4)) * (Math.PI / 4);
      const length = Math.hypot(px - fx, py - fy);
      px = fx + length * Math.cos(angle);
      py = fy + length * Math.sin(angle);
    }
    const line = [...a.line];
    line.splice(g.handle === "start" ? 0 : 2, 2, roundPt(px), roundPt(py));
    if (a.curve?.length === 2) {
      const curve = transformCurveForEndpoints(a.line, a.curve, line);
      return { line, curve, rect: bbox(quadraticExtremaPoints(line[0], line[1], curve[0], curve[1], line[2], line[3])) };
    }
    return { line, rect: bbox(line) };
  }
  const [x1, y1, x2, y2] = g.from;
  const [ax, ay] = g.anchor;
  let [w, h] = [Math.max(4, Math.abs(point.x - ax)), Math.max(4, Math.abs(point.y - ay))];
  if (a.kind === "image" || constrain) {
    const ratio = (x2 - x1) / (y2 - y1 || 1);
    [w, h] = w / h > ratio ? [h * ratio, h] : [w, w / ratio];
  }
  const to = [point.x < ax ? ax - w : ax, point.y < ay ? ay - h : ay, point.x < ax ? ax : ax + w, point.y < ay ? ay : ay + h];
  return fitBox(a, g.from, to);
}

// --- Release and clicks ------------------------------------------------------------------

function onPointerUp(event) {
  if (touchHold && event.pointerId === touchHold.pointerId) {
    cancelTouchHold();
  }
  if (gesture && event.pointerId !== undefined && event.pointerId !== gesture.pointerId) {
    return;
  }
  const done = gesture;
  gesture = null;
  cancelPendingDraft();
  if (done) {
    clearLongPressTimer(done);
    clearHoldEraseTimer(done);
  }
  if (!done) {
    afterTextSelect(event);
    return;
  }
  if (done.capture) {
    try {
      if (scroller().hasPointerCapture(done.pointerId)) {
        scroller().releasePointerCapture(done.pointerId);
      }
    } catch {
      // ignore if capture was already dropped by Safari
    }
  }
  if (done.kind === "long-press-pasted" || done.longPressPasted) {
    return;
  }
  const clampDone = done.kind === "draw" || done.kind === "marker" || done.kind === "textbox";
  const point = toPdfPoint(done.page, event.clientX, event.clientY, { clamp: clampDone });
  if (done.kind === "lasso-margin-press") {
    if (!done.dragging && hasLassoClipboard() && canEdit()) {
      clearLassoSelection();
      showLassoPastePrompt(done.page, done.origin.x, done.origin.y, event.clientX, event.clientY);
    }
  } else if (done.kind === "lasso-draw") {
    const wasTap = !done.dragging || (Math.hypot(event.clientX - done.startX, event.clientY - done.startY) <= 8 && (done.travelPx ?? 0) <= 14);
    if (!wasTap) {
      finishLassoLoop();
    } else {
      clearLassoLoop();
      const hit = topmostAt(done.origin);
      if (hit && hit.kind !== "other" && !done.hadSelection) {
        selectSingleForLasso(hit.id);
      } else if (hasLassoClipboard() && canEdit()) {
        showLassoPastePrompt(done.page, done.origin.x, done.origin.y, event.clientX, event.clientY);
      }
    }
  } else if (done.kind === "lasso-move") {
    if (done.dragging) {
      commitLassoMove(done.origin, event.clientX, event.clientY);
    } else {
      showLassoBar();
    }
  } else if (done.kind === "lasso-resize") {
    if (done.dragging) {
      commitLassoResize(done.resizeState);
    } else {
      clearLassoResizePreview();
      showLassoBar();
    }
  } else if (done.kind === "touch-lasso-tap") {
    if (!done.dragging && hasLassoClipboard() && canEdit()) {
      if (hasLassoSelection()) {
        clearLassoSelection();
      }
      showLassoPastePrompt(done.page, done.origin.x, done.origin.y, event.clientX, event.clientY);
    }
  } else if (done.kind === "move" || done.kind === "resize") {
    preview(done.id, null);
    if (done.dragging) {
      const label = done.kind === "move" ? "Move" : done.handle === "curve" ? "Arch Arrow" : "Resize";
      model.patch(done.id, done.patch, label);
      // What was dragged ends up selected, so a click elsewhere deselects it and takes its bar away.
      model.select(done.id);
      showObjectBar(done.id);
    } else if (done.handle === "curve") {
      handleCurveHandleClick(done);
    } else {
      handleClick(done);
    }
  } else if (done.kind === "marker") {
    model.setDraft([]);
    if (done.dragging) {
      const draft = markerDraft(done, point, event.shiftKey);
      if (draft) {
        const { id: _draftId, ...fields } = draft;
        model.add([model.create(fields)], "Add Highlight");
        if (!done.isPen) {
          afterUse();
        }
      }
    }
  } else if (done.kind === "draw") {
    commitDrawing(done, point, event.shiftKey, event.altKey);
  } else if (done.kind === "erase") {
    if (done.isPen || event.pointerType !== "mouse" || activeTool() !== "eraser") {
      hideEraserCursor();
    }
    clearErasePreviews(done);
    const changes = [];
    for (const id of done.removedIds) {
      changes.push([id, null]);
    }
    for (const [id, ink] of done.trimmedInk) {
      if (!done.removedIds.has(id)) {
        changes.push([id, { ink, rect: bbox(ink.flat()) }]);
      }
    }
    if (changes.length) {
      model.patchMany(changes, "Erase");
    }
    // After erasing with Apple Pencil, automatically switch back to whichever writing tool was used before (Pen or Highlighter).
    if (done.isPen) {
      const back = previousWritingTool();
      setLastPencilTool(back);
      if (activeTool() !== back) {
        chooseTool(back);
      }
    }
  } else if (done.kind === "touch-textbox") {
    if (!done.dragging) {
      afterUse();
      newTextBox(done.page, done.origin.x, done.origin.y);
    }
  } else if (done.kind === "touch-select") {
    if (!done.dragging) {
      model.select(done.id);
      showObjectBar(done.id);
    }
  } else if (done.kind === "touch-deselect") {
    if (!done.dragging) {
      model.select(null);
      hideObjectBar();
    }
  } else if (done.kind === "textbox") {
    // Open a text box at the press; a drag wider than 20 pt also sets its width.
    model.setDraft([]);
    afterUse();
    const width = done.dragging ? Math.abs(point.x - done.origin.x) : 0;
    const [left, top] = done.dragging ? [Math.min(point.x, done.origin.x), Math.max(point.y, done.origin.y)] : [done.origin.x, done.origin.y];
    newTextBox(done.page, left, top, width > 20 ? width : undefined);
  } else if (done.kind === "text-select") {
    const selected = finishTextSelection(done.selSession, event.clientX, event.clientY);
    if (selected) {
      afterTextSelect(event, { captured: true, tool: done.tool });
    } else if (!done.dragging) {
      handleClick(done);
    }
  } else if (done.dragging || hasSelection()) {
    afterTextSelect(event);
  } else {
    handleClick(done);
  }
}

function commitDrawing(g, point, constrain, alt = false) {
  if (g.holdTimer) {
    clearTimeout(g.holdTimer);
    g.holdTimer = 0;
  }
  if (g.tool === "shape") {
    model.setDraft([]);
    if (!g.dragging) {
      return;
    }
    if (lastShapeLine && Date.now() - lastShapeLine.at < 8000 && !g.snappedLine) {
      const prev = model.find(lastShapeLine.id);
      if (prev && prev.kind === "line" && !prev.arrow && prev.page === g.page && Boolean(prev.dashed) === Boolean(fieldsFor("shape").dashed)) {
        appendInkPoint(g.points, point.x, point.y, { smooth: false });
        const upgraded = matchArrowheadForLine(g.points, prev.line);
        if (upgraded) {
          model.patch(prev.id, { line: upgraded.line, arrow: true, rect: bbox(upgraded.line) }, "Add Arrow");
          lastShapeLine = null;
          inkRun = null;
          return;
        }
      }
    }
    let recognized = null;
    if (g.snappedLine) {
      const line = shapeLineCoords(g.snappedLine, point, constrain);
      if (Math.hypot(line[2] - line[0], line[3] - line[1]) >= 3) {
        recognized = { kind: "line", line, shapeName: "Line" };
      }
    } else if (g.snappedPreview) {
      recognized = g.snappedPreview;
    } else {
      appendInkPoint(g.points, point.x, point.y, { smooth: false });
      recognized = recognizeShape(g.points);
    }
    if (!recognized) {
      return;
    }
    const a = model.create(shapeModelFields(g.page, recognized));
    model.add([a], `Add ${recognized.shapeName || "Shape"}`);
    lastShapeLine = a.kind === "line" && !a.arrow ? { id: a.id, at: Date.now() } : null;
    inkRun = null;
    if (!g.isPen) {
      afterCreate(a);
    }
    return;
  }
  let draft;
  if (g.dragging) {
    if (g.tool === "ink" && (g.isPen || globalThis.__PDF_STUDIO_WEB__)) {
      // Snap the exact release point so the stroke finishes under the pen tip without EMA lag.
      appendInkPoint(g.points, point.x, point.y, { smooth: false });
      draft = shapeDraft(g, point, constrain, { skipAppend: true, finalSmooth: true });
    } else if (g.tool === "arrow") {
      appendInkPoint(g.points, point.x, point.y, { smooth: false });
      draft = shapeDraft(g, point, constrain, { alt });
    } else {
      draft = shapeDraft(g, point, constrain);
    }
  }
  model.setDraft([]);
  if (!draft) {
    return;
  }
  const [x1, y1, x2, y2] = bbox(outlinePoints(draft));
  // Shapes under 3 pt are slips of the hand; pen strokes are kept at any size.
  if (draft.kind !== "ink" && Math.max(x2 - x1, y2 - y1) < 3) {
    return;
  }
  const { id: _draftId, ...fields } = draft;
  const recent = inkRun && draft.kind === "ink" && Date.now() - inkRun.at < STROKE_JOIN_MS ? model.find(inkRun.id) : undefined;
  const style = (b) => JSON.stringify([b.page, b.color, b.width, b.opacity, Boolean(b.dashed)]);
  if (recent && style(recent) === style(draft)) {
    const ink = [...recent.ink, ...draft.ink];
    const nextRect =
      recent.rect?.length === 4 && draft.rect?.length === 4
        ? bbox([...recent.rect, ...draft.rect])
        : bbox(ink.flat());
    model.patch(recent.id, { ink, rect: nextRect }, "Draw");
    inkRun = { ...inkRun, at: Date.now() };
    return;
  }
  const a = model.create(fields);
  const label = `Add ${a.kind === "ink" ? "Drawing" : a.arrow ? "Arrow" : { line: "Line", square: "Rectangle", circle: "Oval" }[a.kind]}`;
  model.add([a], label);
  inkRun = a.kind === "ink" ? { id: a.id, at: Date.now() } : null;
  if (!g.isPen) {
    afterCreate(a);
  }
}

function stamp(name, { page, x, y }) {
  if (!canEdit()) {
    return;
  }
  const a = name === "signature" ? signatureAt(page, x, y) : name === "image" ? pictureAt(page, x, y) : markAt(name, page, x, y);
  if (a) {
    model.add([a], `Add ${nameOf(a)}`);
    afterCreate(a);
  }
}

/** A check, cross or dot in the tool's style; the check and the cross are pen strokes inside the mark's square (boxed ones a bit larger). */
function markAt(name, page, x, y) {
  const { style } = toolStyle(name);
  const r = (MARK_SIZES[name] * (style === "boxed" ? 1.25 : style === "ring" ? 1.4 : 1)) / 2;
  const rect = [x - r, y - r, x + r, y + r].map(roundPt);
  const ink = name === "dot" ? undefined : markStrokes(name, style, x, y, r);
  return model.create({ ...fieldsFor(name), page, rect, ...(ink && { ink }) });
}

/** Once something is made, count the tool as used; if that brought back Select, select the new object. */
function afterCreate(a) {
  if (globalThis.__PDF_STUDIO_WEB__ && a.kind === "image") {
    chooseTool("lasso");
    selectSingleForLasso(a.id);
    return;
  }
  afterUse();
  if (activeTool() === "select") {
    model.select(a.id);
    showObjectBar(a.id);
  }
}

/** On release over selected text: deselect the annotation, then apply the active text-mark tool or show the selection bar. */
function afterTextSelect(event, { captured = false, tool = activeTool() } = {}) {
  if (event.button !== 0 || !hasSelection() || (!captured && !event.target.closest?.(".page, .textLayer"))) {
    return;
  }
  closeCard();
  model.select(null);
  if (TEXT_MARKS.includes(tool)) {
    markSelection(tool, snapshotSelection());
    if (event.pointerType !== "pen") {
      afterUse();
    }
  } else {
    showSelectionBar();
  }
}

/** pointercancel: drop whatever the gesture was previewing, committing nothing. */
function cancelGesture(event) {
  if (touchHold && (event?.pointerId === undefined || event.pointerId === touchHold.pointerId)) {
    cancelTouchHold();
  }
  if (!gesture) {
    return;
  }
  if (event?.pointerId !== undefined && event.pointerId !== gesture.pointerId) {
    return;
  }
  clearLongPressTimer(gesture);
  clearHoldEraseTimer(gesture);
  if (gesture.holdTimer) {
    clearTimeout(gesture.holdTimer);
    gesture.holdTimer = 0;
  }
  if (gesture.kind === "lasso-draw") {
    clearLassoLoop();
  }
  if (gesture.kind === "lasso-move" || gesture.kind === "lasso-resize") {
    cancelLassoPreview();
    showLassoBar();
  }
  if (gesture.kind === "text-select") {
    cancelTextSelection(gesture.selSession);
  }
  if (gesture.kind === "erase") {
    hideEraserCursor();
    clearErasePreviews(gesture);
  }
  if (gesture.id) {
    preview(gesture.id, null);
  }
  // Gesture drafts have "pdf-" ids; a draft note or comment being written stays.
  cancelPendingDraft();
  model.setDraft(model.drafts().filter((a) => !a.id.startsWith("pdf-")));
  gesture = null;
}

/** Double-clicking an arrow's curve handle toggles between straight and default-arched; single click keeps it selected. */
function handleCurveHandleClick({ id, startX, startY }) {
  const now = performance.now();
  const key = `${id}:curve`;
  const isDouble = prevClick?.id === key && now - prevClick.time < DOUBLE_CLICK_MS && Math.hypot(startX - prevClick.x, startY - prevClick.y) < DRAG_PX;
  prevClick = isDouble ? null : { id: key, time: now, x: startX, y: startY };
  const a = model.find(id);
  if (!a || a.kind !== "line") {
    return;
  }
  model.select(id);
  if (isDouble && canEdit()) {
    if (a.curve?.length === 2) {
      model.patch(id, { curve: undefined, rect: bbox(a.line) }, "Straighten Arrow");
    } else {
      const curve = defaultArchControl(...a.line, { viewport: baseViewport(a.page) });
      if (curve) {
        model.patch(
          id,
          { curve, rect: bbox(quadraticExtremaPoints(a.line[0], a.line[1], curve[0], curve[1], a.line[2], a.line[3])) },
          "Arch Arrow",
        );
      }
    }
  }
}

/** Clicks pair into double clicks here, not via `dblclick`: the first click often redraws the page and the browser then never sends one. */
function handleClick({ id, clickAction, cardWasOpen, startX, startY, isTouch }) {
  const now = performance.now();
  const clickSlop = isTouch ? 18 : DRAG_PX;
  const isDouble = id && prevClick?.id === id && now - prevClick.time < DOUBLE_CLICK_MS && Math.hypot(startX - prevClick.x, startY - prevClick.y) < clickSlop;
  prevClick = isDouble ? null : { id, time: now, x: startX, y: startY };
  const a = id && model.find(id);
  if (isDouble) {
    // A double click types into a text box, or opens any other annotation's comment for editing.
    hideObjectBar();
    if (a?.kind === "freetext") {
      editTextBox(a.id);
    } else if (a && a.kind !== "other" && canEdit()) {
      openCard(a.id, { focus: "edit" });
    }
    return;
  }
  if (!a) {
    model.select(null);
    closeCard();
    return;
  }
  if (clickAction === "toggle-card") {
    if (cardWasOpen) {
      closeCard();
    } else {
      openCard(id);
    }
    return;
  }
  // The card opens only with a comment or reply to read; for an empty one the object bar offers "Comment", as in Acrobat.
  if (cardId() !== id) {
    closeCard();
  }
  model.select(id);
  if (a.kind !== "freetext" && (a.contents.trim() || model.replies(id).length)) {
    openCard(id);
  }
  showObjectBar(id);
}

// --- Hover and context menu --------------------------------------------------------------

/** At most once a frame: frame the annotation under the pointer, set the cursor class and peek at its comment. */
function queueHover(event) {
  if (hoverRaf) {
    return;
  }
  const { clientX, clientY, target, buttons } = event;
  hoverRaf = requestAnimationFrame(() => {
    hoverRaf = 0;
    const tool = activeTool();
    if (buttons !== 0 || (tool !== "select" && tool !== "hand")) {
      return;
    }
    const icon = noteIconOf(target);
    // Over a note icon nothing is hit-tested (so nothing gets a frame): the icon styles its own hover.
    const point = !icon && scroller().contains(target) && !target.closest(".pdf-popup") ? pageNear(clientX, clientY) : undefined;
    const hit = point ? topmostAt(point) : undefined;
    setHovered(hit?.id ?? null);
    const pointable = tool === "select" && hit;
    const grabbable = pointable && canMove(hit) && canEdit();
    scroller().classList.toggle("pdf-over-object", Boolean(grabbable));
    scroller().classList.toggle("pdf-over-annotation", Boolean(pointable && !grabbable));
    const id = icon?.dataset.id ?? hit?.id ?? null;
    if (id) {
      queuePeek(id, clientX, clientY);
    } else {
      hidePeek();
    }
  });
}

function onContextMenu(event) {
  const { target, clientX: x, clientY: y } = event;
  // Text fields keep the browser's cut/copy/paste menu, and pdf.js's own popups are left alone.
  if (isTextInput(target) || target.closest?.(".pdf-menu-root, .doorHanger, .doorHangerRight, dialog")) {
    return;
  }
  if (target.closest?.("#thumbnailsView")) {
    event.preventDefault();
    event.stopPropagation();
    hidePeek();
    closeMenu();
    hideSelectionBar();
    const items = thumbnailContextMenu(target);
    if (items?.length) {
      openMenu(items, x, y);
    }
    return;
  }
  if (target.closest?.("#toolbarContainer")) {
    return;
  }
  event.preventDefault();
  event.stopPropagation();
  if (isLassoPastePromptRecent()) {
    return;
  }
  hidePeek();
  closeMenu();
  hideSelectionBar();
  // Snapshot the selection now; the browser may clear it before a menu item is picked.
  const selection = snapshotSelection();
  const id = noteIconOf(target)?.dataset.id ?? target.closest?.(".pdf-card")?.dataset.id ?? (target.closest?.(".pdf-popup") ? cardId() : null);
  const point = target.closest?.(".page") ? pageAt(x, y) : undefined;
  const near = scroller().contains(target) ? pageNear(x, y) : undefined;
  const hit = id ? model.find(id) : selection ? undefined : near && topmostAt(near);
  if (hit) {
    openThreadMenu(hit, x, y);
  } else if (selection) {
    const items = selectionMenu(selection);
    if (hasLassoClipboard() && canEdit()) {
      const targetPt = point ?? near;
      items.push(
        { separator: true },
        { label: "Paste", action: () => pasteLassoAt(targetPt?.page ?? currentPage(), targetPt?.x, targetPt?.y) },
      );
    }
    openMenu(items, x, y);
  } else {
    openMenu(pageMenu(point), x, y);
  }
}

function pageMenu(point) {
  const pageNumber = point ? point.page + 1 : (pdfViewer()?.currentPageNumber ?? 1);
  const disabled = Boolean(model.readOnlyReason());
  return [
    ...(hasLassoClipboard()
      ? [
          { label: "Paste", action: () => pasteLassoAt(point?.page ?? currentPage(), point?.x, point?.y), disabled },
          { separator: true },
        ]
      : []),
    ...(point
      ? [
          { label: "Add Sticky Note Here", action: () => startNote(point.page, point.x, point.y), disabled },
          { label: "Add Text Here", action: () => newTextBox(point.page, point.x, point.y), disabled },
          { label: "Insert Image Here…", action: () => insertPicture(point), disabled },
          { label: "Sign Here…", action: () => signAt(point), disabled },
          { separator: true },
        ]
      : []),
    ...PAGE_COMMANDS.map(([label, command]) => ({ label, action: () => hostCommand(command, pageNumber), disabled })),
    { separator: true },
    { label: "Save", action: () => hostCommand("workbench.action.files.save") },
    { label: "Print…", action: () => hostCommand("pdf-editor.print") },
  ];
}

async function signAt(point) {
  if (storedSignature() || (await askSignature())) {
    stamp("signature", point);
  }
}
