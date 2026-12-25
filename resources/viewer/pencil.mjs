/**
 * Touch & Apple Pencil floating pill toolbar for iPad (and any pen device).
 * Appears automatically on touch/tablet devices or the first time a stylus (`pointerType === "pen"`)
 * touches the page, keeping Pen, Highlighter, Eraser, Select, colors, Undo/Redo, Sync, and
 * Files/Workspaces one tap away while keeping fingers free for scroll & pinch-zoom.
 */
import * as model from "./annotations.mjs";
import { ICON, PALETTES, h, hostCommand, iconNode, pref, setPref } from "./core.mjs";
import { activeTool, chooseTool, onToolChange, setToolStyle, toolStyle } from "./tools.mjs";

const PENCIL_TOOLS = [
  ["ink", "Pen", ICON.ink],
  ["highlight", "Highlighter", ICON.highlight],
  ["eraser", "Eraser", ICON.eraser],
  ["select", "Select", ICON.select],
];

let barEl = null;
let lastPencilTool = pref("pencilTool", "ink");
if (!["ink", "highlight", "eraser"].includes(lastPencilTool)) {
  lastPencilTool = "ink";
}
let syncState = { dirty: false, offline: !navigator.onLine, syncing: false };

export const activePencilTool = () => lastPencilTool;

export function setLastPencilTool(tool) {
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

function mountBar() {
  if (barEl) {
    return;
  }
  barEl = h("div", { className: "pdf-pencil-bar", role: "toolbar", "aria-label": "Apple Pencil tools" });
  const toolButtons = new Map();

  for (const [name, label, icon] of PENCIL_TOOLS) {
    const btn = iconNode("button", icon, {
      type: "button",
      className: "pdf-pencil-btn",
      title: label,
      "aria-label": label,
      dataset: { tool: name },
      onpointerdown: (event) => event.preventDefault(),
      onclick: () => {
        if (name !== "select") {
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

  const swatches = PALETTES.markup.map(({ name, color }) =>
    h("button", {
      type: "button",
      className: "pdf-pencil-swatch",
      title: name,
      "aria-label": `${name} color`,
      dataset: { color: color.toUpperCase() },
      style: { backgroundColor: color },
      onpointerdown: (event) => event.preventDefault(),
      onclick: () => {
        const target = currentColorTarget();
        setToolStyle(target, { color });
        if (activeTool() !== target) {
          setLastPencilTool(target);
          chooseTool(target);
        }
        refreshBar();
      },
    }),
  );
  barEl.append(...swatches);

  barEl.append(h("div", { className: "pdf-pencil-sep" }));

  const undoBtn = iconNode("button", ICON.undo, {
    type: "button",
    className: "pdf-pencil-btn",
    title: "Undo",
    "aria-label": "Undo",
    onpointerdown: (event) => event.preventDefault(),
    onclick: () => hostCommand("undo"),
  });
  const redoBtn = iconNode("button", ICON.redo, {
    type: "button",
    className: "pdf-pencil-btn",
    title: "Redo",
    "aria-label": "Redo",
    onpointerdown: (event) => event.preventDefault(),
    onclick: () => hostCommand("redo"),
  });
  const saveDot = h("span", { className: "pdf-pencil-dot", "aria-hidden": "true" });
  const saveBtn = iconNode("button", ICON.save, {
    type: "button",
    className: "pdf-pencil-btn pdf-pencil-save",
    title: "Save / Sync",
    "aria-label": "Save and sync",
    onpointerdown: (event) => event.preventDefault(),
    onclick: () => hostCommand("workbench.action.files.save"),
  });
  saveBtn.append(saveDot);

  let holdTimer = 0;
  let held = false;
  const filesBtn = iconNode("button", ICON.folder, {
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

  barEl.append(undoBtn, redoBtn, saveBtn, filesBtn);
  barEl._toolButtons = toolButtons;
  barEl._swatches = swatches;
  barEl._saveBtn = saveBtn;
  barEl._saveDot = saveDot;

  document.body.append(barEl);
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
    const isArmed = active === "select" && name === lastPencilTool && name !== "select";
    btn.classList.toggle("active", isCurrent);
    btn.classList.toggle("armed", isArmed);
    btn.setAttribute("aria-pressed", String(isCurrent));
    if (name !== "select") {
      btn.disabled = readOnly;
    }
  }
  const target = currentColorTarget();
  const activeColor = (toolStyle(target)?.color ?? "").toUpperCase();
  for (const sw of barEl._swatches) {
    sw.classList.toggle("active", sw.dataset.color === activeColor);
    sw.disabled = readOnly;
  }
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
  onToolChange((tool) => {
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
