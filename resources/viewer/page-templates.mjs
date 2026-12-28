/**
 * Shared page template metadata, SVG previews, and preference helpers used by both
 * the New PDF modal (shell.mjs) and the left sidebar Add Page popover (thumbnails.mjs).
 */

export const LAYOUT_OPTIONS = [
  { id: "blank", label: "Blank" },
  { id: "lined", label: "Lined" },
  { id: "grid", label: "Grid" },
  { id: "dotted", label: "Dotted" },
  { id: "cornell", label: "Cornell" },
];

export const PAPER_OPTIONS = [
  { id: "white", label: "White", fill: "#FFFFFF", stroke: "#CBD5E1" },
  { id: "cream", label: "Cream", fill: "#FAF6EE", stroke: "#D6CBB8" },
  { id: "dark", label: "Dark", fill: "#1E1E22", stroke: "#48484E" },
];

export const SIZE_OPTIONS = [
  { id: "a4", label: "A4", defaultOrientation: "portrait" },
  { id: "letter", label: "US Letter", defaultOrientation: "portrait" },
  { id: "a5", label: "A5", defaultOrientation: "portrait" },
  { id: "slide", label: "16:9 Slide", defaultOrientation: "landscape" },
  { id: "square", label: "Square", defaultOrientation: "portrait" },
];

export const SPACING_OPTIONS = [
  { id: "small", label: "Small" },
  { id: "medium", label: "Medium" },
  { id: "large", label: "Large" },
];

export function layoutLabel(id) {
  return LAYOUT_OPTIONS.find((item) => item.id === id)?.label ?? "Blank";
}

export function layoutPreviewSvg(layout = "blank", paper = "white") {
  const paperInfo = PAPER_OPTIONS.find((p) => p.id === paper) ?? PAPER_OPTIONS[0];
  const isDark = paperInfo.id === "dark";
  const line = isDark ? "#474954" : "#CFD9E6";
  const dot = isDark ? "#6B6E7D" : "#AEB8C7";
  const margin = isDark ? "#7A575C" : "#E09EA3";
  const divider = isDark ? "#666E80" : "#9EADBF";

  let detail = "";
  if (layout === "lined") {
    detail += `<line x1="9" y1="0" x2="9" y2="56" stroke="${margin}" stroke-width="0.7"/>`;
    for (let y = 10; y <= 50; y += 5) {
      detail += `<line x1="0" y1="${y}" x2="44" y2="${y}" stroke="${line}" stroke-width="0.6"/>`;
    }
  } else if (layout === "grid") {
    for (let x = 6; x <= 38; x += 6.4) {
      detail += `<line x1="${x}" y1="4" x2="${x}" y2="52" stroke="${line}" stroke-width="0.5"/>`;
    }
    for (let y = 4; y <= 52; y += 6) {
      detail += `<line x1="6" y1="${y}" x2="38" y2="${y}" stroke="${line}" stroke-width="0.5"/>`;
    }
  } else if (layout === "dotted") {
    for (let y = 6; y <= 50; y += 6.2) {
      for (let x = 6; x <= 38; x += 6.4) {
        detail += `<circle cx="${x}" cy="${y}" r="0.85" fill="${dot}"/>`;
      }
    }
  } else if (layout === "cornell") {
    detail += `<line x1="4" y1="10" x2="40" y2="10" stroke="${divider}" stroke-width="0.8"/>`;
    detail += `<line x1="4" y1="44" x2="40" y2="44" stroke="${divider}" stroke-width="0.8"/>`;
    detail += `<line x1="14" y1="10" x2="14" y2="44" stroke="${divider}" stroke-width="0.8"/>`;
    for (let y = 15; y <= 40; y += 5) {
      detail += `<line x1="16" y1="${y}" x2="40" y2="${y}" stroke="${line}" stroke-width="0.55"/>`;
    }
    for (let y = 48.5; y <= 53; y += 4) {
      detail += `<line x1="4" y1="${y}" x2="40" y2="${y}" stroke="${line}" stroke-width="0.55"/>`;
    }
  }

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 44 56" aria-hidden="true" focusable="false">` +
    `<rect x="0.5" y="0.5" width="43" height="55" rx="3" fill="${paperInfo.fill}" stroke="${paperInfo.stroke}" stroke-width="1"/>` +
    detail +
    `</svg>`
  );
}

export function loadTemplatePrefs(storageKey, defaults) {
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return { ...defaults };
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return { ...defaults };
    return { ...defaults, ...parsed };
  } catch {
    return { ...defaults };
  }
}

export function saveTemplatePrefs(storageKey, prefs) {
  try {
    localStorage.setItem(storageKey, JSON.stringify(prefs));
  } catch {
    // ignore storage failures
  }
}
