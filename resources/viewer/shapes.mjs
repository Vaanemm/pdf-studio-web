/**
 * GoodNotes-style geometric shape recognizer (zero DOM dependencies).
 * Turns freehand `[x0, y0, x1, y1, ...]` strokes in PDF points into clean lines,
 * arrows, circles, ovals (axis-aligned & tilted), rectangles, squares (axis-aligned & rotated),
 * triangles, diamonds/polygons, and crisp open polylines.
 */
import { bbox, roundPt, segmentDistance } from "./geometry.mjs";

const toFlat = (pts) => pts.flatMap(([x, y]) => [roundPt(x), roundPt(y)]);

const dist = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);

/** Snap an angle near horizontal or vertical (within `snapDeg`) for crisp straight lines. */
export function snapLineEndpoint(x1, y1, x2, y2, snapDeg = 6) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  if (Math.hypot(dx, dy) < 1e-4) {
    return [x1, y1, x2, y2].map(roundPt);
  }
  const deg = (Math.atan2(Math.abs(dy), Math.abs(dx)) * 180) / Math.PI;
  if (deg <= snapDeg) {
    const midY = (y1 + y2) / 2;
    return [x1, midY, x2, midY].map(roundPt);
  }
  if (90 - deg <= snapDeg) {
    const midX = (x1 + x2) / 2;
    return [midX, y1, midX, y2].map(roundPt);
  }
  return [x1, y1, x2, y2].map(roundPt);
}

function dedupe(flatPoints, minStep = 0.2) {
  const pts = [];
  for (let i = 0; i + 1 < flatPoints.length; i += 2) {
    const p = [flatPoints[i], flatPoints[i + 1]];
    if (!pts.length || dist(pts.at(-1), p) >= minStep) {
      pts.push(p);
    }
  }
  return pts;
}

function arcLength(pts) {
  let len = 0;
  for (let i = 1; i < pts.length; i++) {
    len += dist(pts[i - 1], pts[i]);
  }
  return len;
}

function rdp(pts, epsilon) {
  if (pts.length <= 2) {
    return pts;
  }
  const [ax, ay] = pts[0];
  const [bx, by] = pts.at(-1);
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
    const left = rdp(pts.slice(0, maxIdx + 1), epsilon);
    const right = rdp(pts.slice(maxIdx), epsilon);
    return [...left.slice(0, -1), ...right];
  }
  return [pts[0], pts.at(-1)];
}

/** Uniformly resample a polyline `pts` to `n` points (for closed loops, the last point closes to the first). */
function resample(pts, n, closed = false) {
  const work = closed ? [...pts, pts[0]] : pts;
  const total = arcLength(work);
  if (total < 1e-4) {
    return Array.from({ length: n }, () => [...pts[0]]);
  }
  const step = closed ? total / n : total / Math.max(1, n - 1);
  const out = [[...work[0]]];
  let accum = 0;
  let segIdx = 1;
  let prev = work[0];
  while (out.length < n && segIdx < work.length) {
    const curr = work[segIdx];
    const d = dist(prev, curr);
    if (accum + d >= step && d > 1e-6) {
      const t = (step - accum) / d;
      const np = [prev[0] + t * (curr[0] - prev[0]), prev[1] + t * (curr[1] - prev[1])];
      out.push(np);
      prev = np;
      accum = 0;
    } else {
      accum += d;
      prev = curr;
      segIdx++;
    }
  }
  while (out.length < n) {
    out.push([...work.at(-1)]);
  }
  return out;
}

function interiorAngleDeg(a, b, c) {
  const v1x = a[0] - b[0];
  const v1y = a[1] - b[1];
  const v2x = c[0] - b[0];
  const v2y = c[1] - b[1];
  const l1 = Math.hypot(v1x, v1y);
  const l2 = Math.hypot(v2x, v2y);
  if (l1 < 1e-5 || l2 < 1e-5) {
    return 180;
  }
  const cos = Math.max(-1, Math.min(1, (v1x * v2x + v1y * v2y) / (l1 * l2)));
  return (Math.acos(cos) * 180) / Math.PI;
}

function pca(pts) {
  const n = pts.length;
  let cx = 0;
  let cy = 0;
  for (const [x, y] of pts) {
    cx += x;
    cy += y;
  }
  cx /= n;
  cy /= n;
  let cxx = 0;
  let cxy = 0;
  let cyy = 0;
  for (const [x, y] of pts) {
    const dx = x - cx;
    const dy = y - cy;
    cxx += dx * dx;
    cxy += dx * dy;
    cyy += dy * dy;
  }
  cxx /= n;
  cxy /= n;
  cyy /= n;
  const theta = 0.5 * Math.atan2(2 * cxy, cxx - cyy);
  const cos = Math.cos(theta);
  const sin = Math.sin(theta);
  let minU = Infinity;
  let maxU = -Infinity;
  let minV = Infinity;
  let maxV = -Infinity;
  for (const [x, y] of pts) {
    const dx = x - cx;
    const dy = y - cy;
    const u = dx * cos + dy * sin;
    const v = -dx * sin + dy * cos;
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }
  return { cx, cy, theta, cos, sin, minU, maxU, minV, maxV };
}

/** First-order Euclidean distance from (px, py) to an axis-aligned ellipse centered at (cx, cy) with radii (rx, ry). */
function ellipsePointDistance(px, py, cx, cy, rx, ry) {
  const dx = px - cx;
  const dy = py - cy;
  const f = Math.hypot(dx / rx, dy / ry) - 1;
  const grad = Math.hypot(dx / (rx * rx), dy / (ry * ry));
  if (grad < 1e-6) {
    return Math.min(rx, ry);
  }
  return Math.abs(f) / grad;
}

function ellipseErrors(pts, cx, cy, rx, ry, diag, { angle = 0 } = {}) {
  const cos = Math.cos(-angle);
  const sin = Math.sin(-angle);
  let sumSq = 0;
  let maxErr = 0;
  for (const [x, y] of pts) {
    const dx = x - cx;
    const dy = y - cy;
    const lx = angle ? dx * cos - dy * sin : dx;
    const ly = angle ? dx * sin + dy * cos : dy;
    const e = ellipsePointDistance(lx, ly, 0, 0, rx, ry) / diag;
    sumSq += e * e;
    if (e > maxErr) maxErr = e;
  }
  return { rms: Math.sqrt(sumSq / pts.length), max: maxErr };
}

function polyErrors(pts, verts, diag, closed = true) {
  const edgeCount = closed ? verts.length : verts.length - 1;
  if (edgeCount <= 0) {
    return { rms: Infinity, max: Infinity };
  }
  let sumSq = 0;
  let maxErr = 0;
  for (const [px, py] of pts) {
    let best = Infinity;
    for (let i = 0; i < edgeCount; i++) {
      const a = verts[i];
      const b = verts[(i + 1) % verts.length];
      const d = segmentDistance(px, py, a[0], a[1], b[0], b[1]);
      if (d < best) best = d;
    }
    const e = best / diag;
    sumSq += e * e;
    if (e > maxErr) maxErr = e;
  }
  return { rms: Math.sqrt(sumSq / pts.length), max: maxErr };
}

function totalSignedAngle(pts) {
  let sum = 0;
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const p0 = pts[(i - 1 + n) % n];
    const p1 = pts[i];
    const p2 = pts[(i + 1) % n];
    const ax = p1[0] - p0[0];
    const ay = p1[1] - p0[1];
    const bx = p2[0] - p1[0];
    const by = p2[1] - p1[1];
    if (Math.hypot(ax, ay) < 1e-4 || Math.hypot(bx, by) < 1e-4) {
      continue;
    }
    sum += Math.atan2(ax * by - ay * bx, ax * bx + ay * by);
  }
  return sum;
}

/** Snap edges of an open or closed vertex list that are within `snapDeg` of H/V. */
function snapEdges(verts, closed, snapDeg = 5) {
  if (verts.length < 2) {
    return verts;
  }
  const out = verts.map((p) => [...p]);
  const count = closed ? out.length : out.length - 1;
  for (let i = 0; i < count; i++) {
    const j = (i + 1) % out.length;
    const dx = out[j][0] - out[i][0];
    const dy = out[j][1] - out[i][1];
    if (Math.hypot(dx, dy) < 1e-3) continue;
    const deg = (Math.atan2(Math.abs(dy), Math.abs(dx)) * 180) / Math.PI;
    if (deg <= snapDeg) {
      const midY = (out[i][1] + out[j][1]) / 2;
      out[i][1] = midY;
      out[j][1] = midY;
    } else if (90 - deg <= snapDeg) {
      const midX = (out[i][0] + out[j][0]) / 2;
      out[i][0] = midX;
      out[j][0] = midX;
    }
  }
  return out;
}

function makeClosedInkShape(verts, shapeName) {
  const closed = [...verts, verts[0]];
  const flat = toFlat(closed);
  return { kind: "ink", ink: [flat], rect: bbox(flat), subject: "Shape", shapeName };
}

function makeOpenInkShape(verts, shapeName = "Polyline") {
  const flat = toFlat(verts);
  return { kind: "ink", ink: [flat], rect: bbox(flat), subject: "Shape", shapeName };
}

function tryStraightLine(pts, len, endDist) {
  if (endDist < 3 || len / endDist > 1.15) {
    return null;
  }
  const first = pts[0];
  const last = pts.at(-1);
  let maxDev = 0;
  let sumSq = 0;
  for (const [x, y] of pts) {
    const d = segmentDistance(x, y, first[0], first[1], last[0], last[1]);
    if (d > maxDev) maxDev = d;
    sumSq += d * d;
  }
  const rmsDev = Math.sqrt(sumSq / pts.length);
  if (maxDev <= Math.max(3.5, 0.065 * endDist) && rmsDev <= Math.max(2.0, 0.035 * endDist)) {
    return { kind: "line", line: snapLineEndpoint(first[0], first[1], last[0], last[1]), shapeName: "Line" };
  }
  return null;
}

function trySingleStrokeArrow(pts, len) {
  if (pts.length < 4) {
    return null;
  }
  const start = pts[0];
  let maxR = 0;
  for (let i = 1; i < pts.length; i++) {
    const r = dist(start, pts[i]);
    if (r > maxR) maxR = r;
  }
  if (maxR < 15) {
    return null;
  }
  // Find the first index reaching >= 96% of max distance, then climb to its local peak.
  let tipIdx = 1;
  while (tipIdx < pts.length - 1 && dist(start, pts[tipIdx]) < 0.96 * maxR) {
    tipIdx++;
  }
  while (tipIdx + 1 < pts.length && dist(start, pts[tipIdx + 1]) >= dist(start, pts[tipIdx])) {
    tipIdx++;
  }
  const shaftPts = pts.slice(0, tipIdx + 1);
  const headPts = pts.slice(tipIdx);
  if (shaftPts.length < 2 || headPts.length < 3) {
    return null;
  }
  const tip = pts[tipIdx];
  const shaftLen = dist(start, tip);
  if (shaftLen < 15 || shaftLen < 0.35 * len) {
    return null;
  }
  // Verify shaft is reasonably straight.
  if (arcLength(shaftPts) / shaftLen > 1.22) {
    return null;
  }
  const maxShaftDev = Math.max(8, 0.12 * shaftLen);
  for (const [x, y] of shaftPts) {
    if (segmentDistance(x, y, start[0], start[1], tip[0], tip[1]) > maxShaftDev) {
      return null;
    }
  }
  // Project head points into the shaft frame (u = unit vector start -> tip).
  const ux = (tip[0] - start[0]) / shaftLen;
  const uy = (tip[1] - start[1]) / shaftLen;
  let maxLeft = 0;
  let maxRight = 0;
  let maxBack = 0;
  let maxForward = 0;
  let maxHeadDist = 0;
  for (const q of headPts) {
    const dx = q[0] - tip[0];
    const dy = q[1] - tip[1];
    const along = dx * ux + dy * uy;
    const perp = ux * dy - uy * dx;
    const d = Math.hypot(dx, dy);
    if (perp > maxLeft) maxLeft = perp;
    if (-perp > maxRight) maxRight = -perp;
    if (-along > maxBack) maxBack = -along;
    if (along > maxForward) maxForward = along;
    if (d > maxHeadDist) maxHeadDist = d;
  }
  const minSide = Math.min(maxLeft, maxRight);
  const maxSide = Math.max(maxLeft, maxRight);
  if (minSide < Math.max(3, 0.03 * shaftLen)) {
    return null;
  }
  if (minSide < 0.25 * maxSide) {
    return null;
  }
  if (maxBack < Math.max(3.5, 0.035 * shaftLen) || maxBack > 0.55 * shaftLen) {
    return null;
  }
  if (maxForward > Math.max(6, 0.15 * maxBack + 4)) {
    return null;
  }
  if (maxSide > 0.48 * shaftLen || maxHeadDist > 0.60 * shaftLen) {
    return null;
  }
  return { kind: "line", line: snapLineEndpoint(start[0], start[1], tip[0], tip[1]), arrow: true, shapeName: "Arrow" };
}

/**
 * Check whether a new short stroke `flatPoints` is an arrowhead (`>` / `<`) drawn on
 * either end of a recently drawn straight `line = [x1, y1, x2, y2]`.
 * Returns `{ line: [tailX, tailY, tipX, tipY], arrow: true }` or `null`.
 */
export function matchArrowheadForLine(flatPoints, line) {
  const pts = dedupe(flatPoints ?? []);
  if (pts.length < 3 || !line || line.length !== 4) {
    return null;
  }
  const [x1, y1, x2, y2] = line;
  const lineLen = Math.hypot(x2 - x1, y2 - y1);
  if (lineLen < 12) {
    return null;
  }
  const len = arcLength(pts);
  if (len < 6 || len > 1.1 * lineLen) {
    return null;
  }
  const candidates = [
    { tail: [x1, y1], tip: [x2, y2] },
    { tail: [x2, y2], tip: [x1, y1] },
  ];
  for (const { tail, tip } of candidates) {
    const ux = (tip[0] - tail[0]) / lineLen;
    const uy = (tip[1] - tail[1]) / lineLen;
    let closest = Infinity;
    let maxLeft = 0;
    let maxRight = 0;
    let maxBack = 0;
    let maxForward = 0;
    let maxHeadDist = 0;
    for (const q of pts) {
      const dx = q[0] - tip[0];
      const dy = q[1] - tip[1];
      const d = Math.hypot(dx, dy);
      if (d < closest) closest = d;
      if (d > maxHeadDist) maxHeadDist = d;
      const along = dx * ux + dy * uy;
      const perp = ux * dy - uy * dx;
      if (perp > maxLeft) maxLeft = perp;
      if (-perp > maxRight) maxRight = -perp;
      if (-along > maxBack) maxBack = -along;
      if (along > maxForward) maxForward = along;
    }
    if (closest > Math.max(18, 0.22 * lineLen)) {
      continue;
    }
    if (maxLeft < 3 || maxRight < 3) {
      continue;
    }
    if (maxBack < 3 || maxBack > 0.50 * lineLen) {
      continue;
    }
    if (maxForward > Math.max(8, 0.25 * maxBack + 4)) {
      continue;
    }
    if (maxHeadDist > 0.55 * lineLen) {
      continue;
    }
    return { line: [tail[0], tail[1], tip[0], tip[1]].map(roundPt), arrow: true };
  }
  return null;
}

function extractClosedLoop(pts, len, diag, endDist) {
  if (len < 1.65 * diag || pts.length < 6) {
    return null;
  }
  const headEnd = Math.max(2, Math.floor(pts.length * 0.25));
  const tailStart = Math.min(pts.length - 2, Math.floor(pts.length * 0.75));
  const maxGap = Math.max(16, 0.18 * diag);
  let bestDist = Infinity;
  let bestI = -1;
  let bestJ = -1;
  for (let i = 0; i < headEnd; i++) {
    for (let j = tailStart; j < pts.length; j++) {
      if (j - i + 1 < pts.length * 0.55) {
        continue;
      }
      const d = dist(pts[i], pts[j]);
      if (d < bestDist) {
        bestDist = d;
        bestI = i;
        bestJ = j;
      }
    }
  }
  if (bestI >= 0 && bestDist <= maxGap && (bestI > 0 || bestJ < pts.length - 1)) {
    return pts.slice(bestI, bestJ + 1);
  }
  if (endDist <= Math.max(24, 0.36 * diag)) {
    return pts;
  }
  return null;
}

function fitPolygonVertices(loop, diag, epsFactor = 0.055, minEps = 3) {
  let cx = 0;
  let cy = 0;
  for (const [x, y] of loop) {
    cx += x;
    cy += y;
  }
  cx /= loop.length;
  cy /= loop.length;
  let idxA = 0;
  let farA = -1;
  for (let i = 0; i < loop.length; i++) {
    const d = Math.hypot(loop[i][0] - cx, loop[i][1] - cy);
    if (d > farA) {
      farA = d;
      idxA = i;
    }
  }
  const rotated = [...loop.slice(idxA), ...loop.slice(0, idxA)];
  let idxB = Math.floor(rotated.length / 2);
  let farB = -1;
  for (let i = 1; i < rotated.length; i++) {
    const d = dist(rotated[0], rotated[i]);
    if (d > farB) {
      farB = d;
      idxB = i;
    }
  }
  const eps = Math.max(minEps, epsFactor * diag);
  const half1 = rdp(rotated.slice(0, idxB + 1), eps);
  const half2 = rdp([...rotated.slice(idxB), rotated[0]], eps);
  let verts = [...half1.slice(0, -1), ...half2.slice(0, -1)];

  // Merge consecutive vertices closer than 0.10 * diag.
  const minEdge = 0.10 * diag;
  let changed = true;
  while (changed && verts.length > 3) {
    changed = false;
    for (let i = 0; i < verts.length; i++) {
      const j = (i + 1) % verts.length;
      if (dist(verts[i], verts[j]) < minEdge) {
        const mid = [(verts[i][0] + verts[j][0]) / 2, (verts[i][1] + verts[j][1]) / 2];
        if (j === 0) {
          verts[0] = mid;
          verts.pop();
        } else {
          verts.splice(i, 2, mid);
        }
        changed = true;
        break;
      }
    }
  }

  // Drop nearly collinear vertices (interior angle > 155°).
  changed = true;
  while (changed && verts.length > 3) {
    changed = false;
    for (let i = 0; i < verts.length; i++) {
      const prev = verts[(i - 1 + verts.length) % verts.length];
      const curr = verts[i];
      const next = verts[(i + 1) % verts.length];
      if (interiorAngleDeg(prev, curr, next) > 155) {
        verts.splice(i, 1);
        changed = true;
        break;
      }
    }
  }
  return verts;
}

function rotatedEllipsePoints(cx, cy, ru, rv, angle, count = 48) {
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const pts = [];
  for (let i = 0; i <= count; i++) {
    const t = (i / count) * Math.PI * 2;
    const u = ru * Math.cos(t);
    const v = rv * Math.sin(t);
    pts.push([cx + u * cos - v * sin, cy + u * sin + v * cos]);
  }
  return pts;
}

function recognizeClosedShape(loop) {
  const samples = resample(loop, 64, true);
  const winding = Math.abs(totalSignedAngle(samples));
  if (winding < 1.3 * Math.PI || winding > 2.7 * Math.PI) {
    return null;
  }
  const [minX, minY, maxX, maxY] = bbox(toFlat(samples));
  const w = maxX - minX;
  const h = maxY - minY;
  const diag = Math.hypot(w, h);
  if (diag < 3) {
    return null;
  }

  // --- Ellipse / Circle candidate ---
  const p = pca(samples);
  const bx = (minX + maxX) / 2;
  const by = (minY + maxY) / 2;
  const rx = Math.max(1, w / 2);
  const ry = Math.max(1, h / 2);
  const axisRatio = Math.min(rx, ry) / Math.max(rx, ry);
  const thetaDeg = ((Math.abs(p.theta) * 180) / Math.PI) % 90;
  const nearAxisAligned = Math.min(thetaDeg, 90 - thetaDeg) <= 15;

  let ellipseCandidate;
  let ellipseErr;
  if (axisRatio >= 0.80 || nearAxisAligned) {
    const eErr = ellipseErrors(samples, bx, by, rx, ry, diag);
    let isCircle = false;
    ellipseErr = eErr;
    if (axisRatio >= 0.82) {
      const r = (rx + ry) / 2;
      const cErr = ellipseErrors(samples, bx, by, r, r, diag);
      const circleTol = 0.025 * (Math.min(rx, ry) / diag);
      if (cErr.rms <= eErr.rms + circleTol) {
        isCircle = true;
        ellipseErr = cErr;
        ellipseCandidate = { kind: "circle", rect: [bx - r, by - r, bx + r, by + r].map(roundPt), shapeName: "Circle" };
      }
    }
    if (!ellipseCandidate) {
      ellipseCandidate = { kind: "circle", rect: [minX, minY, maxX, maxY].map(roundPt), shapeName: isCircle ? "Circle" : "Oval" };
    }
  } else {
    const ru = Math.max(1, (p.maxU - p.minU) / 2);
    const rv = Math.max(1, (p.maxV - p.minV) / 2);
    const midU = (p.minU + p.maxU) / 2;
    const midV = (p.minV + p.maxV) / 2;
    const rcx = p.cx + midU * p.cos - midV * p.sin;
    const rcy = p.cy + midU * p.sin + midV * p.cos;
    ellipseErr = ellipseErrors(samples, rcx, rcy, ru, rv, diag, { angle: p.theta });
    const pts = rotatedEllipsePoints(rcx, rcy, ru, rv, p.theta, 48);
    const flat = toFlat(pts);
    ellipseCandidate = { kind: "ink", ink: [flat], rect: bbox(flat), subject: "Shape", shapeName: "Oval" };
  }

  // --- Polygon candidate ---
  let verts = fitPolygonVertices(samples, diag, 0.055, 3);
  if (verts.length > 6) {
    verts = fitPolygonVertices(samples, diag, 0.08, 4);
  }
  let polyCandidate = null;
  let polyRms = Infinity;
  let polyCompareRms = Infinity;

  if (verts.length === 3) {
    const snapped = snapEdges(verts, true, 5);
    const err = polyErrors(samples, snapped, diag, true);
    polyRms = err.rms;
    polyCandidate = makeClosedInkShape(snapped, "Triangle");
  } else if (verts.length === 4) {
    const rawQuadRms = polyErrors(samples, verts, diag, true).rms;
    const angles = verts.map((curr, i) => interiorAngleDeg(verts[(i - 1 + 4) % 4], curr, verts[(i + 1) % 4]));
    const avgAngleDev = angles.reduce((sum, a) => sum + Math.abs(a - 90), 0) / 4;
    const isRect = angles.every((a) => a >= 56 && a <= 124) && avgAngleDev <= 19;
    if (isRect) {
      const edgeAngles = verts.map((a, i) => {
        const b = verts[(i + 1) % 4];
        const deg = (Math.atan2(Math.abs(b[1] - a[1]), Math.abs(b[0] - a[0])) * 180) / Math.PI;
        return Math.min(deg, 90 - deg);
      });
      const avgEdgeTilt = edgeAngles.reduce((sum, d) => sum + d, 0) / 4;
      const edgesAligned = edgeAngles.every((d) => d <= 18) || (avgEdgeTilt <= 13 && edgeAngles.every((d) => d <= 22));
      if (edgesAligned) {
        const ratio = Math.min(w, h) / Math.max(w, h);
        const isSquare = ratio >= 0.88;
        let rect = [minX, minY, maxX, maxY];
        if (isSquare) {
          const side = (w + h) / 2;
          rect = [bx - side / 2, by - side / 2, bx + side / 2, by + side / 2];
        }
        const rectVerts = [
          [rect[0], rect[1]],
          [rect[2], rect[1]],
          [rect[2], rect[3]],
          [rect[0], rect[3]],
        ];
        polyRms = polyErrors(samples, rectVerts, diag, true).rms;
        polyCompareRms = rawQuadRms;
        polyCandidate = { kind: "square", rect: rect.map(roundPt), shapeName: isSquare ? "Square" : "Rectangle" };
      } else {
        // Tilted rectangle: derive the 90° frame from the quad's own opposite edges (PCA can align with diagonals on near-square diamonds).
        const e1x = verts[1][0] - verts[0][0];
        const e1y = verts[1][1] - verts[0][1];
        const e2x = verts[2][0] - verts[3][0];
        const e2y = verts[2][1] - verts[3][1];
        const edgeAngle = Math.atan2(e1y + e2y, e1x + e2x);
        const ec = Math.cos(edgeAngle);
        const es = Math.sin(edgeAngle);
        let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
        for (const [x, y] of samples) {
          const dx = x - p.cx;
          const dy = y - p.cy;
          const u = dx * ec + dy * es;
          const v = -dx * es + dy * ec;
          if (u < minU) minU = u;
          if (u > maxU) maxU = u;
          if (v < minV) minV = v;
          if (v > maxV) maxV = v;
        }
        const corners = [
          [minU, minV],
          [maxU, minV],
          [maxU, maxV],
          [minU, maxV],
        ].map(([u, v]) => [p.cx + u * ec - v * es, p.cy + u * es + v * ec]);
        const rectErr = polyErrors(samples, corners, diag, true).rms;
        if (rawQuadRms < rectErr * 0.55) {
          polyRms = rawQuadRms;
          polyCompareRms = rawQuadRms;
          polyCandidate = makeClosedInkShape(verts, "Polygon");
        } else {
          polyRms = rectErr;
          polyCompareRms = rawQuadRms;
          polyCandidate = makeClosedInkShape(corners, "Rectangle");
        }
      }
    } else {
      const snapped = snapEdges(verts, true, 5);
      polyRms = polyErrors(samples, snapped, diag, true).rms;
      polyCompareRms = polyRms;
      polyCandidate = makeClosedInkShape(snapped, "Polygon");
    }
  } else if (verts.length === 5 || verts.length === 6) {
    const err = polyErrors(samples, verts, diag, true);
    const rectVerts = [
      [minX, minY],
      [maxX, minY],
      [maxX, maxY],
      [minX, maxY],
    ];
    const rectRms = polyErrors(samples, rectVerts, diag, true).rms;
    if (rectRms <= 0.045 && rectRms <= err.rms * 1.35 && rectRms <= ellipseErr.rms * 1.05) {
      const ratio = Math.min(w, h) / Math.max(w, h);
      const isSquare = ratio >= 0.88;
      let rect = [minX, minY, maxX, maxY];
      if (isSquare) {
        const side = (w + h) / 2;
        rect = [bx - side / 2, by - side / 2, bx + side / 2, by + side / 2];
      }
      polyRms = rectRms;
      polyCandidate = { kind: "square", rect: rect.map(roundPt), shapeName: isSquare ? "Square" : "Rectangle" };
    } else if (err.rms < 0.035 && err.rms < ellipseErr.rms * 0.78) {
      polyRms = err.rms;
      polyCandidate = makeClosedInkShape(verts, "Polygon");
    }
  }

  // --- Arbitration ---
  if (polyCandidate) {
    const isRectOrSquare = polyCandidate.shapeName === "Rectangle" || polyCandidate.shapeName === "Square";
    if (verts.length === 5 || verts.length === 6) {
      return polyCandidate;
    }
    const effectiveRms = isRectOrSquare ? Math.min(polyRms, polyCompareRms) : polyRms;
    if (isRectOrSquare && effectiveRms <= ellipseErr.rms * 1.05) {
      return polyCandidate;
    }
    if (polyRms < ellipseErr.rms * 0.92) {
      return polyCandidate;
    }
    return ellipseCandidate;
  }

  // Fallback for messy closed loops: pick the lower error between ellipse and bounding rectangle.
  const rectVerts = [
    [minX, minY],
    [maxX, minY],
    [maxX, maxY],
    [minX, maxY],
  ];
  const rectRms = polyErrors(samples, rectVerts, diag, true).rms;
  if (rectRms < ellipseErr.rms) {
    return { kind: "square", rect: [minX, minY, maxX, maxY].map(roundPt), shapeName: "Rectangle" };
  }
  return ellipseCandidate;
}

function tryOpenPolyline(pts, diag) {
  const verts = rdp(pts, Math.max(3.5, 0.05 * diag));
  if (verts.length !== 3 && verts.length !== 4) {
    return null;
  }
  for (let i = 1; i < verts.length - 1; i++) {
    if (interiorAngleDeg(verts[i - 1], verts[i], verts[i + 1]) >= 150) {
      return null;
    }
  }
  const snapped = snapEdges(verts, false, 6);
  const err = polyErrors(pts, snapped, diag, false);
  if (err.rms < 0.038 && err.max < 0.10) {
    return makeOpenInkShape(snapped, "Polyline");
  }
  return null;
}

/**
 * Recognize a freehand stroke in PDF points as a clean shape annotation payload:
 * - `{ kind: "line", line: [x1, y1, x2, y2], arrow?: true, shapeName }`
 * - `{ kind: "square", rect: [x1, y1, x2, y2], shapeName }`
 * - `{ kind: "circle", rect: [x1, y1, x2, y2], shapeName }`
 * - `{ kind: "ink", ink: [[x0, y0, ...]], rect, subject: "Shape", shapeName }`
 */
export function recognizeShape(flatPoints) {
  const pts = dedupe(flatPoints ?? []);
  if (pts.length < 2) {
    return null;
  }
  const [minX, minY, maxX, maxY] = bbox(toFlat(pts));
  const diag = Math.hypot(maxX - minX, maxY - minY);
  if (diag < 3) {
    return null;
  }
  const len = arcLength(pts);
  const first = pts[0];
  const last = pts.at(-1);
  const endDist = dist(first, last);

  // 1. Single-stroke 2-barb arrow (checked before straight line so small barbs aren't swallowed)
  const arrow = trySingleStrokeArrow(pts, len);
  if (arrow) {
    return arrow;
  }

  // 2. Straight line
  const line = tryStraightLine(pts, len, endDist);
  if (line) {
    return line;
  }

  // 3. Closed loop (circles, ovals, rectangles, squares, triangles, diamonds, polygons)
  const loop = extractClosedLoop(pts, len, diag, endDist);
  if (loop) {
    const closedShape = recognizeClosedShape(loop);
    if (closedShape) {
      return closedShape;
    }
  }

  // 4. Open multi-segment corners / brackets
  const poly = tryOpenPolyline(pts, diag);
  if (poly) {
    return poly;
  }

  // 5. Fallback: crisp straight line from start to end
  return { kind: "line", line: snapLineEndpoint(first[0], first[1], last[0], last[1]), shapeName: "Line" };
}
