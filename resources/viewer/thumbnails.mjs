/**
 * Multi-page selection, deletion, and rotation inside pdf.js's Pages thumbnail sidebar (`#thumbnailsView`).
 * Supports Shift+click ranges, Cmd/Ctrl+click toggles, hover/active corner checkboxes,
 * a compact action bar inside `#viewsManagerHeader`, right-click context menus, and Delete/Cmd+A/Esc keys.
 */
import * as model from "./annotations.mjs";
import { ICON, h, hostCommand, iconNode, pdfApp, pdfViewer } from "./core.mjs";
import { renderAnnotationsInto, svg, viewportKey } from "./layers.mjs";
import {
  LAYOUT_OPTIONS,
  PAPER_OPTIONS,
  SPACING_OPTIONS,
  layoutLabel,
  layoutPreviewSvg,
  loadTemplatePrefs,
  saveTemplatePrefs,
} from "./page-templates.mjs";
import { closeMenu, openPopover } from "./ui.mjs";

const ADD_PAGE_PREFS_KEY = "ps_add_page_prefs_v1";
const DEFAULT_ADD_PAGE_PREFS = {
  layout: "blank",
  paper: "white",
  spacing: "medium",
  size: "match",
};
const ADD_SIZE_CHOICES = [
  { id: "match", label: "Match" },
  { id: "a4", label: "A4" },
  { id: "letter", label: "Letter" },
  { id: "slide", label: "16:9" },
];

let addPrefs = loadTemplatePrefs(ADD_PAGE_PREFS_KEY, DEFAULT_ADD_PAGE_PREFS);

const selectedPages = new Set();
let anchorPage = null;
let multiMode = false;

let thumbsContainer = null;
let addBar = null;
let addMainBtn = null;
let addOptsBtn = null;
let addTagEl = null;
let actionBar = null;
let countLabel = null;
let deleteBtn = null;
let observer = null;

const thumbOverlays = new Map();
const visibleThumbPages = new Set();
let thumbIo = null;
let thumbRenderRaf = 0;
const pendingThumbPages = new Set();
let pendingAllVisibleThumbs = false;
const THUMB_ROOT_MARGIN_PX = 320;

const isThumbsSidebarOpen = () =>
  Boolean(thumbsContainer && !thumbsContainer.classList.contains("hidden") && pdfApp()?.viewsManager?.visibleView === 1);

function thumbnailViewport(pageIndex) {
  const thumbView = pdfApp()?.pdfThumbnailViewer?.getThumbnail(pageIndex);
  if (thumbView?.pdfPage && thumbView.viewport) {
    return thumbView.viewport;
  }
  const pageView = pdfViewer()?.getPageView(pageIndex);
  if (pageView?.pdfPage && pageView.viewport) {
    return pageView.viewport.clone({ scale: 1 });
  }
  return thumbView?.viewport ?? null;
}

function ensureThumbOverlay(thumb) {
  const imageContainer = thumb.querySelector(":scope > .thumbnailImageContainer");
  const pageNum = Number(thumb.getAttribute("page-number"));
  if (!imageContainer || !Number.isInteger(pageNum) || pageNum < 1) {
    return;
  }
  const pageIndex = pageNum - 1;
  const existing = thumbOverlays.get(pageIndex);
  if (existing && existing.imageContainer === imageContainer && existing.root.parentNode === imageContainer) {
    return;
  }
  existing?.root.remove();
  const image = h("div", { className: "pdf-image-layer" });
  const markup = svg("svg", { className: "pdf-markup-layer", preserveAspectRatio: "none" });
  const draw = svg("svg", { className: "pdf-draw-layer", preserveAspectRatio: "none" });
  const ui = h("div", { className: "pdf-ui-layer" });
  const root = h("div", { className: "pdf-thumb-annotations", "aria-hidden": "true" }, image, markup, draw, ui);
  const check = imageContainer.querySelector(":scope > .pdf-thumb-check");
  if (check) {
    imageContainer.insertBefore(root, check);
  } else {
    imageContainer.append(root);
  }
  const entry = { thumb, imageContainer, root, image, markup, draw, ui, viewportKey: null, dirty: true };
  thumbOverlays.set(pageIndex, entry);
  thumbIo?.observe(thumb);
}

function collectVisiblePagesFallback() {
  const result = new Set();
  const scrollRoot = thumbsContainer?.parentElement;
  if (!scrollRoot) {
    return result;
  }
  const sr = scrollRoot.getBoundingClientRect();
  if (sr.width <= 0 && sr.height <= 0) {
    return result;
  }
  const top = sr.top - THUMB_ROOT_MARGIN_PX;
  const bottom = sr.bottom + THUMB_ROOT_MARGIN_PX;
  for (const [pageIndex, entry] of thumbOverlays) {
    const rect = entry.thumb.getBoundingClientRect();
    if (rect.bottom >= top && rect.top <= bottom) {
      result.add(pageIndex);
    }
  }
  return result;
}

function scheduleThumbAnnotationsRender(pages = null) {
  if (!isThumbsSidebarOpen()) {
    return;
  }
  if (pages === null) {
    pendingAllVisibleThumbs = true;
  } else {
    for (const p of pages) {
      pendingThumbPages.add(p);
    }
  }
  if (thumbRenderRaf) {
    return;
  }
  thumbRenderRaf = requestAnimationFrame(flushThumbAnnotations);
}

function flushThumbAnnotations() {
  thumbRenderRaf = 0;
  const allVisible = pendingAllVisibleThumbs;
  const queuedPages = [...pendingThumbPages];
  pendingAllVisibleThumbs = false;
  pendingThumbPages.clear();
  if (!isThumbsSidebarOpen()) {
    return;
  }
  const visible = visibleThumbPages.size > 0 ? visibleThumbPages : collectVisiblePagesFallback();
  const candidates = allVisible ? visible : queuedPages.filter((pageIndex) => visible.has(pageIndex));
  const targets = [];
  for (const pageIndex of candidates) {
    const entry = thumbOverlays.get(pageIndex);
    if (!entry) {
      continue;
    }
    const vp = thumbnailViewport(pageIndex);
    const key = viewportKey(vp);
    if (entry.dirty || key !== entry.viewportKey) {
      targets.push({ pageIndex, entry, vp, key });
    }
  }
  if (!targets.length) {
    return;
  }
  const byPage = new Map();
  for (const a of model.threads()) {
    let list = byPage.get(a.page);
    if (!list) {
      list = [];
      byPage.set(a.page, list);
    }
    list.push(a);
  }
  for (const { pageIndex, entry, vp, key } of targets) {
    renderAnnotationsInto(entry, pageIndex, vp, byPage.get(pageIndex) ?? []);
    entry.viewportKey = key;
    entry.dirty = false;
  }
}

function invalidateThumbOverlays(pages = null, { resetViewport = false } = {}) {
  if (pages === null) {
    for (const entry of thumbOverlays.values()) {
      entry.dirty = true;
      if (resetViewport) {
        entry.viewportKey = null;
      }
    }
    if (isThumbsSidebarOpen()) {
      scheduleThumbAnnotationsRender(null);
    }
    return;
  }
  for (const pageIndex of pages) {
    const entry = thumbOverlays.get(pageIndex);
    if (entry) {
      entry.dirty = true;
      if (resetViewport) {
        entry.viewportKey = null;
      }
    }
  }
  if (isThumbsSidebarOpen()) {
    scheduleThumbAnnotationsRender(pages);
  }
}

function resetThumbOverlays() {
  if (thumbRenderRaf) {
    cancelAnimationFrame(thumbRenderRaf);
    thumbRenderRaf = 0;
  }
  pendingThumbPages.clear();
  pendingAllVisibleThumbs = false;
  visibleThumbPages.clear();
  thumbIo?.disconnect();
  for (const entry of thumbOverlays.values()) {
    entry.root.remove();
  }
  thumbOverlays.clear();
  if (!thumbsContainer || typeof IntersectionObserver !== "function") {
    thumbIo = null;
    return;
  }
  thumbIo = new IntersectionObserver(
    (entries) => {
      const toRender = [];
      for (const ioEntry of entries) {
        const pageNum = Number(ioEntry.target.getAttribute("page-number"));
        if (!Number.isInteger(pageNum) || pageNum < 1) {
          continue;
        }
        const pageIndex = pageNum - 1;
        if (ioEntry.isIntersecting) {
          visibleThumbPages.add(pageIndex);
          const entry = thumbOverlays.get(pageIndex);
          if (entry && (entry.dirty || viewportKey(thumbnailViewport(pageIndex)) !== entry.viewportKey)) {
            toRender.push(pageIndex);
          }
        } else {
          visibleThumbPages.delete(pageIndex);
        }
      }
      if (toRender.length) {
        scheduleThumbAnnotationsRender(toRender);
      }
    },
    { root: thumbsContainer.parentElement, rootMargin: `${THUMB_ROOT_MARGIN_PX}px 0px` },
  );
}

const totalPages = () => pdfViewer()?.pagesCount ?? 0;
const sortedSelected = () => [...selectedPages].sort((a, b) => a - b);
const defaultInsertAnchor = () =>
  multiMode && selectedPages.size > 0
    ? Math.max(...selectedPages)
    : (pdfViewer()?.currentPageNumber || totalPages() || 1);

function syncAddBar() {
  if (!addBar || !thumbsContainer) {
    return;
  }
  const thumbsHidden = thumbsContainer.classList.contains("hidden");
  const count = totalPages();
  addBar.hidden = thumbsHidden || count <= 0;
  const readOnly = Boolean(model.readOnlyReason());
  if (addMainBtn) {
    addMainBtn.disabled = readOnly;
    addMainBtn.title = readOnly
      ? "Cannot add pages to a read-only PDF"
      : `Add ${layoutLabel(addPrefs.layout).toLowerCase()} page after current page (⌥N)`;
  }
  if (addOptsBtn) {
    addOptsBtn.disabled = readOnly;
    addOptsBtn.title = readOnly ? "Cannot add pages to a read-only PDF" : "Add page options";
  }
  if (addTagEl) {
    addTagEl.textContent = layoutLabel(addPrefs.layout);
  }
}

export function addPageWithCurrentTemplate() {
  if (!pdfViewer()?.pdfDocument || model.readOnlyReason()) {
    return;
  }
  runInsertPage(defaultInsertAnchor(), "after", { ...addPrefs, count: 1 });
}

function runInsertPage(anchor, position, opts) {
  const max = totalPages();
  const safeAnchor = Math.max(1, Math.min(max || 1, anchor));
  const payload = {
    layout: opts.layout,
    paper: opts.paper,
    spacing: opts.spacing,
    size: opts.size,
    count: Math.max(1, Math.min(20, Math.floor(Number(opts.count) || 1))),
    ...(opts.size !== "match" && {
      orientation: opts.size === "slide" ? "landscape" : "portrait",
    }),
  };
  clearThumbnailSelection();
  hostCommand("pdf-editor.insertPage", safeAnchor, position, payload);
}

export function openAddPagePopover(anchorEl, targetPage = null) {
  if (model.readOnlyReason()) {
    return;
  }
  const max = totalPages();
  const anchor = Number.isInteger(targetPage) && targetPage >= 1
    ? Math.min(targetPage, max || targetPage)
    : defaultInsertAnchor();

  const draft = {
    layout: addPrefs.layout,
    paper: addPrefs.paper,
    spacing: addPrefs.spacing,
    size: addPrefs.size,
    where: "after",
    count: 1,
  };

  const panel = h("div", { className: "pdf-addpage-pop", role: "dialog", "aria-label": "Add page" });

  const render = () => {
    const layoutCards = LAYOUT_OPTIONS.map((item) =>
      h(
        "button",
        {
          type: "button",
          className: `pdf-tpl-card${draft.layout === item.id ? " active" : ""}`,
          "aria-pressed": String(draft.layout === item.id),
          onclick: () => {
            draft.layout = item.id;
            render();
          },
        },
        h("span", { className: "pdf-tpl-preview", innerHTML: layoutPreviewSvg(item.id, draft.paper) }),
        h("span", { className: "pdf-tpl-label" }, item.label),
      ),
    );

    const paperButtons = PAPER_OPTIONS.map((item) =>
      h(
        "button",
        {
          type: "button",
          className: `pdf-paper-btn${draft.paper === item.id ? " active" : ""}`,
          "aria-pressed": String(draft.paper === item.id),
          onclick: () => {
            draft.paper = item.id;
            render();
          },
        },
        h("span", {
          className: "pdf-paper-swatch",
          style: { backgroundColor: item.fill, borderColor: item.stroke },
        }),
        h("span", {}, item.label),
      ),
    );

    const spacingButtons = SPACING_OPTIONS.map((item) =>
      h(
        "button",
        {
          type: "button",
          className: `pdf-seg-btn${draft.spacing === item.id ? " active" : ""}`,
          disabled: draft.layout === "blank",
          "aria-pressed": String(draft.spacing === item.id),
          onclick: () => {
            draft.spacing = item.id;
            render();
          },
        },
        item.label,
      ),
    );

    const whereChoices = [
      { id: "after", label: `After p.${anchor}` },
      { id: "before", label: `Before p.${anchor}` },
      { id: "end", label: "At end" },
    ];
    const whereButtons = whereChoices.map((item) =>
      h(
        "button",
        {
          type: "button",
          className: `pdf-seg-btn${draft.where === item.id ? " active" : ""}`,
          "aria-pressed": String(draft.where === item.id),
          onclick: () => {
            draft.where = item.id;
            render();
          },
        },
        item.label,
      ),
    );

    const sizeButtons = ADD_SIZE_CHOICES.map((item) =>
      h(
        "button",
        {
          type: "button",
          className: `pdf-seg-btn${draft.size === item.id ? " active" : ""}`,
          "aria-pressed": String(draft.size === item.id),
          onclick: () => {
            draft.size = item.id;
            render();
          },
        },
        item.label,
      ),
    );

    const minusBtn = h(
      "button",
      {
        type: "button",
        className: "pdf-stepper-btn",
        "aria-label": "Decrease page count",
        disabled: draft.count <= 1,
        onclick: () => {
          draft.count = Math.max(1, draft.count - 1);
          render();
        },
      },
      "−",
    );
    const plusBtn = h(
      "button",
      {
        type: "button",
        className: "pdf-stepper-btn",
        "aria-label": "Increase page count",
        disabled: draft.count >= 20,
        onclick: () => {
          draft.count = Math.min(20, draft.count + 1);
          render();
        },
      },
      "+",
    );

    const submitLabel = draft.count === 1 ? "Add Page" : `Add ${draft.count} Pages`;
    const submitBtn = h(
      "button",
      {
        type: "button",
        className: "pdf-pop-submit",
        onclick: () => {
          addPrefs = {
            layout: draft.layout,
            paper: draft.paper,
            spacing: draft.spacing,
            size: draft.size,
          };
          saveTemplatePrefs(ADD_PAGE_PREFS_KEY, addPrefs);
          syncAddBar();
          closeMenu();
          if (draft.where === "end") {
            runInsertPage(totalPages() || anchor, "after", draft);
          } else {
            runInsertPage(anchor, draft.where, draft);
          }
        },
      },
      submitLabel,
    );

    panel.replaceChildren(
      h(
        "div",
        { className: "pdf-pop-section" },
        h("div", { className: "pdf-pop-label" }, "Layout"),
        h("div", { className: "pdf-tpl-grid compact" }, layoutCards),
      ),
      h(
        "div",
        { className: "pdf-pop-section" },
        h("div", { className: "pdf-pop-label" }, "Paper"),
        h("div", { className: "pdf-paper-row" }, paperButtons),
      ),
      h(
        "div",
        { className: "pdf-pop-section" },
        h("div", { className: "pdf-pop-label" }, "Spacing"),
        h("div", { className: "pdf-seg-group" }, spacingButtons),
      ),
      h(
        "div",
        { className: "pdf-pop-section" },
        h("div", { className: "pdf-pop-label" }, "Where"),
        h("div", { className: "pdf-seg-group" }, whereButtons),
      ),
      h(
        "div",
        { className: "pdf-pop-section" },
        h("div", { className: "pdf-pop-label" }, "Size"),
        h("div", { className: "pdf-seg-group" }, sizeButtons),
      ),
      h(
        "div",
        { className: "pdf-pop-footer" },
        h(
          "div",
          { className: "pdf-stepper", role: "group", "aria-label": "Number of pages" },
          minusBtn,
          h("span", { className: "pdf-stepper-val" }, String(draft.count)),
          plusBtn,
        ),
        submitBtn,
      ),
    );
  };

  render();
  const rect = anchorEl.getBoundingClientRect();
  openPopover(panel, rect.left, rect.bottom + 6);
}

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
    ensureThumbOverlay(thumb);
  }
  syncVisuals();
  if (isThumbsSidebarOpen()) {
    scheduleThumbAnnotationsRender(null);
  }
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
  if (header && !addBar) {
    addTagEl = h("span", { className: "pdf-thumbs-add-tag" }, layoutLabel(addPrefs.layout));
    addMainBtn = iconNode("button", ICON.plus, {
      type: "button",
      className: "pdf-thumbs-add-main",
      onclick: () => addPageWithCurrentTemplate(),
    });
    addMainBtn.append(h("span", {}, "Add Page"), addTagEl);
    addOptsBtn = iconNode("button", ICON.chevron, {
      type: "button",
      className: "pdf-thumbs-add-opts",
      title: "Add page options",
      "aria-label": "Add page options",
      "aria-haspopup": "dialog",
      onclick: () => openAddPagePopover(addBar),
    });
    addBar = h("div", { className: "pdf-thumbs-add-bar", role: "group", "aria-label": "Add page" }, addMainBtn, addOptsBtn);
    header.append(addBar);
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
  resetThumbOverlays();
  pdfApp()?.eventBus?.on("thumbnailsloaded", () => {
    resetThumbOverlays();
    clearThumbnailSelection();
    decorateThumbnails();
    syncAddBar();
  });
  pdfApp()?.eventBus?.on("pagesinit", () => syncAddBar());
  pdfApp()?.eventBus?.on("pagesloaded", () => syncAddBar());
  pdfApp()?.eventBus?.on("sidebarviewchanged", ({ view }) => {
    syncAddBar();
    if (view === 1) {
      scheduleThumbAnnotationsRender(null);
    }
  });
  const onPageOrThumbRendered = ({ pageNumber }) => {
    const pageIndex = pageNumber - 1;
    if (thumbOverlays.has(pageIndex) && isThumbsSidebarOpen()) {
      scheduleThumbAnnotationsRender([pageIndex]);
    }
  };
  pdfApp()?.eventBus?.on("thumbnailrendered", onPageOrThumbRendered);
  pdfApp()?.eventBus?.on("pagerendered", onPageOrThumbRendered);
  pdfApp()?.eventBus?.on("rotationchanging", () => invalidateThumbOverlays(null, { resetViewport: true }));
  model.onChange((reason, detail) => {
    if (reason === "draft") {
      return;
    }
    if (multiMode) {
      syncVisuals();
    }
    syncAddBar();
    if (reason === "select") {
      return;
    }
    if (reason === "edit" && detail?.pages?.size) {
      invalidateThumbOverlays(detail.pages);
    } else {
      invalidateThumbOverlays(null);
    }
  });
  decorateThumbnails();
  syncAddBar();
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
      { label: "Add Page with Layout…", action: () => openAddPagePopover(thumb, pageNum), disabled: readOnly },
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
