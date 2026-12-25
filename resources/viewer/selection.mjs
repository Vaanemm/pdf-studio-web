/**
 * Geometric text selection over pdf.js's `.textLayer`. Driving `window.getSelection()` directly via
 * `setBaseAndExtent` lets left-margin presses clamp cleanly to the first character on the line instead
 * of jumping to the paragraph/container, prevents inter-span right-side overshoot, and avoids pdf.js's
 * `.endOfContent` sentinel interfering with Chromium drag selection.
 */

const MARGIN_SNAP_PX = 48;
const DIRECT_HIT_SLACK_PX = 2;
const CHAR_ADVANCE_RATIO = 0.55;
const AUTO_SCROLL_EDGE_PX = 36;
const AUTO_SCROLL_MIN_STEP = 4;
const AUTO_SCROLL_MAX_STEP = 22;

const wordSegmenter = typeof Intl !== "undefined" && Intl.Segmenter ? new Intl.Segmenter(undefined, { granularity: "word" }) : null;

let reusableRange = null;
function measureRange() {
  if (!reusableRange) {
    reusableRange = document.createRange();
  }
  return reusableRange;
}

// --- Pure geometry helpers (exported for unit tests) ------------------------------------

export function computeMedian(values, fallback = 14) {
  if (!values.length) {
    return fallback;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function detectVerticalPage(spans) {
  const multi = spans.filter((s) => s.len > 1);
  if (!multi.length) {
    return false;
  }
  const verticalCount = multi.filter((s) => s.height > s.width * 1.5).length;
  return verticalCount > multi.length * 0.5;
}

/** Group spans into visual line bands (rows on horizontal pages, columns on 90°/270° rotated pages). */
export function buildLines(spans, isVertical = false) {
  const lines = [];
  for (const s of spans) {
    const line = lines.find((candidate) => {
      const ref = candidate.spans[0];
      if (isVertical) {
        const overlap = Math.min(candidate.right, s.right) - Math.max(candidate.left, s.left);
        return overlap >= 0.5 * Math.min(ref.width, s.width);
      }
      const overlap = Math.min(candidate.bottom, s.bottom) - Math.max(candidate.top, s.top);
      return overlap >= 0.5 * Math.min(ref.height, s.height);
    });
    if (line) {
      line.spans.push(s);
      line.left = Math.min(line.left, s.left);
      line.top = Math.min(line.top, s.top);
      line.right = Math.max(line.right, s.right);
      line.bottom = Math.max(line.bottom, s.bottom);
      line.midX = (line.left + line.right) / 2;
      line.midY = (line.top + line.bottom) / 2;
    } else {
      lines.push({
        spans: [s],
        left: s.left,
        top: s.top,
        right: s.right,
        bottom: s.bottom,
        midX: s.midX,
        midY: s.midY,
      });
    }
  }
  if (isVertical) {
    lines.sort((a, b) => a.midX - b.midX);
    for (const line of lines) {
      line.spans.sort((a, b) => a.top - b.top);
    }
  } else {
    lines.sort((a, b) => a.midY - b.midY);
    for (const line of lines) {
      line.spans.sort((a, b) => a.left - b.left);
    }
  }
  return lines;
}

/**
 * Given a page index and a layer-local point `(px, py)`, pick the target span and edge/inside mode.
 * Returns `{ span, mode: "inside" | "start" | "end" }` or `null`.
 */
export function pickSpanForPoint(index, px, py, { isAnchor = false, anchorPageDelta = 0, anchorCross = 0 } = {}) {
  const { spans, lines, medianHeight, padY, isVertical } = index;
  if (!spans.length) {
    return null;
  }
  const mainPos = isVertical ? py : px;
  const crossPos = isVertical ? px : py;
  const mainStart = (s) => (isVertical ? s.top : s.left);
  const mainEnd = (s) => (isVertical ? s.bottom : s.right);
  const crossStart = (s) => (isVertical ? s.left : s.top);
  const crossEnd = (s) => (isVertical ? s.right : s.bottom);
  const crossMid = (s) => (isVertical ? s.midX : s.midY);
  const gutterThreshold = 3 * medianHeight;

  // 1. Direct hit (with small cross-axis slack).
  const direct = spans.filter(
    (s) => mainPos >= mainStart(s) && mainPos <= mainEnd(s) && crossPos >= crossStart(s) - DIRECT_HIT_SLACK_PX && crossPos <= crossEnd(s) + DIRECT_HIT_SLACK_PX,
  );
  if (direct.length) {
    direct.sort((a, b) => Math.abs(crossPos - crossMid(a)) - Math.abs(crossPos - crossMid(b)));
    return { span: direct[0], mode: "inside" };
  }

  // 2. Same-line clamp (handles left/right margin, column gutters, and inter-span gaps).
  const bandPad = padY;
  const onBand = spans.filter((s) => crossPos >= crossStart(s) - bandPad && crossPos <= crossEnd(s) + bandPad);
  if (onBand.length) {
    onBand.sort((a, b) => mainStart(a) - mainStart(b));
    // Inter-span gap check.
    for (let i = 0; i < onBand.length - 1; i++) {
      const leftSpan = onBand[i];
      const rightSpan = onBand[i + 1];
      const gapStart = mainEnd(leftSpan);
      const gapEnd = mainStart(rightSpan);
      if (gapStart < mainPos && mainPos < gapEnd) {
        const distLeft = mainPos - gapStart;
        const distRight = gapEnd - mainPos;
        if (isAnchor) {
          const pickRight = distRight < distLeft;
          const dist = pickRight ? distRight : distLeft;
          if (dist > MARGIN_SNAP_PX) {
            return null;
          }
          return { span: pickRight ? rightSpan : leftSpan, mode: pickRight ? "start" : "end" };
        }
        // During drag, keep focus at the end of the left span until the pointer actually enters the next span,
        // unless this is a wide multi-column gutter where the closer column wins.
        if (gapEnd - gapStart > gutterThreshold && distRight < distLeft) {
          return { span: rightSpan, mode: "start" };
        }
        return { span: leftSpan, mode: "end" };
      }
    }
    // Outside the outer ends of the line.
    const first = onBand[0];
    const last = onBand.at(-1);
    const leftOfLine = mainPos <= mainStart(first);
    const span = leftOfLine ? first : last;
    const dist = leftOfLine ? mainStart(first) - mainPos : mainPos - mainEnd(last);
    if (isAnchor && dist > MARGIN_SNAP_PX) {
      return null;
    }
    return { span, mode: leftOfLine ? "start" : "end" };
  }

  // 3. Empty vertical space between lines/paragraphs (or top/bottom margins).
  if (isAnchor) {
    return null;
  }

  // Compare drag direction against anchor: dragging down (or same Y) snaps to end of line above; up snaps to start of line below.
  const draggingDown = anchorPageDelta > 0 || (anchorPageDelta === 0 && crossPos >= anchorCross);
  const lineCrossStart = (line) => (isVertical ? line.left : line.top);
  const lineCrossEnd = (line) => (isVertical ? line.right : line.bottom);

  const pickClosestOnLine = (line, mode) => {
    let best = line.spans[0];
    let bestDist = Infinity;
    for (const s of line.spans) {
      const d = mainPos < mainStart(s) ? mainStart(s) - mainPos : mainPos > mainEnd(s) ? mainPos - mainEnd(s) : 0;
      if (d < bestDist) {
        bestDist = d;
        best = s;
      }
    }
    return { span: best, mode };
  };

  if (draggingDown) {
    const above = lines.filter((line) => lineCrossEnd(line) < crossPos);
    if (above.length) {
      const nearestLine = above.reduce((a, b) => (lineCrossEnd(b) > lineCrossEnd(a) ? b : a));
      return pickClosestOnLine(nearestLine, "end");
    }
    return { span: lines[0].spans[0], mode: "start" };
  }
  const below = lines.filter((line) => lineCrossStart(line) > crossPos);
  if (below.length) {
    const nearestLine = below.reduce((a, b) => (lineCrossStart(b) < lineCrossStart(a) ? b : a));
    return pickClosestOnLine(nearestLine, "start");
  }
  return { span: lines.at(-1).spans.at(-1), mode: "end" };
}

/**
 * Resolve a UTF-16 offset `0..len` within a text run given its per-character rects and a pointer point.
 * `measureChar(start, end)` returns a DOMRect-like `{ left, top, right, bottom, width, height }`.
 * Uses a 0.55 advance threshold along the text's primary axis so the selection does not overshoot right.
 */
export function findCharOffsetInRects(text, coordX, coordY, measureChar, threshold = CHAR_ADVANCE_RATIO) {
  const len = text.length;
  if (len === 0) {
    return 0;
  }
  const isHighSurrogate = (i) => {
    const code = text.charCodeAt(i);
    return code >= 0xd800 && code <= 0xdbff;
  };
  const isLowSurrogate = (i) => {
    const code = text.charCodeAt(i);
    return code >= 0xdc00 && code <= 0xdfff;
  };
  const charEnd = (i) => (isHighSurrogate(i) && i + 1 < len && isLowSurrogate(i + 1) ? i + 2 : i + 1);
  const snapOffLow = (offset) => (offset > 0 && offset < len && isLowSurrogate(offset) ? offset - 1 : offset);

  const firstEnd = charEnd(0);
  const lastStart = len >= 2 && isLowSurrogate(len - 1) && isHighSurrogate(len - 2) ? len - 2 : len - 1;
  const firstRect = measureChar(0, firstEnd);
  const lastRect = firstEnd >= len ? firstRect : measureChar(lastStart, len);

  const midX = (r) => (r.left + r.right) / 2;
  const midY = (r) => (r.top + r.bottom) / 2;
  const primary = Math.abs(midY(lastRect) - midY(firstRect)) > Math.abs(midX(lastRect) - midX(firstRect)) ? "y" : "x";
  const forward = primary === "x" ? midX(lastRect) >= midX(firstRect) : midY(lastRect) >= midY(firstRect);
  const coord = primary === "x" ? coordX : coordY;
  const rectStart = (r) => (primary === "x" ? r.left : r.top);
  const rectEnd = (r) => (primary === "x" ? r.right : r.bottom);

  let lo = 0;
  let hi = len;
  while (lo < hi) {
    let mid = (lo + hi) >> 1;
    mid = snapOffLow(mid);
    const end = charEnd(mid);
    const r = measureChar(mid, end);
    const loEdge = rectStart(r);
    const hiEdge = rectEnd(r);
    const split = forward ? loEdge + (hiEdge - loEdge) * threshold : hiEdge - (hiEdge - loEdge) * threshold;
    const past = forward ? coord >= split : coord <= split;
    if (past) {
      lo = end;
    } else {
      hi = mid;
    }
  }
  return snapOffLow(Math.max(0, Math.min(len, lo)));
}

/**
 * Given a visual line's ordered spans and a target span, return the contiguous `[firstIdx, lastIdx]`
 * cluster belonging to the same column (splitting at gaps > `3 * medianHeight`).
 */
export function findColumnLineSpanRange(lineSpans, targetSpan, medianHeight, isVertical = false) {
  const idx = lineSpans.indexOf(targetSpan);
  if (idx < 0) {
    return [0, lineSpans.length - 1];
  }
  const gutter = 3 * medianHeight;
  const mainStart = (s) => (isVertical ? s.top : s.left);
  const mainEnd = (s) => (isVertical ? s.bottom : s.right);
  let first = idx;
  while (first > 0 && mainStart(lineSpans[first]) - mainEnd(lineSpans[first - 1]) <= gutter) {
    first--;
  }
  let last = idx;
  while (last < lineSpans.length - 1 && mainStart(lineSpans[last + 1]) - mainEnd(lineSpans[last]) <= gutter) {
    last++;
  }
  return [first, last];
}

/**
 * Compute word bounds across contiguous spans on the same visual line (joining kerning/ligature splits).
 * `getText(span)` returns the span's text string. Returns `{ start: { span, offset }, end: { span, offset } }`.
 */
export function findWordBoundsInLine(lineSpans, targetSpan, offset, isVertical = false, getText = (s) => s.node.textContent) {
  const idx = lineSpans.indexOf(targetSpan);
  if (idx < 0) {
    return { start: { span: targetSpan, offset: 0 }, end: { span: targetSpan, offset: targetSpan.len } };
  }
  const mainStart = (s) => (isVertical ? s.top : s.left);
  const mainEnd = (s) => (isVertical ? s.bottom : s.right);
  const size = (s) => (isVertical ? s.width : s.height);
  const joinGap = Math.max(2, size(targetSpan) * 0.25);

  let first = idx;
  while (first > 0 && mainStart(lineSpans[first]) - mainEnd(lineSpans[first - 1]) < joinGap) {
    first--;
  }
  let last = idx;
  while (last < lineSpans.length - 1 && mainStart(lineSpans[last + 1]) - mainEnd(lineSpans[last]) < joinGap) {
    last++;
  }

  const cluster = lineSpans.slice(first, last + 1);
  let combined = "";
  const offsets = [];
  let targetPos = 0;
  for (const s of cluster) {
    const text = getText(s);
    const start = combined.length;
    if (s === targetSpan) {
      targetPos = start + Math.max(0, Math.min(text.length, offset));
    }
    offsets.push({ span: s, start, end: start + text.length });
    combined += text;
  }

  const mapBack = (pos) => {
    const clamped = Math.max(0, Math.min(combined.length, pos));
    for (const entry of offsets) {
      if (clamped <= entry.end) {
        return { span: entry.span, offset: clamped - entry.start };
      }
    }
    const tail = offsets.at(-1);
    return { span: tail.span, offset: tail.end - tail.start };
  };

  if (!combined.length) {
    return { start: { span: targetSpan, offset: 0 }, end: { span: targetSpan, offset: 0 } };
  }

  if (wordSegmenter) {
    const segments = [...wordSegmenter.segment(combined)];
    let picked = segments.find((seg) => targetPos >= seg.index && targetPos < seg.index + seg.segment.length);
    if (!picked) {
      picked = segments.at(-1);
    }
    if (picked) {
      return { start: mapBack(picked.index), end: mapBack(picked.index + picked.segment.length) };
    }
  }

  // Fallback when Intl.Segmenter is unavailable.
  const isWordChar = (ch) => /[\p{L}\p{N}_]/u.test(ch);
  const probe = Math.min(combined.length - 1, targetPos);
  const wantWord = isWordChar(combined[probe]);
  let segStart = probe;
  while (segStart > 0 && isWordChar(combined[segStart - 1]) === wantWord) {
    segStart--;
  }
  let segEnd = probe + 1;
  while (segEnd < combined.length && isWordChar(combined[segEnd]) === wantWord) {
    segEnd++;
  }
  return { start: mapBack(segStart), end: mapBack(segEnd) };
}

// --- DOM indexing & caret resolution ----------------------------------------------------

function getPageIndex(session, textLayer) {
  const cached = session.pageCache.get(textLayer);
  if (cached) {
    return cached;
  }
  const layerRect = textLayer.getBoundingClientRect();
  const range = measureRange();
  const spans = [];
  let domIndex = 0;
  const walker = document.createTreeWalker(textLayer, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (!node.length) {
        return NodeFilter.FILTER_REJECT;
      }
      if (node.parentElement?.closest('.endOfContent, span[role="img"]')) {
        return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    range.selectNodeContents(node);
    const r = range.getBoundingClientRect();
    if (r.width <= 0.1 && r.height <= 0.1) {
      continue;
    }
    const left = r.left - layerRect.left;
    const top = r.top - layerRect.top;
    const right = r.right - layerRect.left;
    const bottom = r.bottom - layerRect.top;
    spans.push({
      node,
      len: node.length,
      left,
      top,
      right,
      bottom,
      width: r.width,
      height: r.height,
      midX: (left + right) / 2,
      midY: (top + bottom) / 2,
      domIndex: domIndex++,
    });
  }
  const isVertical = detectVerticalPage(spans);
  const crossSizes = spans.map((s) => (isVertical ? s.width : s.height));
  const medianHeight = computeMedian(crossSizes, 14);
  const padY = Math.min(8, medianHeight * 0.35);
  const lines = buildLines(spans, isVertical);
  const spanLine = new Map();
  for (const line of lines) {
    for (const s of line.spans) {
      spanLine.set(s, line);
    }
  }
  const index = { spans, lines, spanLine, medianHeight, padY, isVertical };
  session.pageCache.set(textLayer, index);
  return index;
}

function pageAtClientPoint(clientX, clientY) {
  const pages = document.querySelectorAll(".pdfViewer .page");
  let nearest = null;
  let nearestDist = Infinity;
  for (const pageEl of pages) {
    const textLayer = pageEl.querySelector(".textLayer");
    if (!textLayer?.firstChild) {
      continue;
    }
    const r = pageEl.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) {
      continue;
    }
    if (clientX >= r.left && clientX <= r.right && clientY >= r.top && clientY <= r.bottom) {
      return { pageEl, textLayer };
    }
    const dx = Math.max(r.left - clientX, 0, clientX - r.right);
    const dy = Math.max(r.top - clientY, 0, clientY - r.bottom);
    const dist = Math.hypot(dx, dy);
    if (dist < nearestDist) {
      nearestDist = dist;
      nearest = { pageEl, textLayer };
    }
  }
  return nearest;
}

function spanForward(span) {
  if (span.forward !== undefined) {
    return span.forward;
  }
  const text = span.node.textContent;
  const len = text.length;
  if (len <= 1) {
    span.forward = true;
    return true;
  }
  const range = measureRange();
  const isHigh = (i) => text.charCodeAt(i) >= 0xd800 && text.charCodeAt(i) <= 0xdbff;
  const isLow = (i) => text.charCodeAt(i) >= 0xdc00 && text.charCodeAt(i) <= 0xdfff;
  const firstEnd = isHigh(0) && 1 < len && isLow(1) ? 2 : 1;
  if (firstEnd >= len) {
    span.forward = true;
    return true;
  }
  const lastStart = len >= 2 && isLow(len - 1) && isHigh(len - 2) ? len - 2 : len - 1;
  range.setStart(span.node, 0);
  range.setEnd(span.node, firstEnd);
  const first = range.getBoundingClientRect();
  range.setStart(span.node, lastStart);
  range.setEnd(span.node, len);
  const last = range.getBoundingClientRect();
  const fmx = (first.left + first.right) / 2;
  const fmy = (first.top + first.bottom) / 2;
  const lmx = (last.left + last.right) / 2;
  const lmy = (last.top + last.bottom) / 2;
  const primary = Math.abs(lmy - fmy) > Math.abs(lmx - fmx) ? "y" : "x";
  span.forward = primary === "x" ? lmx >= fmx : lmy >= fmy;
  return span.forward;
}

function edgeOffset(span, side) {
  const forward = spanForward(span);
  if (side === "start") {
    return forward ? 0 : span.len;
  }
  return forward ? span.len : 0;
}

function offsetInSpan(span, clientX, clientY) {
  const range = measureRange();
  return findCharOffsetInRects(span.node.textContent, clientX, clientY, (start, end) => {
    range.setStart(span.node, start);
    range.setEnd(span.node, end);
    return range.getBoundingClientRect();
  });
}

function caretAtPoint(session, clientX, clientY, { isAnchor = false, anchor = null } = {}) {
  const pageHit = pageAtClientPoint(clientX, clientY);
  if (!pageHit) {
    return null;
  }
  const { pageEl, textLayer } = pageHit;
  const layerRect = textLayer.getBoundingClientRect();
  const px = clientX - layerRect.left;
  const py = clientY - layerRect.top;
  const index = getPageIndex(session, textLayer);
  if (!index.spans.length) {
    return null;
  }
  const pageNumber = Number(pageEl.dataset.pageNumber) || 0;
  const anchorPageDelta = anchor ? pageNumber - (anchor.pageNumber ?? pageNumber) : 0;
  const anchorCross = anchor ? (index.isVertical ? (anchor.pageX ?? px) : (anchor.pageY ?? py)) : (index.isVertical ? px : py);

  const picked = pickSpanForPoint(index, px, py, { isAnchor, anchorPageDelta, anchorCross });
  if (!picked) {
    return null;
  }
  const { span, mode } = picked;
  const offset = mode === "inside" ? offsetInSpan(span, clientX, clientY) : edgeOffset(span, mode);
  return { pageEl, textLayer, index, pageNumber, span, node: span.node, offset, pageX: px, pageY: py };
}

function wordUnitAt(caret) {
  const line = caret.index.spanLine.get(caret.span);
  if (!line) {
    return { start: { node: caret.node, offset: 0 }, end: { node: caret.node, offset: caret.span.len } };
  }
  const bounds = findWordBoundsInLine(line.spans, caret.span, caret.offset, caret.index.isVertical);
  return {
    start: { node: bounds.start.span.node, offset: bounds.start.offset },
    end: { node: bounds.end.span.node, offset: bounds.end.offset },
  };
}

function lineUnitAt(caret) {
  const line = caret.index.spanLine.get(caret.span);
  if (!line) {
    return { start: { node: caret.node, offset: 0 }, end: { node: caret.node, offset: caret.span.len } };
  }
  const [first, last] = findColumnLineSpanRange(line.spans, caret.span, caret.index.medianHeight, caret.index.isVertical);
  const firstSpan = line.spans[first];
  const lastSpan = line.spans[last];
  return {
    start: { node: firstSpan.node, offset: 0 },
    end: { node: lastSpan.node, offset: lastSpan.len },
  };
}

function unitFor(session, caret) {
  return session.clickCount === 3 ? lineUnitAt(caret) : wordUnitAt(caret);
}

function compareCaret(a, b) {
  if (a.node === b.node) {
    return a.offset - b.offset;
  }
  const pos = a.node.compareDocumentPosition(b.node);
  return pos & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
}

function setDomSelection(session, anchorNode, anchorOffset, focusNode, focusOffset) {
  const prev = session.lastSelection;
  if (prev && prev.anchorNode === anchorNode && prev.anchorOffset === anchorOffset && prev.focusNode === focusNode && prev.focusOffset === focusOffset) {
    return;
  }
  const sel = getSelection();
  if (!sel) {
    return;
  }
  sel.setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset);
  session.lastSelection = { anchorNode, anchorOffset, focusNode, focusOffset };
}

function applyPoint(session, clientX, clientY) {
  if (!session.anchor) {
    const anchor = caretAtPoint(session, clientX, clientY, { isAnchor: true });
    if (!anchor) {
      return;
    }
    session.anchor = anchor;
    if (session.clickCount >= 2) {
      session.anchorUnit = unitFor(session, anchor);
      setDomSelection(session, session.anchorUnit.start.node, session.anchorUnit.start.offset, session.anchorUnit.end.node, session.anchorUnit.end.offset);
      session.active = true;
    }
    return;
  }

  const focus = caretAtPoint(session, clientX, clientY, { isAnchor: false, anchor: session.anchor });
  if (!focus) {
    return;
  }

  if (session.clickCount >= 2 && session.anchorUnit) {
    const focusUnit = unitFor(session, focus);
    const forward = compareCaret(session.anchorUnit.start, focusUnit.start) <= 0;
    const start = forward ? session.anchorUnit.start : focusUnit.start;
    const end = forward ? focusUnit.end : session.anchorUnit.end;
    setDomSelection(session, start.node, start.offset, end.node, end.offset);
    session.active = true;
    return;
  }

  if (session.anchor.node === focus.node && session.anchor.offset === focus.offset) {
    if (session.active) {
      setDomSelection(session, focus.node, focus.offset, focus.node, focus.offset);
    }
    return;
  }

  setDomSelection(session, session.anchor.node, session.anchor.offset, focus.node, focus.offset);
  session.active = true;
}

// --- Edge auto-scroll -------------------------------------------------------------------

function scrollDelta(pos, min, max) {
  if (pos < min + AUTO_SCROLL_EDGE_PX) {
    const t = Math.min(1, (min + AUTO_SCROLL_EDGE_PX - pos) / AUTO_SCROLL_EDGE_PX);
    return -(AUTO_SCROLL_MIN_STEP + t * (AUTO_SCROLL_MAX_STEP - AUTO_SCROLL_MIN_STEP));
  }
  if (pos > max - AUTO_SCROLL_EDGE_PX) {
    const t = Math.min(1, (pos - (max - AUTO_SCROLL_EDGE_PX)) / AUTO_SCROLL_EDGE_PX);
    return AUTO_SCROLL_MIN_STEP + t * (AUTO_SCROLL_MAX_STEP - AUTO_SCROLL_MIN_STEP);
  }
  return 0;
}

function updateAutoScroll(session) {
  const { scroller, lastPoint } = session;
  if (!scroller || !lastPoint || session.autoScrollRaf) {
    return;
  }
  const check = () => {
    session.autoScrollRaf = 0;
    if (session.finished || !session.lastPoint) {
      return;
    }
    const r = scroller.getBoundingClientRect();
    const dy = scrollDelta(session.lastPoint.y, r.top, r.bottom);
    const dx = scroller.scrollWidth > scroller.clientWidth + 1 ? scrollDelta(session.lastPoint.x, r.left, r.right) : 0;
    if (!dx && !dy) {
      return;
    }
    const prevTop = scroller.scrollTop;
    const prevLeft = scroller.scrollLeft;
    if (dy) {
      scroller.scrollTop += dy;
    }
    if (dx) {
      scroller.scrollLeft += dx;
    }
    if (scroller.scrollTop !== prevTop || scroller.scrollLeft !== prevLeft) {
      applyPoint(session, session.lastPoint.x, session.lastPoint.y);
      session.autoScrollRaf = requestAnimationFrame(check);
    }
  };
  const r = scroller.getBoundingClientRect();
  const dy = scrollDelta(lastPoint.y, r.top, r.bottom);
  const dx = scroller.scrollWidth > scroller.clientWidth + 1 ? scrollDelta(lastPoint.x, r.left, r.right) : 0;
  if (dx || dy) {
    session.autoScrollRaf = requestAnimationFrame(check);
  }
}

// --- Public session API -----------------------------------------------------------------

export function createSelectionSession({ startX, startY, clickCount = 1, shiftKey = false, isMarkupTool = false, scroller = null }) {
  const session = {
    clickCount,
    shiftKey,
    isMarkupTool,
    scroller,
    pageCache: new Map(),
    anchor: null,
    anchorUnit: null,
    lastSelection: null,
    lastPoint: { x: startX, y: startY },
    active: false,
    moved: false,
    finished: false,
    rafId: 0,
    autoScrollRaf: 0,
  };

  if (shiftKey) {
    const sel = getSelection();
    const anchorNode = sel?.anchorNode;
    const inTextLayer = anchorNode && (anchorNode.nodeType === Node.TEXT_NODE ? anchorNode.parentElement : anchorNode)?.closest?.(".textLayer");
    if (inTextLayer && sel) {
      const pageEl = inTextLayer.closest(".page");
      const layerRect = inTextLayer.getBoundingClientRect();
      const range = measureRange();
      let pageX = startX - layerRect.left;
      let pageY = startY - layerRect.top;
      try {
        range.setStart(anchorNode, sel.anchorOffset);
        range.setEnd(anchorNode, sel.anchorOffset);
        const r = range.getBoundingClientRect();
        if (r.width || r.height || r.left || r.top) {
          pageX = r.left - layerRect.left;
          pageY = r.top - layerRect.top;
        }
      } catch {
        // Keep pointer-based fallback coordinates if the range cannot be placed.
      }
      session.clickCount = 1;
      session.anchor = { node: anchorNode, offset: sel.anchorOffset, pageNumber: Number(pageEl?.dataset.pageNumber) || 0, pageX, pageY };
      session.active = true;
      applyPoint(session, startX, startY);
      return session;
    }
  }

  if (clickCount === 2 || clickCount === 3) {
    const anchor = caretAtPoint(session, startX, startY, { isAnchor: true });
    if (anchor) {
      session.anchor = anchor;
      session.anchorUnit = unitFor(session, anchor);
      setDomSelection(session, session.anchorUnit.start.node, session.anchorUnit.start.offset, session.anchorUnit.end.node, session.anchorUnit.end.offset);
      session.active = true;
    }
    return session;
  }

  getSelection()?.removeAllRanges();
  session.anchor = caretAtPoint(session, startX, startY, { isAnchor: true });
  return session;
}

export function updateTextSelection(session, clientX, clientY) {
  if (!session || session.finished) {
    return;
  }
  session.lastPoint = { x: clientX, y: clientY };
  session.moved = true;
  if (!session.rafId) {
    session.rafId = requestAnimationFrame(() => {
      session.rafId = 0;
      if (!session.finished && session.lastPoint) {
        applyPoint(session, session.lastPoint.x, session.lastPoint.y);
      }
    });
  }
  updateAutoScroll(session);
}

export function finishTextSelection(session, clientX, clientY) {
  if (!session || session.finished) {
    return false;
  }
  session.finished = true;
  if (session.rafId) {
    cancelAnimationFrame(session.rafId);
    session.rafId = 0;
  }
  if (session.autoScrollRaf) {
    cancelAnimationFrame(session.autoScrollRaf);
    session.autoScrollRaf = 0;
  }
  if (session.moved) {
    applyPoint(session, clientX, clientY);
  }
  session.pageCache.clear();
  return Boolean(session.active && !getSelection()?.isCollapsed);
}

export function cancelTextSelection(session) {
  if (!session || session.finished) {
    return;
  }
  session.finished = true;
  if (session.rafId) {
    cancelAnimationFrame(session.rafId);
    session.rafId = 0;
  }
  if (session.autoScrollRaf) {
    cancelAnimationFrame(session.autoScrollRaf);
    session.autoScrollRaf = 0;
  }
  session.pageCache.clear();
}
