/**
 * Multi-page selection, deletion, and rotation inside pdf.js's Pages thumbnail sidebar (`#thumbnailsView`).
 * Supports Shift+click ranges, Cmd/Ctrl+click toggles, hover/active corner checkboxes,
 * a compact action bar inside `#viewsManagerHeader`, right-click context menus, and Delete/Cmd+A/Esc keys.
 */
import * as model from "./annotations.mjs";
import { ICON, h, hostCommand, iconNode, pdfApp, pdfViewer } from "./core.mjs";

const selectedPages = new Set();
let anchorPage = null;
let multiMode = false;

let thumbsContainer = null;
let actionBar = null;
let countLabel = null;
let deleteBtn = null;
let observer = null;

const totalPages = () => pdfViewer()?.pagesCount ?? 0;
const sortedSelected = () => [...selectedPages].sort((a, b) => a - b);

function ensureThumbCheck(thumb) {
  const imageContainer = thumb.querySelector(":scope > .thumbnailImageContainer");
  if (!imageContainer) {
    return;
  }
  const pageNum = Number(thumb.getAttribute("page-number"));
  let btn = imageContainer.querySelector(":scope > .pdf-thumb-check");
  if (!btn) {
    btn = iconNode("button", ICON.check, {
      type: "button",
      className: "pdf-thumb-check",
      tabIndex: -1,
      "aria-label": `Select page ${pageNum}`,
      "aria-pressed": "false",
    });
    imageContainer.append(btn);
  } else {
    btn.setAttribute("aria-label", `Select page ${pageNum}`);
  }
}

function decorateThumbnails() {
  if (!thumbsContainer) {
    return;
  }
  for (const thumb of thumbsContainer.querySelectorAll(":scope > .thumbnail")) {
    ensureThumbCheck(thumb);
  }
  syncVisuals();
}

function syncVisuals() {
  if (!thumbsContainer) {
    return;
  }
  const active = multiMode && selectedPages.size > 0;
  thumbsContainer.classList.toggle("pdf-multi-select", active);
  for (const thumb of thumbsContainer.querySelectorAll(":scope > .thumbnail")) {
    const pageNum = Number(thumb.getAttribute("page-number"));
    const isSelected = active && selectedPages.has(pageNum);
    thumb.classList.toggle("pdf-thumb-selected", isSelected);
    const check = thumb.querySelector(":scope > .thumbnailImageContainer > .pdf-thumb-check");
    if (check) {
      check.setAttribute("aria-pressed", String(isSelected));
    }
  }
  if (actionBar) {
    actionBar.hidden = !active;
    if (active) {
      const count = selectedPages.size;
      const max = totalPages();
      const readOnly = Boolean(model.readOnlyReason());
      countLabel.textContent = `${count} selected`;
      deleteBtn.disabled = readOnly || (max > 0 && count >= max);
      deleteBtn.title = count >= max ? "Cannot delete all pages" : `Delete ${count} selected ${count === 1 ? "page" : "pages"}`;
    }
  }
}

function addRange(fromPage, toPage, { clear = false } = {}) {
  if (clear) {
    selectedPages.clear();
  }
  const start = Math.max(1, Math.min(fromPage, toPage));
  const end = Math.min(totalPages() || Math.max(fromPage, toPage), Math.max(fromPage, toPage));
  for (let p = start; p <= end; p++) {
    selectedPages.add(p);
  }
  multiMode = selectedPages.size > 0;
  syncVisuals();
}

function onThumbClick(event) {
  const target = event.target;
  const check = target.closest?.(".pdf-thumb-check");
  const thumb = target.closest?.(".thumbnail");
  if (check && thumb) {
    event.preventDefault();
    event.stopPropagation();
    const pageNum = Number(thumb.getAttribute("page-number"));
    if (!Number.isInteger(pageNum) || pageNum < 1) {
      return;
    }
    if (event.shiftKey && anchorPage) {
      addRange(anchorPage, pageNum, { clear: false });
    } else if (selectedPages.has(pageNum) && multiMode) {
      selectedPages.delete(pageNum);
      multiMode = selectedPages.size > 0;
      anchorPage = pageNum;
      syncVisuals();
    } else {
      if (!multiMode) {
        selectedPages.clear();
      }
      selectedPages.add(pageNum);
      anchorPage = pageNum;
      multiMode = true;
      syncVisuals();
    }
    return;
  }
  if (!thumb) {
    if (multiMode) {
      clearThumbnailSelection();
    }
    return;
  }
  const pageNum = Number(thumb.getAttribute("page-number"));
  if (!Number.isInteger(pageNum) || pageNum < 1) {
    return;
  }
  if (event.shiftKey) {
    event.preventDefault();
    event.stopPropagation();
    const anchor = anchorPage ?? (pdfViewer()?.currentPageNumber ?? pageNum);
    const keepExisting = event.metaKey || event.ctrlKey;
    addRange(anchor, pageNum, { clear: !keepExisting });
    anchorPage = anchor;
    return;
  }
  if (event.metaKey || event.ctrlKey) {
    event.preventDefault();
    event.stopPropagation();
    if (!multiMode) {
      selectedPages.clear();
    }
    if (selectedPages.has(pageNum)) {
      selectedPages.delete(pageNum);
    } else {
      selectedPages.add(pageNum);
    }
    anchorPage = pageNum;
    multiMode = selectedPages.size > 0;
    syncVisuals();
    return;
  }
  // Plain click: let pdf.js navigate to the page and reset multi-selection.
  selectedPages.clear();
  selectedPages.add(pageNum);
  anchorPage = pageNum;
  multiMode = false;
  syncVisuals();
}

export function setupThumbnails() {
  thumbsContainer = document.getElementById("thumbnailsView");
  const header = document.getElementById("viewsManagerHeader");
  if (!thumbsContainer) {
    return;
  }
  if (header && !actionBar) {
    countLabel = h("span", { className: "pdf-thumbs-count" }, "0 selected");
    deleteBtn = iconNode("button", ICON.trash, {
      type: "button",
      className: "pdf-thumbs-delete",
      onclick: () => deleteSelectedThumbnails(),
    });
    deleteBtn.append(h("span", {}, "Delete"));
    const clearBtn = iconNode("button", ICON.close, {
      type: "button",
      className: "pdf-thumbs-clear",
      title: "Clear selection",
      "aria-label": "Clear page selection",
      onclick: () => clearThumbnailSelection(),
    });
    actionBar = h("div", { className: "pdf-thumbs-bar", hidden: true, role: "toolbar", "aria-label": "Selected pages" }, countLabel, deleteBtn, clearBtn);
    header.append(actionBar);
  }
  thumbsContainer.addEventListener("click", onThumbClick, true);
  observer?.disconnect();
  observer = new MutationObserver((records) => {
    let added = false;
    for (const record of records) {
      if (record.addedNodes.length > 0) {
        for (const node of record.addedNodes) {
          if (node instanceof HTMLElement && (node.classList.contains("thumbnail") || node.querySelector?.(".thumbnail"))) {
            added = true;
            break;
          }
        }
      }
      if (added) {
        break;
      }
    }
    if (added) {
      decorateThumbnails();
    }
  });
  observer.observe(thumbsContainer, { childList: true });
  pdfApp()?.eventBus?.on("thumbnailsloaded", () => {
    clearThumbnailSelection();
    decorateThumbnails();
  });
  model.onChange(() => {
    if (multiMode) {
      syncVisuals();
    }
  });
  decorateThumbnails();
}

export function clearThumbnailSelection() {
  selectedPages.clear();
  anchorPage = null;
  multiMode = false;
  syncVisuals();
}

export function hasThumbnailSelection() {
  return multiMode && selectedPages.size > 0;
}

export function selectAllThumbnails() {
  const count = totalPages();
  if (count <= 0) {
    return;
  }
  selectedPages.clear();
  for (let p = 1; p <= count; p++) {
    selectedPages.add(p);
  }
  anchorPage = 1;
  multiMode = true;
  syncVisuals();
}

export function deleteSelectedThumbnails() {
  const pages = sortedSelected();
  if (!pages.length) {
    return;
  }
  const max = totalPages();
  if (max > 0 && pages.length >= max) {
    window.dispatchEvent(new CustomEvent("ps:toast", { detail: { message: "Cannot delete all pages of a PDF.", kind: "error" } }));
    return;
  }
  clearThumbnailSelection();
  hostCommand("pdf-editor.deletePages", pages);
}

export function thumbnailContextMenu(target) {
  const thumb = target?.closest?.(".thumbnail");
  const pageNum = thumb ? Number(thumb.getAttribute("page-number")) : NaN;
  const max = totalPages();
  const readOnly = Boolean(model.readOnlyReason());
  if (thumb && Number.isInteger(pageNum) && multiMode && selectedPages.size > 1 && selectedPages.has(pageNum)) {
    const pages = sortedSelected();
    return [
      { label: `Delete ${pages.length} Pages`, action: () => deleteSelectedThumbnails(), disabled: readOnly || (max > 0 && pages.length >= max) },
      { label: `Rotate ${pages.length} Pages`, action: () => { clearThumbnailSelection(); hostCommand("pdf-editor.rotatePages", pages, true); }, disabled: readOnly },
      { separator: true },
      { label: "Clear Selection", action: () => clearThumbnailSelection() },
    ];
  }
  if (thumb && Number.isInteger(pageNum) && pageNum >= 1) {
    const rangeItems = [];
    if (pageNum < max) {
      rangeItems.push({ label: `Select Pages ${pageNum}–${max}`, action: () => addRange(pageNum, max, { clear: true }) });
    }
    if (pageNum > 1) {
      rangeItems.push({ label: `Select Pages 1–${pageNum}`, action: () => addRange(1, pageNum, { clear: true }) });
    }
    return [
      { label: `Delete Page ${pageNum}`, action: () => hostCommand("pdf-editor.deletePage", pageNum), disabled: readOnly || max <= 1 },
      { label: `Rotate Page ${pageNum}`, action: () => hostCommand("pdf-editor.rotatePage", pageNum), disabled: readOnly },
      { label: "Move Page Up", action: () => hostCommand("pdf-editor.movePageUp", pageNum), disabled: readOnly || pageNum <= 1 },
      { label: "Move Page Down", action: () => hostCommand("pdf-editor.movePageDown", pageNum), disabled: readOnly || pageNum >= max },
      { label: "Insert Blank Page Before", action: () => hostCommand("pdf-editor.insertBlankPageBefore", pageNum), disabled: readOnly },
      { label: "Insert Blank Page After", action: () => hostCommand("pdf-editor.insertBlankPageAfter", pageNum), disabled: readOnly },
      ...(rangeItems.length ? [{ separator: true }, ...rangeItems] : []),
    ];
  }
  if (multiMode && selectedPages.size > 0) {
    const pages = sortedSelected();
    const label = pages.length === 1 ? "Page" : "Pages";
    return [
      { label: `Delete ${pages.length} ${label}`, action: () => deleteSelectedThumbnails(), disabled: readOnly || (max > 0 && pages.length >= max) },
      { label: `Rotate ${pages.length} ${label}`, action: () => { clearThumbnailSelection(); hostCommand("pdf-editor.rotatePages", pages, true); }, disabled: readOnly },
      { separator: true },
      { label: "Clear Selection", action: () => clearThumbnailSelection() },
    ];
  }
  return [];
}
