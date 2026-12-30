/**
 * Smooth pinch-to-zoom for both touchscreens (120Hz GPU-composited two-finger pinch)
 * and macOS/desktop trackpads (continuous wheel pinch intercepting pdf.js's stepped fallback).
 */
import { hideSelectionBar } from "./commands.mjs";
import { pdfApp, pdfViewer } from "./core.mjs";

const IGNORED_SELECTOR =
  ".pdf-pencil-bar, .pdf-pencil-width-pop, .pdf-pencil-image-pop, .ps-web-modal, #viewsManager, .pdf-menu-root, .pdf-dialog-backdrop";

const MIN_SCALE = 0.25;
const MAX_SCALE = 8;

let activeCancelFn = null;

export function cancelPinchSession() {
  activeCancelFn?.();
}

export function clampScale(scale, min = MIN_SCALE, max = MAX_SCALE) {
  return Math.min(max, Math.max(min, scale));
}

export function computePinchTransform({
  startScale,
  startMidX,
  startMidY,
  startScrollLeft,
  startScrollTop,
  viewerOffsetLeft,
  viewerOffsetTop,
  startDist,
  currDist,
  currMidX,
  currMidY,
  minScale = MIN_SCALE,
  maxScale = MAX_SCALE,
}) {
  const safeStartDist = Math.max(10, startDist);
  const safeCurrDist = Math.max(1, currDist);
  const targetScale = clampScale(startScale * (safeCurrDist / safeStartDist), minScale, maxScale);
  const ratio = targetScale / startScale;
  const vx = startScrollLeft + startMidX - viewerOffsetLeft;
  const vy = startScrollTop + startMidY - viewerOffsetTop;
  const tx = currMidX - startMidX + vx * (1 - ratio);
  const ty = currMidY - startMidY + vy * (1 - ratio);
  return { targetScale, ratio, tx, ty };
}

export function computeAnchorFraction(pageRect, clientX, clientY) {
  return {
    fx: pageRect.width > 0 ? (clientX - pageRect.left) / pageRect.width : 0,
    fy: pageRect.height > 0 ? (clientY - pageRect.top) / pageRect.height : 0,
  };
}

export function computeCommitScrollDelta(pageRectAfter, anchor, clientX, clientY) {
  return {
    dx: pageRectAfter.left + anchor.fx * pageRectAfter.width - clientX,
    dy: pageRectAfter.top + anchor.fy * pageRectAfter.height - clientY,
  };
}

function hasStylusTouch(event) {
  for (const list of [event.touches, event.changedTouches]) {
    if (!list) continue;
    for (const t of list) {
      if (t.touchType === "stylus") {
        return true;
      }
    }
  }
  return false;
}

function directTouchesOf(touches) {
  const out = [];
  if (!touches) return out;
  for (const t of touches) {
    if (t.touchType === "stylus") continue;
    out.push(t);
  }
  return out;
}

function touchesInsideViewer(touches, container) {
  if (touches.length !== 2) return false;
  for (const t of touches) {
    const target = t.target;
    if (!(target instanceof Element)) return false;
    if (!container.contains(target) || target.closest(IGNORED_SELECTOR)) {
      return false;
    }
  }
  return true;
}

export function findAnchorPage(viewerEl, clientX, clientY) {
  const pages = viewerEl.querySelectorAll(".page");
  const isHorizontal = Boolean(viewerEl.classList?.contains("scrollHorizontal"));
  let bandClosest = null;
  let bandClosestDist = Infinity;
  let bandCenterDist = Infinity;
  let closest = null;
  let closestDist = Infinity;
  for (const page of pages) {
    const rect = page.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    if (clientY >= rect.top && clientY <= rect.bottom && clientX >= rect.left && clientX <= rect.right) {
      return page;
    }
    const dx = Math.max(rect.left - clientX, 0, clientX - rect.right);
    const dy = Math.max(rect.top - clientY, 0, clientY - rect.bottom);
    const inBand = isHorizontal ? dx === 0 : dy === 0;
    if (inBand) {
      const gap = isHorizontal ? dy : dx;
      const centerDist = Math.abs((isHorizontal ? (rect.top + rect.bottom) / 2 - clientY : (rect.left + rect.right) / 2 - clientX));
      if (gap < bandClosestDist || (gap === bandClosestDist && centerDist < bandCenterDist)) {
        bandClosestDist = gap;
        bandCenterDist = centerDist;
        bandClosest = page;
      }
    }
    const dist = Math.hypot(dx, dy);
    if (dist < closestDist) {
      closestDist = dist;
      closest = page;
    }
  }
  return bandClosest ?? closest;
}

export function computeTrackpadPinchScaleFactor(
  currentScale,
  deltaY,
  unusedFactor = 1,
  { minScale = MIN_SCALE, maxScale = MAX_SCALE } = {},
) {
  if (!Number.isFinite(deltaY) || deltaY === 0 || !(currentScale > 0)) {
    return { scaleFactor: 1, unusedFactor, newScale: currentScale };
  }
  const clampedDelta = Math.max(-60, Math.min(60, deltaY));
  const rawFactor = Math.exp(-clampedDelta / 100);
  const target = clampScale(currentScale * rawFactor * unusedFactor, minScale, maxScale);
  const newScale = Math.round(target * 100) / 100;
  const atBound = target === minScale || target === maxScale;
  const nextUnused = atBound || !(newScale > 0) ? 1 : target / newScale;
  return { scaleFactor: newScale / currentScale, unusedFactor: nextUnused, newScale };
}

function setupTrackpadPinchZoom() {
  let isCtrlKeyDown = false;
  let unusedFactor = 1;
  let lastPinchAt = 0;

  window.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Control") {
        isCtrlKeyDown = true;
      }
    },
    true,
  );
  window.addEventListener(
    "keyup",
    (event) => {
      if (event.key === "Control") {
        isCtrlKeyDown = false;
      }
    },
    true,
  );
  window.addEventListener("blur", () => {
    isCtrlKeyDown = false;
  });

  window.addEventListener(
    "wheel",
    (event) => {
      if (!event.ctrlKey || isCtrlKeyDown || event.deltaMode !== WheelEvent.DOM_DELTA_PIXEL || event.deltaZ !== 0) {
        return;
      }
      const container = document.getElementById("viewerContainer");
      const app = pdfApp();
      const viewer = pdfViewer();
      if (!container || !viewer?.pdfDocument || viewer.isInPresentationMode || app?.overlayManager?.active || document.visibilityState === "hidden") {
        return;
      }
      if (event.target instanceof Element && (!container.contains(event.target) || event.target.closest(IGNORED_SELECTOR))) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (event.deltaY === 0) {
        return;
      }
      const now = performance.now();
      if (now - lastPinchAt > 300) {
        unusedFactor = 1;
      }
      const result = computeTrackpadPinchScaleFactor(viewer.currentScale || 1, event.deltaY, unusedFactor);
      unusedFactor = result.unusedFactor;
      lastPinchAt = now;
      if (result.scaleFactor !== 1) {
        app.updateZoom(null, result.scaleFactor, [event.clientX, event.clientY]);
      }
    },
    { passive: false, capture: true },
  );
}

export function setupPinchZoom() {
  setupTrackpadPinchZoom();
  const isTouchCapable = "ontouchstart" in window || navigator.maxTouchPoints > 1;
  if (!isTouchCapable) {
    return;
  }

  let container = null;
  let viewerEl = null;
  let session = null;
  let pinchEnding = false;
  let rafId = 0;

  const ensureElements = () => {
    container ||= document.getElementById("viewerContainer");
    viewerEl ||= document.getElementById("viewer");
    return Boolean(container && viewerEl);
  };

  const applyTransform = (tx, ty, ratio) => {
    viewerEl.style.transform = `translate3d(${tx}px, ${ty}px, 0) scale(${ratio})`;
  };

  const clearTransform = () => {
    viewerEl.style.transform = "";
    viewerEl.style.transformOrigin = "";
    viewerEl.style.willChange = "";
  };

  const startSession = (t0, t1) => {
    const viewer = pdfViewer();
    if (!viewer?.pdfDocument || !ensureElements()) {
      return;
    }
    const containerRect = container.getBoundingClientRect();
    const midClientX = (t0.clientX + t1.clientX) / 2;
    const midClientY = (t0.clientY + t1.clientY) / 2;
    const startDist = Math.max(10, Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY));
    const startScale = viewer.currentScale || 1;
    hideSelectionBar();

    session = {
      startScale,
      startScrollLeft: container.scrollLeft,
      startScrollTop: container.scrollTop,
      startMidX: midClientX - containerRect.left,
      startMidY: midClientY - containerRect.top,
      startClientMidX: midClientX,
      startClientMidY: midClientY,
      containerLeft: containerRect.left,
      containerTop: containerRect.top,
      viewerOffsetLeft: viewerEl.offsetLeft,
      viewerOffsetTop: viewerEl.offsetTop,
      startDist,
      anchorPage: findAnchorPage(viewerEl, midClientX, midClientY),
      lastClientMidX: midClientX,
      lastClientMidY: midClientY,
      targetScale: startScale,
      ratio: 1,
      tx: 0,
      ty: 0,
    };
    pinchEnding = false;
    viewerEl.style.transformOrigin = "0 0";
    viewerEl.style.willChange = "transform";
    applyTransform(0, 0, 1);
  };

  const cancelSession = () => {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    if (!session && !pinchEnding) {
      return;
    }
    session = null;
    pinchEnding = false;
    clearTransform();
  };
  activeCancelFn = cancelSession;

  const commitSession = () => {
    if (!session) return;
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    const s = session;
    session = null;
    // Flush final visual transform before measuring the anchor page rect.
    applyTransform(s.tx, s.ty, s.ratio);

    const anchorPage =
      (s.anchorPage && s.anchorPage.isConnected ? s.anchorPage : null) ??
      findAnchorPage(viewerEl, s.lastClientMidX, s.lastClientMidY);
    const anchor = anchorPage ? computeAnchorFraction(anchorPage.getBoundingClientRect(), s.lastClientMidX, s.lastClientMidY) : null;

    clearTransform();

    if (Math.abs(s.targetScale - s.startScale) < 0.005) {
      container.scrollLeft = s.startScrollLeft - s.tx;
      container.scrollTop = s.startScrollTop - s.ty;
      return;
    }

    const viewer = pdfViewer();
    if (!viewer?.pdfDocument) {
      return;
    }
    const anchorPageNum = Number(anchorPage?.dataset?.pageNumber) || 0;
    if (anchorPageNum > 0) {
      viewer._location = null;
      viewer._currentPageNumber = anchorPageNum;
    }
    viewer.currentScale = s.targetScale;

    const postAnchorPage =
      anchorPage && anchorPage.isConnected
        ? anchorPage
        : anchorPageNum > 0
          ? viewerEl.querySelector(`.page[data-page-number="${anchorPageNum}"]`)
          : null;
    if (postAnchorPage && anchor) {
      const rectAfter = postAnchorPage.getBoundingClientRect();
      const delta = computeCommitScrollDelta(rectAfter, anchor, s.lastClientMidX, s.lastClientMidY);
      container.scrollLeft += delta.dx;
      container.scrollTop += delta.dy;
    }
    viewer.update?.();
  };

  const onTouchStart = (event) => {
    if (!ensureElements()) {
      return;
    }
    if (hasStylusTouch(event)) {
      cancelSession();
      return;
    }
    const touches = directTouchesOf(event.touches);
    if (touches.length === 2 && touchesInsideViewer(touches, container)) {
      event.preventDefault();
      event.stopPropagation();
      startSession(touches[0], touches[1]);
    } else if (session && touches.length > 2) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  const onTouchMove = (event) => {
    if (!ensureElements()) {
      return;
    }
    if (hasStylusTouch(event)) {
      cancelSession();
      return;
    }
    const touches = directTouchesOf(event.touches);
    if (session) {
      event.preventDefault();
      event.stopPropagation();
      if (touches.length !== 2) {
        return;
      }
      const [t0, t1] = touches;
      const clientMidX = (t0.clientX + t1.clientX) / 2;
      const clientMidY = (t0.clientY + t1.clientY) / 2;
      const currDist = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
      const result = computePinchTransform({
        startScale: session.startScale,
        startMidX: session.startMidX,
        startMidY: session.startMidY,
        startScrollLeft: session.startScrollLeft,
        startScrollTop: session.startScrollTop,
        viewerOffsetLeft: session.viewerOffsetLeft,
        viewerOffsetTop: session.viewerOffsetTop,
        startDist: session.startDist,
        currDist,
        currMidX: clientMidX - session.containerLeft,
        currMidY: clientMidY - session.containerTop,
      });
      session.lastClientMidX = clientMidX;
      session.lastClientMidY = clientMidY;
      session.targetScale = result.targetScale;
      session.ratio = result.ratio;
      session.tx = result.tx;
      session.ty = result.ty;

      if (!rafId) {
        rafId = requestAnimationFrame(() => {
          rafId = 0;
          if (session) {
            applyTransform(session.tx, session.ty, session.ratio);
          }
        });
      }
      return;
    }
    if (pinchEnding) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  const onTouchEnd = (event) => {
    if (!ensureElements()) {
      return;
    }
    const touches = directTouchesOf(event.touches);
    if (session && touches.length < 2) {
      event.preventDefault();
      event.stopPropagation();
      commitSession();
      pinchEnding = touches.length > 0;
      return;
    }
    if (pinchEnding) {
      event.preventDefault();
      event.stopPropagation();
      if (touches.length === 0) {
        pinchEnding = false;
      }
    }
  };

  const blockSafariGesture = (event) => {
    if (hasStylusTouch(event)) return;
    if (event.target instanceof Element && event.target.closest(IGNORED_SELECTOR)) {
      return;
    }
    event.preventDefault();
  };

  window.addEventListener("touchstart", onTouchStart, { passive: false, capture: true });
  window.addEventListener("touchmove", onTouchMove, { passive: false, capture: true });
  window.addEventListener("touchend", onTouchEnd, { passive: false, capture: true });
  window.addEventListener("touchcancel", onTouchEnd, { passive: false, capture: true });

  const attachGestureBlocker = () => {
    if (!ensureElements()) return;
    for (const type of ["gesturestart", "gesturechange", "gestureend"]) {
      container.addEventListener(type, blockSafariGesture, { passive: false });
    }
  };
  attachGestureBlocker();
}
