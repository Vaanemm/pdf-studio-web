/**
 * Coordinate math with no DOM access. On-page positions are fractions (0..1) of the page box of a
 * scale-1 pdf.js viewport (rotation included); they do not change with zoom, so overlays need no redraw.
 */

/** Three decimals, the precision stored in the model. */
export const roundPt = (n) => Math.round(n * 1000) / 1000;

export function toFrac(viewport, x, y) {
  const [vx, vy] = viewport.convertToViewportPoint(x, y);
  return [vx / viewport.width, vy / viewport.height];
}

export const fromFrac = (viewport, fx, fy) => viewport.convertToPdfPoint(fx * viewport.width, fy * viewport.height);

/** The `[x1, y1, x2, y2]` box around a flat `x, y, x, y, ...` list. */
export function bbox(points) {
  const xs = points.filter((_, i) => i % 2 === 0);
  const ys = points.filter((_, i) => i % 2 === 1);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

export const inflate = ([x1, y1, x2, y2], d) => [x1 - d, y1 - d, x2 + d, y2 + d];
export const contains = (x, y, [x1, y1, x2, y2]) => x >= x1 && x <= x2 && y >= y1 && y <= y2;

/** Every point that shapes an annotation, as one flat list. */
export function outlinePoints(a) {
  if (a.quads?.length) {
    return a.quads;
  }
  if (a.ink?.length) {
    return a.ink.flat();
  }
  if (a.line) {
    return a.curve?.length === 2
      ? quadraticExtremaPoints(a.line[0], a.line[1], a.curve[0], a.curve[1], a.line[2], a.line[3])
      : a.line;
  }
  return a.rect;
}

/** Combine a text selection's client rects into one box per run of text on a line; slivers are dropped. */
export function mergeLines(rects, gap = 3) {
  const boxes = rects
    .filter((r) => r.width > 0.5 && r.height > 0.5)
    .map((r) => ({ left: r.left, top: r.top, right: r.left + r.width, bottom: r.top + r.height }))
    .sort((a, b) => a.top - b.top || a.left - b.left);
  const runs = [];
  for (const box of boxes) {
    const run = runs.find((candidate) => onSameLine(candidate, box, gap));
    if (run) {
      Object.assign(run, { left: Math.min(run.left, box.left), right: Math.max(run.right, box.right), top: Math.min(run.top, box.top), bottom: Math.max(run.bottom, box.bottom) });
    } else {
      runs.push({ ...box });
    }
  }
  return runs;
}

/** `box` continues `run` when they share at least half the shorter height and are no more than `gap` apart sideways. */
function onSameLine(run, box, gap) {
  const overlap = Math.min(run.bottom, box.bottom) - Math.max(run.top, box.top);
  return overlap >= Math.min(run.bottom - run.top, box.bottom - box.top) * 0.5 && box.left <= run.right + gap && box.right >= run.left - gap;
}

/** On-screen line boxes as QuadPoints in Acrobat's TL, TR, BL, BR order, squared up in PDF space so on a rotated page they still run along the text. */
export function toQuads(lines, box, viewport) {
  const toPdf = (x, y) => fromFrac(viewport, (x - box.left) / box.width, (y - box.top) / box.height);
  return lines.flatMap((line) => {
    const corners = [...toPdf(line.left, line.top), ...toPdf(line.right, line.top), ...toPdf(line.left, line.bottom), ...toPdf(line.right, line.bottom)];
    const [x1, y1, x2, y2] = bbox(corners).map(roundPt);
    return [x1, y2, x2, y2, x1, y1, x2, y1];
  });
}

/** Shortest distance from point P to segment AB (a zero-length segment acts as point A). */
export function segmentDistance(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const t = dx || dy ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy))) : 0;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

/** Distance to the closest segment of a flat `[x, y, ...]` polyline (a single point counts as one). */
export function polylineDistance(px, py, points) {
  let nearest = Infinity;
  for (let i = 0; i + 1 < points.length; i += 2) {
    const next = i + 2 < points.length ? i + 2 : i;
    nearest = Math.min(nearest, segmentDistance(px, py, points[i], points[i + 1], points[next], points[next + 1]));
  }
  return nearest;
}

/** Whether the point falls in the bounding box of any quad, grown by `tolerance`. */
export function inQuads(x, y, quads, tolerance = 0) {
  for (let i = 0; i + 8 <= quads.length; i += 8) {
    if (contains(x, y, inflate(bbox(quads.slice(i, i + 8)), tolerance))) {
      return true;
    }
  }
  return false;
}

/** The geometry patch for `a` with every point run through `transform(x, y)`; a sticky note only moves, keeping its icon size. */
export function mapPoints(a, transform) {
  const mapFlat = (flat) => {
    const out = [];
    for (let i = 0; i + 1 < flat.length; i += 2) {
      out.push(...transform(flat[i], flat[i + 1]).map(roundPt));
    }
    return out;
  };
  if (a.kind === "note") {
    const [x, y] = transform(a.rect[0], a.rect[3]);
    const [w, h] = [a.rect[2] - a.rect[0], a.rect[3] - a.rect[1]];
    return { rect: [x, y - h, x + w, y].map(roundPt) };
  }
  if (a.ink) {
    const ink = a.ink.map(mapFlat);
    return { ink, rect: bbox(ink.flat()) };
  }
  if (a.line) {
    const points = mapFlat(a.line);
    if (a.curve?.length === 2) {
      const curve = mapFlat(a.curve);
      return { line: points, curve, rect: bbox(quadraticExtremaPoints(points[0], points[1], curve[0], curve[1], points[2], points[3])) };
    }
    return { line: points, rect: bbox(points) };
  }
  if (a.quads) {
    const points = mapFlat(a.quads);
    return { quads: points, rect: bbox(points) };
  }
  return { rect: bbox(mapFlat(a.rect)) };
}

export const moveBy = (a, dx, dy) => mapPoints(a, (x, y) => [x + dx, y + dy]);

/** Stretch an annotation's geometry so that box `from` lands on box `to`. */
export function fitBox(a, from, to) {
  const sx = (to[2] - to[0]) / (from[2] - from[0] || 1);
  const sy = (to[3] - to[1]) / (from[3] - from[1] || 1);
  return mapPoints(a, (x, y) => [to[0] + (x - from[0]) * sx, to[1] + (y - from[1]) * sy]);
}

// --- Shapes ------------------------------------------------------------------------

/** Highlight corner radius and overhang past each end, as fractions of the line height (src/pdf/kinds.ts draws the same shape). */
const ROUNDING = 0.22;
const OVERHANG = 0.08;
const KAPPA = 0.5523;

const towards = (from, to, distance) => {
  const length = Math.hypot(to[0] - from[0], to[1] - from[1]) || 1;
  return [from[0] + ((to[0] - from[0]) / length) * distance, from[1] + ((to[1] - from[1]) / length) * distance];
};
const lerpPoint = (p, q, t) => [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t];

/**
 * A highlight quad as a closed outline with rounded corners, reaching a little past both ends so the
 * rounding never clips a letter: `[["M", p], ["C", c1, c2, p], ["L", p], ...]` in the quad's coordinates.
 */
export function roundedQuad(tl, tr, br, bl) {
  const height = Math.hypot(tl[0] - bl[0], tl[1] - bl[1]);
  const overhang = height * OVERHANG;
  const corners = [towards(tl, tr, -overhang), towards(tr, tl, -overhang), towards(br, bl, -overhang), towards(bl, br, -overhang)];
  const radius = Math.min(height * ROUNDING, Math.hypot(corners[1][0] - corners[0][0], corners[1][1] - corners[0][1]) / 2);
  return corners.flatMap((corner, i) => {
    const start = towards(corner, corners[(i + 3) % 4], radius);
    const end = towards(corner, corners[(i + 1) % 4], radius);
    return [[i ? "L" : "M", start], ["C", lerpPoint(start, corner, KAPPA), lerpPoint(end, corner, KAPPA), end]];
  });
}

/** Points along a cubic Bezier curve, `steps` segments (the first point included). */
function cubic(p0, p1, p2, p3, steps = 8) {
  return Array.from({ length: steps + 1 }, (_, i) => {
    const t = i / steps;
    const u = 1 - t;
    return [0, 1].map((k) => u * u * u * p0[k] + 3 * u * u * t * p1[k] + 3 * u * t * t * p2[k] + t * t * t * p3[k]);
  });
}

/** A square of side 2 around the origin with rounded corners, as one closed stroke. */
function roundedSquare(corner = 0.3) {
  const edge = 1 - corner;
  const arcs = [[edge, edge, 0], [-edge, edge, 90], [-edge, -edge, 180], [edge, -edge, 270]].flatMap(([cx, cy, from]) =>
    Array.from({ length: 4 }, (_, i) => {
      const angle = ((from + (i * 90) / 3) * Math.PI) / 180;
      return [cx + corner * Math.cos(angle), cy + corner * Math.sin(angle)];
    }),
  );
  return [...arcs, arcs[0]];
}

const scaled = (points, k) => points.map(([x, y]) => [x * k, y * k]);

/** Fill & Sign shapes per tool and style, on a square of side 2 around the origin (y up); "dot" is drawn as a circle instead. */
const MARK_SHAPES = {
  check: {
    swoosh: () => [[...cubic([-0.82, 0.02], [-0.64, -0.1], [-0.44, -0.34], [-0.3, -0.62], 4), ...cubic([-0.3, -0.62], [0, -0.02], [0.4, 0.5], [0.88, 0.78]).slice(1)]],
    classic: () => [[[-1, 0], [-1 / 3, -0.7], [1, 0.8]]],
    boxed: () => [roundedSquare(), scaled(MARK_SHAPES.check.swoosh()[0], 0.6)],
  },
  cross: {
    swoosh: () => [cubic([-0.74, 0.84], [-0.5, 0.2], [0.3, -0.12], [0.82, -0.8]), cubic([0.8, 0.8], [0.52, 0.22], [-0.24, -0.06], [-0.8, -0.76])],
    classic: () => [[[-1, 1], [1, -1]], [[-1, -1], [1, 1]]],
    boxed: () => [roundedSquare(), ...MARK_SHAPES.cross.classic().map((stroke) => scaled(stroke, 0.5))],
  },
};
export const MARK_STYLES = {
  check: Object.keys(MARK_SHAPES.check),
  cross: Object.keys(MARK_SHAPES.cross),
  dot: ["solid", "ring"],
  arrow: ["straight", "arched"],
};

// --- Quadratic Bézier helpers (arched arrows) ----------------------------------------

/** Flat list of endpoints plus any X/Y extrema along a quadratic Bézier, for a tight bounding box. */
export function quadraticExtremaPoints(x1, y1, cx, cy, x2, y2) {
  const pts = [x1, y1, x2, y2];
  const pushAt = (t) => {
    const u = 1 - t;
    pts.push(u * u * x1 + 2 * u * t * cx + t * t * x2, u * u * y1 + 2 * u * t * cy + t * t * y2);
  };
  const dx = x1 - 2 * cx + x2;
  if (Math.abs(dx) > 1e-6) {
    const tx = (x1 - cx) / dx;
    if (tx > 0 && tx < 1) {
      pushAt(tx);
    }
  }
  const dy = y1 - 2 * cy + y2;
  if (Math.abs(dy) > 1e-6) {
    const ty = (y1 - cy) / dy;
    if (ty > 0 && ty < 1) {
      pushAt(ty);
    }
  }
  return pts;
}

/** Point on an arrow's shaft at parameter t = 0.5 (used for the curve drag handle). */
export function arrowMidpoint(a) {
  const [x1, y1, x2, y2] = a.line;
  if (a.curve?.length === 2) {
    return [0.25 * x1 + 0.5 * a.curve[0] + 0.25 * x2, 0.25 * y1 + 0.5 * a.curve[1] + 0.25 * y2];
  }
  return [(x1 + x2) / 2, (y1 + y2) / 2];
}

/** Quadratic Bézier control point that makes the curve pass through (mx, my) at t = 0.5. */
export function curveFromMidpoint(line, mx, my) {
  return [roundPt(2 * mx - 0.5 * (line[0] + line[2])), roundPt(2 * my - 0.5 * (line[1] + line[3]))];
}

/** Approximate shortest distance from point P to a quadratic Bézier curve. */
export function quadraticDistance(px, py, x1, y1, cx, cy, x2, y2, steps = 24) {
  let nearest = Infinity;
  let ax = x1;
  let ay = y1;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const u = 1 - t;
    const bx = u * u * x1 + 2 * u * t * cx + t * t * x2;
    const by = u * u * y1 + 2 * u * t * cy + t * t * y2;
    nearest = Math.min(nearest, segmentDistance(px, py, ax, ay, bx, by));
    ax = bx;
    ay = by;
  }
  return nearest;
}

/** Default arch control point that bows visually UP (or RIGHT for near-vertical arrows). */
export function defaultArchControl(x1, y1, x2, y2, { viewport, flip = false, ratio = 0.22 } = {}) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy);
  if (len < 3) {
    return null;
  }
  const n1 = [-dy / len, dx / len];
  const n2 = [dy / len, -dx / len];
  let vx;
  let vy;
  if (viewport) {
    const mx = (x1 + x2) / 2;
    const my = (y1 + y2) / 2;
    const vm = viewport.convertToViewportPoint(mx, my);
    const vn = viewport.convertToViewportPoint(mx + n1[0], my + n1[1]);
    vx = vn[0] - vm[0];
    vy = vn[1] - vm[1];
  } else {
    vx = n1[0];
    vy = -n1[1];
  }
  let n = Math.abs(vy) >= 0.05 ? (vy < 0 ? n1 : n2) : (vx >= 0 ? n1 : n2);
  if (flip) {
    n = [-n[0], -n[1]];
  }
  const h = ratio * len;
  return [roundPt((x1 + x2) / 2 + n[0] * 2 * h), roundPt((y1 + y2) / 2 + n[1] * 2 * h)];
}

/** Fit a quadratic Bézier control point to a dragged pointer path with fixed endpoints; null if nearly straight. */
export function fitArcControl(flatPoints, x1, y1, x2, y2) {
  const L = Math.hypot(x2 - x1, y2 - y1);
  if (L < 8 || !flatPoints || flatPoints.length < 6) {
    return null;
  }
  const pts = [];
  const cum = [0];
  let maxDev = 0;
  for (let i = 0; i + 1 < flatPoints.length; i += 2) {
    const x = flatPoints[i];
    const y = flatPoints[i + 1];
    if (pts.length) {
      const prev = pts.at(-1);
      cum.push(cum.at(-1) + Math.hypot(x - prev[0], y - prev[1]));
    }
    pts.push([x, y]);
    maxDev = Math.max(maxDev, segmentDistance(x, y, x1, y1, x2, y2));
  }
  const S = cum.at(-1);
  if (S < 1e-3 || maxDev < Math.max(8, 0.07 * L)) {
    return null;
  }
  let sumW2 = 0;
  let sumWRx = 0;
  let sumWRy = 0;
  for (let i = 0; i < pts.length; i++) {
    const t = cum[i] / S;
    const u = 1 - t;
    const w = 2 * u * t;
    const rx = pts[i][0] - u * u * x1 - t * t * x2;
    const ry = pts[i][1] - u * u * y1 - t * t * y2;
    sumW2 += w * w;
    sumWRx += w * rx;
    sumWRy += w * ry;
  }
  if (sumW2 < 1e-4) {
    return null;
  }
  let cx = sumWRx / sumW2;
  let cy = sumWRy / sumW2;
  const mx = (x1 + x2) / 2;
  const my = (y1 + y2) / 2;
  const off = Math.hypot(cx - mx, cy - my);
  const maxOff = 2.0 * L;
  if (off > maxOff) {
    cx = mx + ((cx - mx) / off) * maxOff;
    cy = my + ((cy - my) / off) * maxOff;
  }
  return [roundPt(cx), roundPt(cy)];
}

/** Similarity-transform a curve control point when an arrow's endpoints move, preserving arch ratio & orientation. */
export function transformCurveForEndpoints(oldLine, oldCurve, newLine) {
  const ux = oldLine[2] - oldLine[0];
  const uy = oldLine[3] - oldLine[1];
  const lenSq = ux * ux + uy * uy;
  if (lenSq < 1e-4) {
    return oldCurve;
  }
  const dx = oldCurve[0] - oldLine[0];
  const dy = oldCurve[1] - oldLine[1];
  const alpha = (dx * ux + dy * uy) / lenSq;
  const beta = (-dx * uy + dy * ux) / lenSq;
  const vx = newLine[2] - newLine[0];
  const vy = newLine[3] - newLine[1];
  return [roundPt(newLine[0] + alpha * vx - beta * vy), roundPt(newLine[1] + alpha * vy + beta * vx)];
}

/** The pen strokes of a check or cross in `style`, centred on (x, y) with half-size `r`, as flat `[x, y, ...]` lists. */
export function markStrokes(name, style, x, y, r) {
  const shapes = MARK_SHAPES[name];
  const shape = shapes?.[style] ?? Object.values(shapes ?? {})[0];
  return (shape?.() ?? []).map((stroke) => stroke.flatMap(([px, py]) => [roundPt(x + px * r), roundPt(y + py * r)]));
}

/**
 * Letters of upright vertical text in columns of at most `capacity` (src/pdf/kinds.ts stackColumns does the same
 * for the PDF): words stay whole where they fit, longer ones break anywhere, spaces at a break are dropped, and each
 * paragraph (an array of runs `{ text, ... }`) starts a new column. Returns columns of `{ text, run }` letters.
 */
export function stackColumns(paragraphs, capacity) {
  const columns = [];
  const isSpace = (letter) => /\s/u.test(letter.text);
  const close = (column) => {
    while (column.length && isSpace(column.at(-1))) {
      column.pop();
    }
    columns.push(column);
  };
  for (const runs of paragraphs) {
    const words = [[]];
    for (const run of runs) {
      for (const text of run.text) {
        words.at(-1).push({ text, run });
        if (/\s/u.test(text)) {
          words.push([]);
        }
      }
    }
    let column = [];
    for (const word of words) {
      if (column.length && column.length + word.filter((letter) => !isSpace(letter)).length > capacity) {
        close(column);
        column = [];
      }
      for (const letter of word) {
        if (column.length >= capacity) {
          if (isSpace(letter)) {
            continue;
          }
          close(column);
          column = [];
        }
        if (column.length || !isSpace(letter)) {
          column.push(letter);
        }
      }
    }
    close(column);
  }
  return columns;
}

// --- Ink stroke smoothing ---------------------------------------------------------------

/** True when a stroke bends sharply at `p1` (> ~81° turn) or has a degenerate segment. */
function isSharpCorner(p0, p1, p2) {
  const ax = p1[0] - p0[0];
  const ay = p1[1] - p0[1];
  const bx = p2[0] - p1[0];
  const by = p2[1] - p1[1];
  const la = Math.hypot(ax, ay);
  const lb = Math.hypot(bx, by);
  if (la < 1e-4 || lb < 1e-4) {
    return true;
  }
  return (ax * bx + ay * by) / (la * lb) < 0.15;
}

/** Ramer-Douglas-Peucker simplification preserving first and last points of `pts`. */
function rdpSimplify(pts, epsilon) {
  if (pts.length <= 2) {
    return pts;
  }
  const [ax, ay] = pts[0];
  const [bx, by] = pts[pts.length - 1];
  let maxDist = -1;
  let maxIdx = 0;
  for (let i = 1; i < pts.length - 1; i++) {
    const d = segmentDistance(pts[i][0], pts[i][1], ax, ay, bx, by);
    if (d > maxDist) {
      maxDist = d;
      maxIdx = i;
    }
  }
  if (maxDist > epsilon) {
    const left = rdpSimplify(pts.slice(0, maxIdx + 1), epsilon);
    const right = rdpSimplify(pts.slice(maxIdx), epsilon);
    return [...left.slice(0, -1), ...right];
  }
  return [pts[0], pts[pts.length - 1]];
}

/**
 * Corner-preserving smoothing for flat `[x0, y0, x1, y1, ...]` ink strokes in PDF points:
 * 3-tap denoise, Chaikin subdivision on smooth runs, then light RDP simplification.
 */
export function smoothInkStroke(flatPoints) {
  if (!flatPoints || flatPoints.length < 6) {
    return (flatPoints ?? []).map(roundPt);
  }
  const pts = [];
  for (let i = 0; i + 1 < flatPoints.length; i += 2) {
    const p = [flatPoints[i], flatPoints[i + 1]];
    const prev = pts.at(-1);
    if (!prev || Math.hypot(p[0] - prev[0], p[1] - prev[1]) >= 1e-4) {
      pts.push(p);
    }
  }
  if (pts.length < 3) {
    return pts.flatMap(([x, y]) => [roundPt(x), roundPt(y)]);
  }

  const sharpIndices = [0];
  const sharpSet = new Set([0, pts.length - 1]);
  for (let i = 1; i < pts.length - 1; i++) {
    if (isSharpCorner(pts[i - 1], pts[i], pts[i + 1])) {
      sharpIndices.push(i);
      sharpSet.add(i);
    }
  }
  sharpIndices.push(pts.length - 1);

  // Pass 1: 3-tap denoise on interior non-sharp points.
  const denoised = pts.map((p, i) => {
    if (sharpSet.has(i)) {
      return p;
    }
    const prev = pts[i - 1];
    const next = pts[i + 1];
    return [0.25 * prev[0] + 0.5 * p[0] + 0.25 * next[0], 0.25 * prev[1] + 0.5 * p[1] + 0.25 * next[1]];
  });

  // Pass 2 & 3: Chaikin subdivision + light RDP per smooth run between sharp corners.
  const out = [];
  for (let r = 0; r < sharpIndices.length - 1; r++) {
    const run = denoised.slice(sharpIndices[r], sharpIndices[r + 1] + 1);
    let processed = run;
    if (run.length >= 3) {
      const subdivided = [run[0]];
      for (let i = 0; i < run.length - 1; i++) {
        const a = run[i];
        const b = run[i + 1];
        if (Math.hypot(b[0] - a[0], b[1] - a[1]) > 1.2) {
          subdivided.push([0.75 * a[0] + 0.25 * b[0], 0.75 * a[1] + 0.25 * b[1]]);
          subdivided.push([0.25 * a[0] + 0.75 * b[0], 0.25 * a[1] + 0.75 * b[1]]);
        } else {
          subdivided.push([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]);
        }
      }
      subdivided.push(run[run.length - 1]);
      processed = rdpSimplify(subdivided, 0.12);
    }
    if (r === 0) {
      out.push(...processed);
    } else {
      out.push(...processed.slice(1));
    }
  }
  return out.flatMap(([x, y]) => [roundPt(x), roundPt(y)]);
}

/** SVG path `d` for viewport points `[[x, y], ...]` using smooth quadratic midpoints except at sharp corners. */
export function inkSvgPath(pts) {
  if (!pts.length) {
    return "";
  }
  if (pts.length === 1) {
    return `M${pts[0][0]} ${pts[0][1]} L${pts[0][0]} ${pts[0][1]}`;
  }
  if (pts.length === 2) {
    return `M${pts[0][0]} ${pts[0][1]} L${pts[1][0]} ${pts[1][1]}`;
  }
  const parts = [`M${pts[0][0]} ${pts[0][1]}`];
  let prevSharp = true;
  for (let i = 1; i < pts.length - 1; i++) {
    const prev = pts[i - 1];
    const curr = pts[i];
    const next = pts[i + 1];
    if (isSharpCorner(prev, curr, next)) {
      parts.push(`L${curr[0]} ${curr[1]}`);
      prevSharp = true;
    } else {
      if (prevSharp) {
        parts.push(`L${(prev[0] + curr[0]) / 2} ${(prev[1] + curr[1]) / 2}`);
      }
      parts.push(`Q${curr[0]} ${curr[1]} ${(curr[0] + next[0]) / 2} ${(curr[1] + next[1]) / 2}`);
      prevSharp = false;
    }
  }
  const last = pts[pts.length - 1];
  parts.push(`L${last[0]} ${last[1]}`);
  return parts.join(" ");
}

// --- Manual straight-line highlighter ---------------------------------------------------

/**
 * Snap a manual highlighter drag from `(x1, y1)` to `(x2, y2)`:
 * - `constrain` (Shift): nearest 45° increment.
 * - Otherwise: locks horizontal (keeping `y1`) or vertical (keeping `x1`) within `snapDeg` (default 10°),
 *   so dragging across text on 0°/90°/180°/270° pages stays razor-straight while allowing intentional diagonals.
 */
export function snapMarkerLine(x1, y1, x2, y2, constrain = false, snapDeg = 10) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy);
  if (len < 1e-4) {
    return null;
  }
  if (constrain) {
    const angle = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
    return [x1, y1, x1 + len * Math.cos(angle), y1 + len * Math.sin(angle)].map(roundPt);
  }
  const deg = (Math.atan2(Math.abs(dy), Math.abs(dx)) * 180) / Math.PI;
  if (deg <= snapDeg) {
    return [x1, y1, x2, y1].map(roundPt);
  }
  if (90 - deg <= snapDeg) {
    return [x1, y1, x1, y2].map(roundPt);
  }
  return [x1, y1, x2, y2].map(roundPt);
}

/**
 * Convert a straight segment `(x1, y1) -> (x2, y2)` and bar `height` (PDF points) into Acrobat-order
 * QuadPoints `[tlX, tlY, trX, trY, blX, blY, brX, brY]` (compatible with `roundedQuad` and PDF `/Highlight`).
 */
export function lineToHighlightQuad(x1, y1, x2, y2, height) {
  let ax = x1, ay = y1, bx = x2, by = y2;
  if (ax > bx || (Math.abs(ax - bx) < 1e-6 && ay > by)) {
    [ax, ay, bx, by] = [bx, by, ax, ay];
  }
  const dx = bx - ax;
  const dy = by - ay;
  const len = Math.hypot(dx, dy);
  if (len < 2) {
    return null;
  }
  const nx = -dy / len;
  const ny = dx / len;
  const half = Math.max(2, height) / 2;
  return [
    ax + nx * half, ay + ny * half,
    bx + nx * half, by + ny * half,
    ax - nx * half, ay - ny * half,
    bx - nx * half, by - ny * half,
  ].map(roundPt);
}

// --- Lasso hit-testing ------------------------------------------------------------------

/** Standard even-odd ray-casting test over a flat `[x0, y0, x1, y1, ...]` closed polygon. */
export function pointInPolygon(px, py, flatPoly) {
  if (!flatPoly || flatPoly.length < 6) {
    return false;
  }
  let inside = false;
  const n = flatPoly.length - (flatPoly.length % 2);
  for (let i = 0, j = n - 2; i < n; j = i, i += 2) {
    const xi = flatPoly[i];
    const yi = flatPoly[i + 1];
    const xj = flatPoly[j];
    const yj = flatPoly[j + 1];
    const intersects = (yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
    if (intersects) {
      inside = !inside;
    }
  }
  return inside;
}

/** Sample vertices and intermediate points every `step` PDF points along a flat polyline. */
export function sampleSegmentPoints(flatPoints, closed = false, step = 4) {
  const pts = [];
  if (!flatPoints || flatPoints.length < 2) {
    return pts;
  }
  const n = flatPoints.length - (flatPoints.length % 2);
  if (n === 2) {
    return [[flatPoints[0], flatPoints[1]]];
  }
  const segCount = closed ? n / 2 : n / 2 - 1;
  for (let i = 0; i < segCount; i++) {
    const ax = flatPoints[i * 2];
    const ay = flatPoints[i * 2 + 1];
    const j = (i + 1) % (n / 2);
    const bx = flatPoints[j * 2];
    const by = flatPoints[j * 2 + 1];
    pts.push([ax, ay]);
    const len = Math.hypot(bx - ax, by - ay);
    if (len > step) {
      const steps = Math.floor(len / step);
      for (let s = 1; s < steps; s++) {
        const t = s / steps;
        pts.push([ax + (bx - ax) * t, ay + (by - ay) * t]);
      }
    }
  }
  if (!closed) {
    pts.push([flatPoints[n - 2], flatPoints[n - 1]]);
  }
  return pts;
}

/** Fraction `0..1` of `samplePts` (`[[x, y], ...]`) falling inside `flatPoly`. */
export function fractionInsidePolygon(samplePts, flatPoly) {
  if (!samplePts?.length) {
    return 0;
  }
  let inside = 0;
  for (const [x, y] of samplePts) {
    if (pointInPolygon(x, y, flatPoly)) {
      inside++;
    }
  }
  return inside / samplePts.length;
}

/**
 * Determine whether a lasso loop `flatPoly` captures annotation `a`.
 * Returns `null`, `{ full: true }`, or `{ full: false, strokeIndices: Set<number> }` (for partial ink capture).
 */
export function lassoCaptureAnnotation(a, flatPoly, threshold = 0.55) {
  if (!a || a.kind === "other" || !flatPoly || flatPoly.length < 6) {
    return null;
  }
  switch (a.kind) {
    case "ink": {
      const strokes = a.ink ?? [];
      if (!strokes.length) {
        return null;
      }
      const captured = new Set();
      for (let i = 0; i < strokes.length; i++) {
        const pts = sampleSegmentPoints(strokes[i], false, 4);
        if (fractionInsidePolygon(pts, flatPoly) >= threshold) {
          captured.add(i);
        }
      }
      if (captured.size === 0) {
        return null;
      }
      if (captured.size === strokes.length) {
        return { full: true };
      }
      return { full: false, strokeIndices: captured };
    }
    case "line": {
      if (!a.line || a.line.length < 4) {
        return null;
      }
      let pts;
      if (a.curve?.length === 2) {
        const [x1, y1, x2, y2] = a.line;
        const [cx, cy] = a.curve;
        pts = [];
        for (let i = 0; i <= 16; i++) {
          const t = i / 16;
          const u = 1 - t;
          pts.push([u * u * x1 + 2 * u * t * cx + t * t * x2, u * u * y1 + 2 * u * t * cy + t * t * y2]);
        }
      } else {
        pts = sampleSegmentPoints(a.line, false, 4);
      }
      return fractionInsidePolygon(pts, flatPoly) >= threshold ? { full: true } : null;
    }
    case "square": {
      if (!a.rect || a.rect.length < 4) {
        return null;
      }
      const [x1, y1, x2, y2] = a.rect;
      const pts = sampleSegmentPoints([x1, y1, x2, y1, x2, y2, x1, y2], true, 5);
      if (a.fill) {
        pts.push([(x1 + x2) / 2, (y1 + y2) / 2]);
      }
      return fractionInsidePolygon(pts, flatPoly) >= threshold ? { full: true } : null;
    }
    case "circle": {
      if (!a.rect || a.rect.length < 4) {
        return null;
      }
      const [x1, y1, x2, y2] = a.rect;
      const cx = (x1 + x2) / 2;
      const cy = (y1 + y2) / 2;
      const rx = (x2 - x1) / 2;
      const ry = (y2 - y1) / 2;
      const pts = [];
      for (let i = 0; i < 24; i++) {
        const t = (i / 24) * Math.PI * 2;
        pts.push([cx + rx * Math.cos(t), cy + ry * Math.sin(t)]);
      }
      if (a.fill) {
        pts.push([cx, cy]);
      }
      return fractionInsidePolygon(pts, flatPoly) >= threshold ? { full: true } : null;
    }
    case "highlight":
    case "underline":
    case "strikeout":
    case "squiggly": {
      const quads = a.quads ?? [];
      const pts = [];
      for (let i = 0; i + 8 <= quads.length; i += 8) {
        const tl = [quads[i], quads[i + 1]];
        const tr = [quads[i + 2], quads[i + 3]];
        const bl = [quads[i + 4], quads[i + 5]];
        const br = [quads[i + 6], quads[i + 7]];
        pts.push(
          tl, tr, bl, br,
          [(tl[0] + tr[0]) / 2, (tl[1] + tr[1]) / 2],
          [(bl[0] + br[0]) / 2, (bl[1] + br[1]) / 2],
          [(tl[0] + bl[0]) / 2, (tl[1] + bl[1]) / 2],
          [(tr[0] + br[0]) / 2, (tr[1] + br[1]) / 2],
          [(tl[0] + tr[0] + bl[0] + br[0]) / 4, (tl[1] + tr[1] + bl[1] + br[1]) / 4],
        );
      }
      return fractionInsidePolygon(pts, flatPoly) >= threshold ? { full: true } : null;
    }
    case "freetext":
    case "image":
    case "note": {
      if (!a.rect || a.rect.length < 4) {
        return null;
      }
      const [x1, y1, x2, y2] = a.rect;
      if (a.kind === "note" && pointInPolygon((x1 + x2) / 2, (y1 + y2) / 2, flatPoly)) {
        return { full: true };
      }
      const pts = [];
      for (const fx of [0, 0.5, 1]) {
        for (const fy of [0, 0.5, 1]) {
          pts.push([x1 + (x2 - x1) * fx, y1 + (y2 - y1) * fy]);
        }
      }
      return fractionInsidePolygon(pts, flatPoly) >= threshold ? { full: true } : null;
    }
    default:
      return null;
  }
}
