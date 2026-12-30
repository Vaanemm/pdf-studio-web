/**
 * Touch & Apple Pencil floating pill toolbar for iPad (and any pen device).
 * Docked at the top of the viewport, keeping Pen (100% opaque, variable thickness), Highlighter,
 * Eraser, Select, Black + preset + custom colors, Undo/Redo, Sync, and Files/Workspaces one tap away
 * while leaving fingers free for scrolling and pinch-zooming.
 */
import * as model from "./annotations.mjs";
import { ICON, PALETTES, h, hostCommand, iconNode, pref, setPref } from "./core.mjs";
import { pasteImageBlob, pickPicture } from "./insert.mjs";
import { hasLassoSelection, lassoSelectionStyle, onLassoChange, recolorLassoSelection, selectSingleForLasso, setLassoSelectionDashed, setLassoSelectionWidth } from "./lasso.mjs";
import { ERASER_SIZES, activeTool, chooseTool, eraserSize, onToolChange, setEraserSize, setToolStyle, toolStyle } from "./tools.mjs";

const PENCIL_TOOLS = [
  ["ink", "Pen", ICON.ink],
  ["shape", "Shapes & Straight Lines", ICON.shape],
  ["highlight", "Highlighter", ICON.highlight],
  ["eraser", "Eraser", ICON.eraser],
  ["lasso", "Lasso", ICON.lasso],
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
let widthPopMode = null;
let imagePopEl = null;
let lastPencilTool = pref("pencilTool", "ink");
if (!["ink", "shape", "highlight", "marker", "eraser", "lasso"].includes(lastPencilTool)) {
  lastPencilTool = "ink";
}
let lastWritingTool = pref("pencilWritingTool", "ink");
if (!["ink", "shape", "highlight", "marker"].includes(lastWritingTool)) {
  lastWritingTool = "ink";
}
let syncState = { dirty: false, offline: !navigator.onLine, authExpired: false, syncing: false, pendingSync: false, remoteUpdate: false, isDrive: false, unbaked: false, baking: false };
let palmLock = Boolean(pref("palmLock", false));

export const isPalmLockEnabled = () => palmLock;

function applyPalmLockClass() {
  document.getElementById("viewerContainer")?.classList.toggle("pdf-palm-lock", palmLock);
}

export const activePencilTool = () => lastPencilTool;
export const previousWritingTool = () => lastWritingTool;

export function setLastPencilTool(tool) {
  if (tool === "ink" || tool === "shape" || tool === "highlight" || tool === "marker") {
    lastWritingTool = tool;
    setPref("pencilWritingTool", tool);
  }
  if (["ink", "shape", "highlight", "marker", "eraser", "lasso"].includes(tool) && lastPencilTool !== tool) {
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
  if ((toolStyle("shape")?.opacity ?? 1) < 1) {
    setToolStyle("shape", { opacity: 1 });
  }
}

function isTouchDevice() {
  return Boolean(window.matchMedia?.("(pointer: coarse)")?.matches || navigator.maxTouchPoints > 1);
}

function currentColorTarget() {
  const active = activeTool();
  if (active === "ink" || active === "shape" || active === "arrow" || active === "highlight" || active === "marker") {
    return active;
  }
  if (lastPencilTool === "ink" || lastPencilTool === "shape" || lastPencilTool === "highlight" || lastPencilTool === "marker") {
    return lastPencilTool;
  }
  return "ink";
}

function currentWidthTarget() {
  const active = activeTool();
  if (active === "ink" || active === "shape" || active === "arrow") {
    return active;
  }
  if (lastPencilTool === "shape") {
    return "shape";
  }
  return "ink";
}

function isEraserWidthMode() {
  const active = activeTool();
  return active === "eraser" || (active === "hand" && lastPencilTool === "eraser");
}

function closeWidthPopover() {
  widthPopEl?.remove();
  widthPopEl = null;
  widthPopMode = null;
  barEl?._widthBtn?.setAttribute("aria-expanded", "false");
}

function closeImagePopover() {
  imagePopEl?.remove();
  imagePopEl = null;
  barEl?._toolButtons?.get("image")?.setAttribute("aria-expanded", "false");
}

function toggleImagePopover() {
  if (imagePopEl) {
    closeImagePopover();
    return;
  }
  closeWidthPopover();
  const anchor = barEl?._toolButtons?.get("image");
  if (!anchor) return;

  imagePopEl = h("div", { className: "pdf-pencil-image-pop", role: "menu", "aria-label": "Add image" });

  const pasteIcon = h("span", { className: "pdf-pencil-menu-icon", "aria-hidden": "true" });
  pasteIcon.innerHTML = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="3" width="9" height="11" rx="1.5"/><path d="M6 3V2a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1"/><path d="M6 8h4M6 10.5h3"/></svg>`;

  const pasteBtn = h(
    "button",
    {
      type: "button",
      className: "pdf-pencil-menu-btn",
      role: "menuitem",
      onmousedown: (event) => event.preventDefault(),
      onclick: () => {
        if (!navigator.clipboard?.read) {
          closeImagePopover();
          window.dispatchEvent(new CustomEvent("ps:toast", { detail: { message: "Clipboard paste unavailable — use Cmd+V or Choose Photo" } }));
          return;
        }
        // Must invoke navigator.clipboard.read() synchronously inside onclick for iPadOS Safari activation.
        const readPromise = navigator.clipboard.read();
        closeImagePopover();
        (async () => {
          try {
            const items = await readPromise;
            const pickType = (types) =>
              types.includes("image/png")
                ? "image/png"
                : types.includes("image/jpeg")
                  ? "image/jpeg"
                  : types.find((t) => t.startsWith("image/"));
            let blob = null;
            for (const item of items) {
              const imgType = pickType(item.types);
              if (imgType) {
                blob = await item.getType(imgType);
                break;
              }
            }
            if (!blob) {
              window.dispatchEvent(new CustomEvent("ps:toast", { detail: { message: "No image in clipboard" } }));
              return;
            }
            const ok = await pasteImageBlob(blob);
            if (ok) {
              const pastedId = model.selectedId();
              chooseTool("lasso");
              if (pastedId) {
                selectSingleForLasso(pastedId);
              }
              window.dispatchEvent(new CustomEvent("ps:toast", { detail: { message: "Pasted image from clipboard" } }));
            } else {
              window.dispatchEvent(new CustomEvent("ps:toast", { detail: { message: "Could not paste image" } }));
            }
          } catch {
            window.dispatchEvent(new CustomEvent("ps:toast", { detail: { message: "No image in clipboard" } }));
          } finally {
            refreshBar();
          }
        })();
      },
    },
    pasteIcon,
    h("span", {}, "Paste from Clipboard"),
  );

  const fileIcon = iconNode("span", ICON.image, { className: "pdf-pencil-menu-icon", "aria-hidden": "true" });
  const fileBtn = h(
    "button",
    {
      type: "button",
      className: "pdf-pencil-menu-btn",
      role: "menuitem",
      onmousedown: (event) => event.preventDefault(),
      onclick: async () => {
        closeImagePopover();
        const ok = await pickPicture();
        if (ok) {
          if (activeTool() !== "image") {
            chooseTool("image");
          }
          window.dispatchEvent(new CustomEvent("ps:toast", { detail: { message: "Tap page to place image" } }));
        }
        refreshBar();
      },
    },
    fileIcon,
    h("span", {}, "Choose Photo / File…"),
  );

  imagePopEl.append(pasteBtn, fileBtn);
  const btnRect = anchor.getBoundingClientRect();
  const barRect = barEl.getBoundingClientRect();
  document.body.append(imagePopEl);
  const popRect = imagePopEl.getBoundingClientRect();
  const left = Math.max(8, Math.min(btnRect.left + btnRect.width / 2 - popRect.width / 2, window.innerWidth - popRect.width - 8));
  imagePopEl.style.left = `${left}px`;
  imagePopEl.style.top = `${barRect.bottom + 8}px`;
  anchor.setAttribute("aria-expanded", "true");
}

function toggleWidthPopover() {
  if (widthPopEl) {
    closeWidthPopover();
    return;
  }
  closeImagePopover();
  if (!barEl?._widthBtn) return;

  const lassoActive = activeTool() === "lasso" && hasLassoSelection();
  const eraserMode = !lassoActive && isEraserWidthMode();
  widthPopMode = eraserMode ? "eraser" : "pen";

  if (eraserMode) {
    const currentSize = eraserSize();
    widthPopEl = h("div", { className: "pdf-pencil-width-pop pdf-pencil-eraser-pop", role: "dialog", "aria-label": "Eraser size" });

    const readout = h("span", { className: "pdf-pencil-width-value" }, `${currentSize} px`);
    const slider = h("input", {
      type: "range",
      className: "pdf-pencil-width-slider",
      min: "6",
      max: "80",
      step: "1",
      value: String(currentSize),
      "aria-label": "Eraser size slider",
    });

    const previewCircle = h("span", {
      className: "pdf-eraser-preview-circle",
      style: { width: `${currentSize}px`, height: `${currentSize}px` },
    });
    const previewBox = h("div", { className: "pdf-eraser-preview-box", "aria-hidden": "true" }, previewCircle);

    const chips = ERASER_SIZES.map((w) => {
      const ringSize = Math.round(6 + ((w - 8) / 64) * 18);
      const btn = h(
        "button",
        {
          type: "button",
          className: `pdf-pencil-width-chip pdf-eraser-chip${Math.abs(w - currentSize) < 1 ? " active" : ""}`,
          title: `${w} px`,
          "aria-label": `${w} px`,
          onclick: () => applyEraserSize(w),
        },
        h("span", { className: "pdf-eraser-chip-ring", style: { width: `${ringSize}px`, height: `${ringSize}px` } }),
      );
      btn.dataset.size = String(w);
      return btn;
    });

    const applyEraserSize = (value) => {
      const size = Math.round(Math.max(6, Math.min(80, Number(value) || 24)));
      setEraserSize(size);
      if (activeTool() !== "eraser") {
        setLastPencilTool("eraser");
        chooseTool("eraser");
      }
      slider.value = String(size);
      readout.textContent = `${size} px`;
      previewCircle.style.width = `${size}px`;
      previewCircle.style.height = `${size}px`;
      for (const chip of chips) {
        chip.classList.toggle("active", Math.abs(Number(chip.dataset.size) - size) < 1);
      }
      refreshBar();
    };

    slider.addEventListener("input", () => applyEraserSize(slider.value));

    widthPopEl.append(
      h("div", { className: "pdf-pencil-width-chips" }, ...chips),
      previewBox,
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
    return;
  }

  const widthTarget = currentWidthTarget();
  const currentWidth = (lassoActive ? lassoSelectionStyle().width : null) ?? (Number(toolStyle(widthTarget)?.width) || 2);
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
    if (activeTool() === "lasso" && hasLassoSelection()) {
      setLassoSelectionWidth(width);
      slider.value = String(width);
      readout.textContent = `${width} pt`;
      for (const chip of chips) {
        chip.classList.toggle("active", Math.abs(Number(chip.dataset.width) - width) < 0.05);
      }
      refreshBar();
      return;
    }
    const target = currentWidthTarget();
    setToolStyle(target, { width, opacity: 1 });
    if (activeTool() !== target) {
      setLastPencilTool(target);
      chooseTool(target);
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

  const initialLassoStyle = lassoActive ? lassoSelectionStyle() : null;
  const supportsDash = lassoActive ? initialLassoStyle.hasDashable : (widthTarget === "ink" || widthTarget === "shape");
  if (supportsDash) {
    const isDashedInit = lassoActive
      ? (!initialLassoStyle.mixedDashed && Boolean(initialLassoStyle.dashed))
      : Boolean(toolStyle(widthTarget)?.dashed);
    const isSolidInit = lassoActive ? (!initialLassoStyle.mixedDashed && !initialLassoStyle.dashed) : !isDashedInit;
    const solidBtn = h(
      "button",
      {
        type: "button",
        className: `pdf-pencil-dash-btn${isSolidInit ? " active" : ""}`,
        title: "Solid line",
        "aria-label": "Solid line",
        "aria-pressed": String(isSolidInit),
        onclick: () => applyDashed(false),
      },
      iconNode(
        "span",
        `<svg viewBox="0 0 28 10" width="24" height="10" aria-hidden="true"><line x1="2" y1="5" x2="26" y2="5" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>`,
        { className: "pdf-pencil-dash-icon", "aria-hidden": "true" },
      ),
      h("span", {}, "Solid"),
    );
    const dashedBtn = h(
      "button",
      {
        type: "button",
        className: `pdf-pencil-dash-btn${isDashedInit ? " active" : ""}`,
        title: "Dashed line",
        "aria-label": "Dashed line",
        "aria-pressed": String(isDashedInit),
        onclick: () => applyDashed(true),
      },
      iconNode(
        "span",
        `<svg viewBox="0 0 28 10" width="24" height="10" aria-hidden="true"><line x1="2" y1="5" x2="26" y2="5" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-dasharray="5 4"/></svg>`,
        { className: "pdf-pencil-dash-icon", "aria-hidden": "true" },
      ),
      h("span", {}, "Dashed"),
    );
    const applyDashed = (dashed) => {
      solidBtn.classList.toggle("active", !dashed);
      solidBtn.setAttribute("aria-pressed", String(!dashed));
      dashedBtn.classList.toggle("active", dashed);
      dashedBtn.setAttribute("aria-pressed", String(dashed));
      if (activeTool() === "lasso" && hasLassoSelection()) {
        setLassoSelectionDashed(dashed);
        refreshBar();
        return;
      }
      const target = currentWidthTarget();
      setToolStyle(target, { dashed, opacity: 1 });
      if (activeTool() !== target) {
        setLastPencilTool(target);
        chooseTool(target);
      }
      refreshBar();
    };
    widthPopEl.append(h("div", { className: "pdf-pencil-dash-row", role: "group", "aria-label": "Stroke style" }, solidBtn, dashedBtn));
  }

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

  const toolsToShow = globalThis.__PDF_STUDIO_WEB__ ? PENCIL_TOOLS.filter(([name]) => name !== "select") : PENCIL_TOOLS;
  for (const [name, label, icon] of toolsToShow) {
    const btn = iconNode("button", icon, {
      type: "button",
      className: "pdf-pencil-btn",
      title: label,
      "aria-label": label,
      dataset: { tool: name },
      onmousedown: (event) => event.preventDefault(),
      onclick: async () => {
        if (name === "image") {
          if (globalThis.__PDF_STUDIO_WEB__) {
            toggleImagePopover();
            return;
          }
          closeWidthPopover();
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
        closeWidthPopover();
        closeImagePopover();
        if (name === "ink" || name === "shape") {
          ensureOpaquePen();
        }
        if (name === "ink" || name === "shape" || name === "highlight" || name === "marker" || name === "eraser" || name === "lasso") {
          setLastPencilTool(name);
        }
        if (activeTool() !== name) {
          chooseTool(name);
        }
        refreshBar();
      },
    });
    if (name === "image" && globalThis.__PDF_STUDIO_WEB__) {
      btn.setAttribute("aria-haspopup", "menu");
      btn.setAttribute("aria-expanded", "false");
    }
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
        if (activeTool() === "lasso" && hasLassoSelection()) {
          recolorLassoSelection(color);
          refreshBar();
          return;
        }
        const target = currentColorTarget();
        setToolStyle(target, { color, ...(target !== "highlight" && target !== "marker" && { opacity: 1 }) });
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
    if (activeTool() === "lasso" && hasLassoSelection()) {
      recolorLassoSelection(customInput.value);
      refreshBar();
      return;
    }
    const target = currentColorTarget();
    setToolStyle(target, { color: customInput.value, ...(target !== "highlight" && target !== "marker" && { opacity: 1 }) });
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
  const palmLockBtn = iconNode("button", ICON.palmLock, {
    type: "button",
    className: "pdf-pencil-btn pdf-pencil-palmlock",
    title: "Palm lock",
    "aria-label": "Toggle palm lock",
    "aria-pressed": String(palmLock),
    onmousedown: (event) => event.preventDefault(),
    onclick: () => {
      palmLock = !palmLock;
      setPref("palmLock", palmLock);
      applyPalmLockClass();
      refreshBar();
      window.dispatchEvent(
        new CustomEvent("ps:toast", {
          detail: {
            message: palmLock ? "Palm lock ON — use 2 fingers to scroll & zoom" : "Palm lock OFF — 1-finger scroll enabled",
          },
        }),
      );
    },
  });
  barEl.append(h("div", { className: "pdf-pencil-sep" }), widthBtn, palmLockBtn);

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
  let saveBtn = null;
  let saveDot = null;
  let syncStatusEl = null;
  let filesBtn;
  let wsNameEl = null;
  if (globalThis.__PDF_STUDIO_WEB__) {
    const syncDot = h("span", { className: "pdf-pencil-dot", "aria-hidden": "true" });
    syncStatusEl = iconNode("button", ICON.synced, {
      type: "button",
      className: "pdf-pencil-btn pdf-pencil-sync-status",
      title: "Synced",
      "aria-label": "Synced",
      dataset: { state: "synced" },
      onmousedown: (event) => event.preventDefault(),
      onclick: () => {
        const isBusy = Boolean(syncState.syncing || syncState.baking || syncState.pendingSync);
        if (isBusy) return;
        if (syncState.dirty) {
          if (syncState.offline) {
            window.dispatchEvent(
              new CustomEvent("ps:toast", { detail: { message: "Offline — changes are saved locally and will sync when back online" } }),
            );
          } else if (syncState.isDrive) {
            window.pdfStudio?.invoke("shell:save-active");
          }
        } else if (syncState.remoteUpdate && syncState.isDrive) {
          window.pdfStudio?.invoke("shell:refresh-drive");
        }
      },
    });
    syncStatusEl.append(syncDot);
    syncStatusEl._dot = syncDot;
    wsNameEl = h("span", { className: "pdf-pencil-ws-name" }, "Workspaces");
    filesBtn = iconNode("button", ICON.folder, {
      type: "button",
      className: "pdf-pencil-btn pdf-pencil-ws-btn",
      title: "Workspaces & Files",
      "aria-label": "Workspaces and files",
      onmousedown: (event) => event.preventDefault(),
      onclick: () => {
        closeWidthPopover();
        closeImagePopover();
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
    saveDot = h("span", { className: "pdf-pencil-dot", "aria-hidden": "true" });
    saveBtn = iconNode("button", ICON.save, {
      type: "button",
      className: "pdf-pencil-btn pdf-pencil-save",
      title: "Save / Sync",
      "aria-label": "Save and sync",
      onmousedown: (event) => event.preventDefault(),
      onclick: () => hostCommand("workbench.action.files.save"),
    });
    saveBtn.append(saveDot);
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

  barEl.append(undoBtn, redoBtn, ...(saveBtn ? [saveBtn] : []), ...(syncStatusEl ? [syncStatusEl] : []), filesBtn);
  barEl._toolButtons = toolButtons;
  barEl._swatches = swatches;
  barEl._customSwatch = customSwatch;
  barEl._customInput = customInput;
  barEl._widthBtn = widthBtn;
  barEl._widthDot = widthDot;
  barEl._palmLockBtn = palmLockBtn;
  barEl._saveBtn = saveBtn;
  barEl._saveDot = saveDot;
  barEl._syncStatusEl = syncStatusEl;

  document.body.append(barEl);
  applyPalmLockClass();
  document.addEventListener(
    "pointerdown",
    (event) => {
      if (widthPopEl && !widthPopEl.contains(event.target) && !widthBtn.contains(event.target)) {
        closeWidthPopover();
      }
      const imageBtn = toolButtons.get("image");
      if (imagePopEl && !imagePopEl.contains(event.target) && !imageBtn?.contains(event.target)) {
        closeImagePopover();
      }
    },
    true,
  );
  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      if (widthPopEl) closeWidthPopover();
      if (imagePopEl) closeImagePopover();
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
  const lassoActive = active === "lasso" && hasLassoSelection();
  const lassoStyle = lassoActive ? lassoSelectionStyle() : null;
  const target = currentColorTarget();
  const activeColor = (lassoActive ? (lassoStyle.color ?? "#000000") : (toolStyle(target)?.color ?? "#000000")).toUpperCase();
  let matchedPreset = false;
  for (const sw of barEl._swatches) {
    const match = !(lassoActive && lassoStyle.mixedColor) && sw.dataset.color === activeColor;
    if (match) matchedPreset = true;
    sw.classList.toggle("active", match);
    sw.disabled = readOnly;
  }
  barEl._customSwatch.classList.toggle("active", !matchedPreset && !(lassoActive && lassoStyle.mixedColor));
  barEl._customSwatch.style.setProperty("--pdf-custom-swatch", activeColor);
  if (document.activeElement !== barEl._customInput) {
    barEl._customInput.value = activeColor.toLowerCase();
  }
  barEl._customInput.disabled = readOnly;

  const eraserMode = !lassoActive && isEraserWidthMode();
  if (eraserMode) {
    const eSize = eraserSize();
    const ringPx = Math.min(22, Math.max(6, Math.round(5 + (eSize / 80) * 17)));
    barEl._widthDot.classList.add("is-eraser");
    barEl._widthDot.style.width = `${ringPx}px`;
    barEl._widthDot.style.height = `${ringPx}px`;
    barEl._widthDot.style.backgroundColor = "";
    barEl._widthBtn.classList.remove("is-dashed");
    barEl._widthBtn.title = `Eraser size (${eSize} px)`;
    barEl._widthBtn.setAttribute("aria-label", "Eraser size");
  } else {
    barEl._widthDot.classList.remove("is-eraser");
    const widthTarget = currentWidthTarget();
    const isDashed = lassoActive
      ? (!lassoStyle.mixedDashed && Boolean(lassoStyle.dashed))
      : ((widthTarget === "ink" || widthTarget === "shape") && Boolean(toolStyle(widthTarget)?.dashed));
    barEl._widthBtn.classList.toggle("is-dashed", isDashed);
    barEl._widthBtn.title = isDashed ? "Pen thickness (dashed)" : "Pen thickness";
    barEl._widthBtn.setAttribute("aria-label", isDashed ? "Pen thickness (dashed)" : "Pen thickness");
    const inkWidth = (lassoActive ? lassoStyle.width : null) ?? (Number(toolStyle(widthTarget)?.width) || 2);
    const dotPx = Math.min(18, Math.max(3, inkWidth * 1.6));
    barEl._widthDot.style.width = `${dotPx}px`;
    barEl._widthDot.style.height = `${dotPx}px`;
    barEl._widthDot.style.backgroundColor = lassoActive ? (lassoStyle.color ?? "#000000") : (toolStyle(widthTarget)?.color ?? "#000000");
  }
  barEl._widthBtn.disabled = readOnly;

  if (barEl._palmLockBtn) {
    barEl._palmLockBtn.classList.toggle("active", palmLock);
    barEl._palmLockBtn.setAttribute("aria-pressed", String(palmLock));
    barEl._palmLockBtn.title = palmLock
      ? "Palm lock ON (2-finger scroll only)"
      : "Palm lock OFF (tap to block 1-finger scroll while writing)";
  }

  if (barEl._saveBtn) {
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

  if (barEl._syncStatusEl) {
    const isBusy = Boolean(syncState.syncing || syncState.baking || syncState.pendingSync);
    const needsSync = !isBusy && Boolean(syncState.dirty);
    const state = isBusy ? "syncing" : needsSync ? "unsynced" : "synced";
    if (barEl._syncStatusEl.dataset.state !== state) {
      barEl._syncStatusEl.dataset.state = state;
      barEl._syncStatusEl.innerHTML =
        state === "syncing" ? ICON.syncSpinner : state === "unsynced" ? ICON.syncAlert : ICON.synced;
      barEl._syncStatusEl.append(barEl._syncStatusEl._dot);
    }
    barEl._syncStatusEl.dataset.update = !isBusy && syncState.remoteUpdate ? "available" : "";
    const label = isBusy
      ? syncState.baking
        ? "Saving to PDF…"
        : "Syncing…"
      : state === "unsynced"
        ? syncState.offline
          ? "Saved offline — will sync when online"
          : syncState.authExpired
            ? "Drive session expired — tap to reconnect & sync"
            : "Not synced to Drive — tap to sync now"
        : syncState.remoteUpdate
          ? "Synced (newer version on Drive — tap to refresh)"
          : syncState.isDrive
            ? "Synced to Google Drive"
            : "Saved";
    barEl._syncStatusEl.title = label;
    barEl._syncStatusEl.setAttribute("aria-label", label);
  }
}

export function setupPencilUi() {
  ensureOpaquePen();
  applyPalmLockClass();
  if (globalThis.__PDF_STUDIO_WEB__ && activeTool() === "select") {
    chooseTool(lastPencilTool);
  }
  onToolChange((tool) => {
    if (globalThis.__PDF_STUDIO_WEB__ && tool === "select") {
      chooseTool(lastPencilTool);
      return;
    }
    if (tool === "ink" || tool === "shape" || tool === "highlight" || tool === "marker") {
      lastWritingTool = tool;
    }
    if (["ink", "shape", "highlight", "marker", "eraser", "lasso"].includes(tool)) {
      lastPencilTool = tool;
    }
    if (widthPopEl && (isEraserWidthMode() ? "eraser" : "pen") !== widthPopMode) {
      closeWidthPopover();
    }
    refreshBar();
  });
  onLassoChange(() => refreshBar());
  model.onChange((reason) => {
    if (reason !== "draft") {
      refreshBar();
    }
  });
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
