/**
 * Touch & Apple Pencil floating pill toolbar for iPad (and any pen device).
 * Docked at the top of the viewport, keeping Pen (100% opaque, variable thickness), Highlighter,
 * Eraser, Select, Black + preset + custom colors, Undo/Redo, Sync, and Files/Workspaces one tap away
 * while leaving fingers free for scrolling and pinch-zooming.
 */
import * as model from "./annotations.mjs";
import { ICON, PALETTES, h, hostCommand, iconNode, pref, setPref } from "./core.mjs";
import { pickPicture } from "./insert.mjs";
import { activeTool, chooseTool, onToolChange, setToolStyle, toolStyle } from "./tools.mjs";

const PENCIL_TOOLS = [
  ["ink", "Pen", ICON.ink],
  ["highlight", "Highlighter", ICON.highlight],
  ["eraser", "Eraser", ICON.eraser],
  ["select", "Select", ICON.select],
  ["freetext", "Text Box", ICON.freetext],
  ["image", "Add Image", ICON.image],
];

const PEN_COLORS = [
  { name: "Black", color: "#000000" },
  ...PALETTES.markup,
];

const PEN_WIDTHS = [1, 2, 3, 5, 8, 12];

let barEl = null;
let widthPopEl = null;
let lastPencilTool = pref("pencilTool", "ink");
if (!["ink", "highlight", "eraser"].includes(lastPencilTool)) {
  lastPencilTool = "ink";
}
let lastWritingTool = pref("pencilWritingTool", "ink");
if (!["ink", "highlight"].includes(lastWritingTool)) {
  lastWritingTool = "ink";
}
let syncState = { dirty: false, offline: !navigator.onLine, syncing: false };

export const activePencilTool = () => lastPencilTool;
export const previousWritingTool = () => lastWritingTool;

export function setLastPencilTool(tool) {
  if (tool === "ink" || tool === "highlight") {
    lastWritingTool = tool;
    setPref("pencilWritingTool", tool);
  }
  if (["ink", "highlight", "eraser"].includes(tool) && lastPencilTool !== tool) {
    lastPencilTool = tool;
    setPref("pencilTool", tool);
    refreshBar();
  }
}

export function notifyPenSeen() {
  if (!barEl) {
    mountBar();
  }
}

function ensureOpaquePen() {
  if ((toolStyle("ink")?.opacity ?? 1) < 1) {
    setToolStyle("ink", { opacity: 1 });
  }
}

function isTouchDevice() {
  return Boolean(window.matchMedia?.("(pointer: coarse)")?.matches || navigator.maxTouchPoints > 1);
}

function currentColorTarget() {
  const active = activeTool();
  if (active === "ink" || active === "highlight") {
    return active;
  }
  if (lastPencilTool === "ink" || lastPencilTool === "highlight") {
    return lastPencilTool;
  }
  return "ink";
}

function closeWidthPopover() {
  widthPopEl?.remove();
  widthPopEl = null;
  barEl?._widthBtn?.setAttribute("aria-expanded", "false");
}

function toggleWidthPopover() {
  if (widthPopEl) {
    closeWidthPopover();
    return;
  }
  if (!barEl?._widthBtn) return;

  const currentWidth = Number(toolStyle("ink")?.width) || 2;
  widthPopEl = h("div", { className: "pdf-pencil-width-pop", role: "dialog", "aria-label": "Pen thickness" });

  const readout = h("span", { className: "pdf-pencil-width-value" }, `${currentWidth} pt`);
  const slider = h("input", {
    type: "range",
    className: "pdf-pencil-width-slider",
    min: "0.5",
    max: "16",
    step: "0.5",
    value: String(currentWidth),
    "aria-label": "Pen thickness slider",
  });

  const chips = PEN_WIDTHS.map((w) => {
    const dotSize = Math.min(18, Math.max(3, w * 1.4));
    const btn = h(
      "button",
      {
        type: "button",
        className: `pdf-pencil-width-chip${Math.abs(w - currentWidth) < 0.05 ? " active" : ""}`,
        title: `${w} pt`,
        "aria-label": `${w} pt`,
        onclick: () => applyWidth(w),
      },
      h("span", { style: { width: `${dotSize}px`, height: `${dotSize}px` } }),
    );
    btn.dataset.width = String(w);
    return btn;
  });

  const applyWidth = (value) => {
    const width = Math.max(0.5, Math.min(16, Number(value) || 2));
    setToolStyle("ink", { width, opacity: 1 });
    if (activeTool() !== "ink") {
      setLastPencilTool("ink");
      chooseTool("ink");
    }
    slider.value = String(width);
    readout.textContent = `${width} pt`;
    for (const chip of chips) {
      chip.classList.toggle("active", Math.abs(Number(chip.dataset.width) - width) < 0.05);
    }
    refreshBar();
  };

  slider.addEventListener("input", () => applyWidth(slider.value));

  widthPopEl.append(
    h("div", { className: "pdf-pencil-width-chips" }, ...chips),
    h("div", { className: "pdf-pencil-width-row" }, slider, readout),
  );

  const btnRect = barEl._widthBtn.getBoundingClientRect();
  const barRect = barEl.getBoundingClientRect();
  document.body.append(widthPopEl);
  const popRect = widthPopEl.getBoundingClientRect();
  const left = Math.max(8, Math.min(btnRect.left + btnRect.width / 2 - popRect.width / 2, window.innerWidth - popRect.width - 8));
  widthPopEl.style.left = `${left}px`;
  widthPopEl.style.top = `${barRect.bottom + 8}px`;
  barEl._widthBtn.setAttribute("aria-expanded", "true");
}

function mountBar() {
  if (barEl) {
    return;
  }
  ensureOpaquePen();
  barEl = h("div", { className: "pdf-pencil-bar", role: "toolbar", "aria-label": "Apple Pencil tools" });
  const toolButtons = new Map();

  for (const [name, label, icon] of PENCIL_TOOLS) {
    const btn = iconNode("button", icon, {
      type: "button",
      className: "pdf-pencil-btn",
      title: label,
      "aria-label": label,
      dataset: { tool: name },
      onmousedown: (event) => event.preventDefault(),
      onclick: async () => {
        closeWidthPopover();
        if (name === "image") {
          const ok = await pickPicture();
          if (ok) {
            if (activeTool() !== "image") {
              chooseTool("image");
            }
            window.dispatchEvent(new CustomEvent("ps:toast", { detail: { message: "Tap page to place image" } }));
          }
          refreshBar();
          return;
        }
        if (name === "ink") {
          ensureOpaquePen();
        }
        if (name === "ink" || name === "highlight" || name === "eraser") {
          setLastPencilTool(name);
        }
        if (activeTool() !== name) {
          chooseTool(name);
        }
        refreshBar();
      },
    });
    toolButtons.set(name, btn);
    barEl.append(btn);
  }

  barEl.append(h("div", { className: "pdf-pencil-sep" }));

  const swatches = PEN_COLORS.map(({ name, color }) =>
    h("button", {
      type: "button",
      className: "pdf-pencil-swatch",
      title: name,
      "aria-label": `${name} color`,
      dataset: { color: color.toUpperCase() },
      style: { backgroundColor: color },
      onmousedown: (event) => event.preventDefault(),
      onclick: () => {
        const target = currentColorTarget();
        setToolStyle(target, { color, ...(target === "ink" && { opacity: 1 }) });
        if (activeTool() !== target) {
          setLastPencilTool(target);
          chooseTool(target);
        }
        refreshBar();
      },
    }),
  );

  // Custom color picker swatch — do NOT preventDefault on pointerdown so iPadOS opens the native picker.
  const customInput = h("input", {
    type: "color",
    className: "pdf-pencil-custom-input",
    "aria-label": "Choose any color",
    value: toolStyle(currentColorTarget())?.color ?? "#000000",
  });
  const applyCustomColor = () => {
    const target = currentColorTarget();
    setToolStyle(target, { color: customInput.value, ...(target === "ink" && { opacity: 1 }) });
    if (activeTool() !== target) {
      setLastPencilTool(target);
      chooseTool(target);
    }
    refreshBar();
  };
  customInput.addEventListener("input", applyCustomColor);
  customInput.addEventListener("change", applyCustomColor);
  const customSwatch = h(
    "div",
    { className: "pdf-pencil-swatch custom", title: "Custom color" },
    h("span", { className: "pdf-pencil-custom-inner", "aria-hidden": "true" }),
    customInput,
  );

  barEl.append(...swatches, customSwatch);

  // Pen thickness button (opens popover directly below the top bar)
  const widthDot = h("span", { className: "pdf-pencil-width-dot", "aria-hidden": "true" });
  const widthBtn = h(
    "button",
    {
      type: "button",
      className: "pdf-pencil-btn pdf-pencil-width-btn",
      title: "Pen thickness",
      "aria-label": "Pen thickness",
      "aria-haspopup": "dialog",
      "aria-expanded": "false",
      onmousedown: (event) => event.preventDefault(),
      onclick: () => toggleWidthPopover(),
    },
    widthDot,
  );
  barEl.append(h("div", { className: "pdf-pencil-sep" }), widthBtn);

  barEl.append(h("div", { className: "pdf-pencil-sep" }));

  const undoBtn = iconNode("button", ICON.undo, {
    type: "button",
    className: "pdf-pencil-btn",
    title: "Undo",
    "aria-label": "Undo",
    onmousedown: (event) => event.preventDefault(),
    onclick: () => hostCommand("undo"),
  });
  const redoBtn = iconNode("button", ICON.redo, {
    type: "button",
    className: "pdf-pencil-btn",
    title: "Redo",
    "aria-label": "Redo",
    onmousedown: (event) => event.preventDefault(),
    onclick: () => hostCommand("redo"),
  });
  const saveDot = h("span", { className: "pdf-pencil-dot", "aria-hidden": "true" });
  const saveBtn = iconNode("button", ICON.save, {
    type: "button",
    className: "pdf-pencil-btn pdf-pencil-save",
    title: "Save / Sync",
    "aria-label": "Save and sync",
    onmousedown: (event) => event.preventDefault(),
    onclick: () => hostCommand("workbench.action.files.save"),
  });
  saveBtn.append(saveDot);

  let filesBtn;
  let wsNameEl = null;
  if (globalThis.__PDF_STUDIO_WEB__) {
    wsNameEl = h("span", { className: "pdf-pencil-ws-name" }, "Workspaces");
    filesBtn = iconNode("button", ICON.folder, {
      type: "button",
      className: "pdf-pencil-btn pdf-pencil-ws-btn",
      title: "Workspaces & Files",
      "aria-label": "Workspaces and files",
      onmousedown: (event) => event.preventDefault(),
      onclick: () => {
        closeWidthPopover();
        window.dispatchEvent(new CustomEvent("ps:open-ipad-hub"));
      },
    });
    filesBtn.append(wsNameEl);
    window.pdfStudio?.invoke("shell:get-state").then((st) => {
      if (wsNameEl) {
        wsNameEl.textContent = st?.activeWorkspace?.name || "Workspaces";
      }
    }).catch(() => undefined);
    window.addEventListener("ps:workspace-changed", (event) => {
      if (wsNameEl) {
        wsNameEl.textContent = event.detail?.workspace?.name || "Workspaces";
      }
    });
  } else {
    let holdTimer = 0;
    let held = false;
    filesBtn = iconNode("button", ICON.folder, {
      type: "button",
      className: "pdf-pencil-btn",
      title: "Files (hold for Workspaces)",
      "aria-label": "Open files or hold for workspaces",
      onpointerdown: () => {
        held = false;
        clearTimeout(holdTimer);
        holdTimer = setTimeout(() => {
          held = true;
          window.dispatchEvent(new CustomEvent("ps:open-workspace-picker"));
        }, 450);
      },
      onpointerup: () => clearTimeout(holdTimer),
      onpointercancel: () => clearTimeout(holdTimer),
      onclick: () => {
        if (!held) {
          window.dispatchEvent(new CustomEvent("ps:open-file-picker"));
        }
        held = false;
      },
    });
  }

  barEl.append(undoBtn, redoBtn, saveBtn, filesBtn);
  barEl._toolButtons = toolButtons;
  barEl._swatches = swatches;
  barEl._customSwatch = customSwatch;
  barEl._customInput = customInput;
  barEl._widthBtn = widthBtn;
  barEl._widthDot = widthDot;
  barEl._saveBtn = saveBtn;
  barEl._saveDot = saveDot;

  document.body.append(barEl);
  document.addEventListener(
    "pointerdown",
    (event) => {
      if (widthPopEl && !widthPopEl.contains(event.target) && !widthBtn.contains(event.target)) {
        closeWidthPopover();
      }
    },
    true,
  );
  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && widthPopEl) {
      closeWidthPopover();
    }
  });
  refreshBar();
}

function refreshBar() {
  if (!barEl) {
    return;
  }
  const active = activeTool();
  const readOnly = Boolean(model.readOnlyReason());
  for (const [name, btn] of barEl._toolButtons) {
    const isCurrent = active === name;
    const isArmed = active === "hand" && name === lastPencilTool;
    btn.classList.toggle("active", isCurrent);
    btn.classList.toggle("armed", isArmed);
    btn.setAttribute("aria-pressed", String(isCurrent));
    if (name !== "select") {
      btn.disabled = readOnly;
    }
  }
  const target = currentColorTarget();
  const activeColor = (toolStyle(target)?.color ?? "#000000").toUpperCase();
  let matchedPreset = false;
  for (const sw of barEl._swatches) {
    const match = sw.dataset.color === activeColor;
    if (match) matchedPreset = true;
    sw.classList.toggle("active", match);
    sw.disabled = readOnly;
  }
  barEl._customSwatch.classList.toggle("active", !matchedPreset);
  barEl._customSwatch.style.setProperty("--pdf-custom-swatch", activeColor);
  if (document.activeElement !== barEl._customInput) {
    barEl._customInput.value = activeColor.toLowerCase();
  }
  barEl._customInput.disabled = readOnly;

  const inkWidth = Number(toolStyle("ink")?.width) || 2;
  const dotPx = Math.min(18, Math.max(3, inkWidth * 1.6));
  barEl._widthDot.style.width = `${dotPx}px`;
  barEl._widthDot.style.height = `${dotPx}px`;
  barEl._widthDot.style.backgroundColor = toolStyle("ink")?.color ?? "#000000";
  barEl._widthBtn.disabled = readOnly;

  barEl._saveBtn.dataset.sync = syncState.syncing ? "syncing" : syncState.offline ? "offline" : syncState.dirty ? "dirty" : "clean";
  barEl._saveBtn.title = syncState.syncing
    ? "Syncing…"
    : syncState.offline
      ? syncState.dirty
        ? "Offline — changes saved locally"
        : "Offline"
      : syncState.dirty
        ? "Unsaved changes — tap to save"
        : "Saved";
}

export function setupPencilUi() {
  ensureOpaquePen();
  onToolChange((tool) => {
    if (tool === "ink" || tool === "highlight") {
      lastWritingTool = tool;
    }
    if (["ink", "highlight", "eraser"].includes(tool)) {
      lastPencilTool = tool;
    }
    refreshBar();
  });
  model.onChange(() => refreshBar());
  window.addEventListener("ps:sync-state", (event) => {
    syncState = { ...syncState, ...(event.detail || {}) };
    refreshBar();
  });
  window.addEventListener("online", () => {
    syncState.offline = false;
    refreshBar();
  });
  window.addEventListener("offline", () => {
    syncState.offline = true;
    refreshBar();
  });
  if (isTouchDevice()) {
    mountBar();
  }
}
