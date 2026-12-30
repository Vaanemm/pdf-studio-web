/**
 * Entry point of the webview. Configures the unmodified pdf.js viewer, opens what the host sends,
 * answers its requests, routes the keyboard and starts the other modules. pdf.js draws the page content;
 * annotations are drawn by this viewer, and the host removes them from the copy pdf.js receives.
 */
import { PDFViewerApplication, PDFViewerApplicationOptions } from "../pdf.js/web/viewer.mjs";
import { deleteThread, hasSelection, hideSelectionBar, markSelection, setupBars, snapshotSelection } from "./commands.mjs";
import { closeCopilot, copilotOpen, onCopilotReply, pdfContext, setupCopilot } from "./copilot.mjs";
import * as model from "./annotations.mjs";
import { cardId, closeCard, flushCard, hidePeek, setupCard } from "./card.mjs";
import { config, h, hostCommand, isTextInput, pdfApp, pdfViewer, pref, reportError, setPref, toHost } from "./core.mjs";
import { askSignature, commitTextBox, pasteClipboardPicture, pasteImageBlob, pickClipboardPicture, pickPicture, storedSignature } from "./insert.mjs";
import { clearLassoSelection, copyLassoSelection, copySingleAnnotation, cutLassoSelection, cutSingleAnnotation, deleteLassoSelection, duplicateLassoSelection, hasLassoClipboard, hasLassoSelection, pasteLassoClipboard, prefersSystemClipboardForPaste, selectSingleForLasso, setupLasso } from "./lasso.mjs";
import { TEXT_LAYER_FONTS, attachAllLayers, attachLayers, clearLayers, installFonts, redrawAll, syncAllLayers } from "./layers.mjs";
import { adjustMagnifierZoom, closeMagnifier, magnifierOpen, setupMagnifier, toggleMagnifier } from "./magnifier.mjs";
import { setupPencilUi } from "./pencil.mjs";
import { setupPinchZoom } from "./pinch.mjs";
import { setupPointer } from "./pointer.mjs";
import { addPageWithCurrentTemplate, clearThumbnailSelection, deleteSelectedThumbnails, hasThumbnailSelection, selectAllThumbnails, setupThumbnails } from "./thumbnails.mjs";
import { setupToolbar } from "./toolbar.mjs";
import { TEXT_MARKS, activeTool, backToSelect, chooseTool, documentTextStyle, lastHighlightHeightOf, onFreetextStyleChange, onToolChange, setDocumentMarkerHeight, setDocumentTextStyle, setToolStyle, toolStyle } from "./tools.mjs";
import { closeMenu, menuOpen, setupTooltips } from "./ui.mjs";

// --- pdf.js set-up ---------------------------------------------------------------

const pdfOptions = {
  defaultUrl: "",
  disablePreferences: true,
  disableHistory: true,
  defaultZoomValue: config.defaultZoomValue || "auto",
  sidebarViewOnLoad: config.sidebarViewOnLoad ?? 0,
  // Scroll and spread modes are remembered per open file via viewState rather than globally.
  scrollModeOnLoad: -1,
  spreadModeOnLoad: -1,
  // AnnotationEditorType.DISABLE (-1): this viewer has its own editing, so pdf.js's editors and their toolbar stay off.
  annotationEditorMode: -1,
  enableComment: false,
  enableHighlightFloatingButton: false,
  enableSignatureEditor: false,
  enableMerge: false,
  enableSplitMerge: false,
  enableScripting: false,
  // On a machine without a GPU, opening would hang waiting for a WebGPU adapter; pdf.js only wants it for gradients.
  enableWebGPU: false,
  docBaseUrl: config.documentUrl,
  cMapUrl: `${config.pdfJsWeb}cmaps/`,
  iccUrl: `${config.pdfJsWeb}iccs/`,
  standardFontDataUrl: `${config.pdfJsWeb}standard_fonts/`,
  wasmUrl: `${config.pdfJsWeb}wasm/`,
  imageResourcesPath: `${config.pdfJsWeb}images/`,
};
for (const [name, value] of Object.entries(pdfOptions)) {
  PDFViewerApplicationOptions.set(name, value);
}

// pdf.js colors come from CSS light-dark(), i.e. the root's color-scheme, which would track the OS;
// follow the theme class VS Code puts (and updates) on <body> instead.
function matchVsCodeTheme() {
  const theme = /\bvscode-(light|dark|high-contrast-light|high-contrast)\b/u.exec(document.body.className)?.[1];
  if (theme) {
    document.documentElement.style.colorScheme = theme === "dark" || theme === "high-contrast" ? "dark" : "light";
  }
}
matchVsCodeTheme();
new MutationObserver(matchVsCodeTheme).observe(document.body, { attributes: true, attributeFilter: ["class"] });

// A webview can neither print nor download, so Print and Save go to the host. pdf.js only looks
// these methods up while starting, which happens after this module has run.
PDFViewerApplication.triggerPrinting = () => hostCommand("pdf-editor.print");
// pdf.js handles Ctrl/Cmd+P by calling window.print() directly, which does nothing in a webview.
window.print = () => hostCommand("pdf-editor.print");
PDFViewerApplication.downloadOrSave = async () => hostCommand("workbench.action.files.save");

// --- Host messages ---------------------------------------------------------------

window.addEventListener("message", async (event) => {
  const message = event.data;
  try {
    switch (message?.type) {
      case "load":
        await queueLoad(message);
        break;
      case "annotations": {
        model.restore(message.annotations);
        const h = lastHighlightHeightOf(message.annotations);
        if (h !== null) {
          setDocumentMarkerHeight(h);
        }
        break;
      }
      case "request-snapshot":
        toHost({ type: "snapshot", requestId: message.requestId, snapshot: await takeSnapshot(message.flush) });
        break;
      case "request-context":
        toHost({ type: "context", requestId: message.requestId, context: await pdfContext() });
        break;
      case "copilot-text":
      case "copilot-done":
        onCopilotReply(message);
        break;
      case "select-tool":
        if (message.tool) {
          activateTool(message.tool, message.mode);
        }
        break;
      case "toggle-sidebar":
        togglePagesSidebar();
        break;
      case "set-scroll-mode":
        if (Number.isInteger(message.mode)) {
          setScrollMode(message.mode);
        }
        break;
      case "set-zoom":
        if (typeof message.value === "string") {
          setZoomValue(message.value);
        }
        break;
      case "toggle-magnifier":
        toggleMagnifier();
        break;
      case "add-page":
        addPageWithCurrentTemplate();
        break;
    }
  } catch (error) {
    reportError(error);
  }
});

// --- Start-up --------------------------------------------------------------------

PDFViewerApplication.initializedPromise.then(start).catch(reportError);

function start() {
  installFonts();
  setupToolbar();
  onToolChange((tool) => toHost({ type: "active-tool", tool }));
  toHost({ type: "active-tool", tool: activeTool() });
  setupCard();
  setupBars();
  setupLasso();
  setupCopilot();
  setupTooltips();
  setupPointer();
  setupPinchZoom();
  setupMagnifier();
  setupThumbnails();
  setupPencilUi();
  window.addEventListener("keydown", routeKey, true);
  window.addEventListener("ps:toggle-sidebar", togglePagesSidebar);
  window.addEventListener("paste", (event) => {
    if (isTextInput(event.target) || event.target?.closest?.(".pdf-dialog-backdrop")) {
      return;
    }
    if (hasLassoClipboard() && !prefersSystemClipboardForPaste() && !model.readOnlyReason()) {
      event.preventDefault();
      pasteLassoClipboard();
      return;
    }
    const clipFiles = [];
    for (const item of event.clipboardData?.items ?? []) {
      if (item.kind === "file" && item.type.startsWith("image/")) {
        const file = item.getAsFile();
        if (file) clipFiles.push(file);
      }
    }
    if (!clipFiles.length) {
      for (const file of event.clipboardData?.files ?? []) {
        if (file.type.startsWith("image/")) {
          clipFiles.push(file);
        }
      }
    }
    if (clipFiles.length) {
      event.preventDefault();
      pasteImageBlob(clipFiles[0])
        .then((pasted) => {
          if (pasted) {
            if (globalThis.__PDF_STUDIO_WEB__) {
              const pastedId = model.selectedId();
              chooseTool("lasso");
              if (pastedId) {
                selectSingleForLasso(pastedId);
              }
            }
            window.dispatchEvent(new CustomEvent("ps:toast", { detail: { message: "Pasted image from clipboard" } }));
          }
        })
        .catch(() => {
          window.dispatchEvent(new CustomEvent("ps:toast", { detail: { message: "Could not paste image" } }));
        });
      return;
    }
    pasteClipboardPicture().then((pasted) => {
      if (pasted) {
        if (globalThis.__PDF_STUDIO_WEB__) {
          const pastedId = model.selectedId();
          chooseTool("lasso");
          if (pastedId) {
            selectSingleForLasso(pastedId);
          }
        }
        window.dispatchEvent(new CustomEvent("ps:toast", { detail: { message: "Pasted image from clipboard" } }));
      } else if (hasLassoClipboard() && !model.readOnlyReason()) {
        pasteLassoClipboard();
      }
    });
  });
  wireDocumentEvents();
  const bus = PDFViewerApplication.eventBus;
  // Disable pdf.js's built-in hidden file input so Cmd+O / openfile always routes through the host.
  PDFViewerApplication._openFileInput?.remove();
  PDFViewerApplication._openFileInput = null;
  bus.on("openfile", () => window.dispatchEvent(new CustomEvent("ps:open-file-dialog")));
  // pdf.js's ViewsManager.close() hides #viewsManager immediately (`hidden = true`), so its
  // `transitionend` never fires and pdf.js never dispatches "resize" on close. Wait for
  // #viewerContainer's own inset transition to finish and dispatch "resize" so Page Fit /
  // Page Width / Auto expand back to full width.
  let sidebarResizeTimer = 0;
  const finishSidebarCloseResize = () => {
    clearTimeout(sidebarResizeTimer);
    sidebarResizeTimer = 0;
    const vm = pdfApp().viewsManager;
    if (vm && !vm.isOpen) {
      document.getElementById("outerContainer")?.classList.remove("viewsManagerMoving");
      bus.dispatch("resize", { source: window });
    }
  };
  const viewerEl = document.getElementById("viewerContainer");
  if (globalThis.__PDF_STUDIO_WEB__ && viewerEl) {
    viewerEl.classList.add("pdf-overscroll");
    const updateOverscrollVars = () => {
      viewerEl.style.setProperty("--ps-overscroll-x", `${Math.round(viewerEl.clientWidth * 0.5)}px`);
      viewerEl.style.setProperty("--ps-overscroll-y", `${Math.round(viewerEl.clientHeight * 0.5)}px`);
    };
    updateOverscrollVars();
    new ResizeObserver(updateOverscrollVars).observe(viewerEl);
  }
  viewerEl?.addEventListener("transitionend", (event) => {
    if (
      event.target === viewerEl &&
      (event.propertyName === "left" || event.propertyName === "right" || event.propertyName === "inset-inline-start")
    ) {
      finishSidebarCloseResize();
    }
  });
  bus.on("sidebarviewchanged", ({ view }) => {
    clearTimeout(sidebarResizeTimer);
    sidebarResizeTimer = 0;
    if (view === 0) {
      const duration = viewerEl ? parseFloat(getComputedStyle(viewerEl).transitionDuration) || 0 : 0;
      if (duration <= 0) {
        requestAnimationFrame(finishSidebarCloseResize);
      } else {
        sidebarResizeTimer = setTimeout(finishSidebarCloseResize, Math.round(duration * 1000) + 60);
      }
    }
  });
  window.addEventListener("ps:layout-changed", () => {
    requestAnimationFrame(() => bus.dispatch("resize", { source: window }));
  });
  // When some page is wider than the viewer (a rotated one, say), pdf.js scrolls sideways on
  // opening or fitting; bring the current page back to the horizontal middle, as Acrobat does.
  bus.on("scalechanging", ({ presetValue }) => {
    syncAllLayers();
    if (!restoringView) {
      userAdjustedAfterLoad = true;
      scheduleViewStateReport();
    }
    if (!restoringView && typeof presetValue === "string") {
      requestAnimationFrame(() => centerCurrentPage({ verticalIfFit: presetValue === "page-fit" }));
    }
  });
  // On iPad/web, preserve horizontal overscroll pan across pages in continuous scroll mode.
  bus.on("pagechanging", ({ pageNumber }) => {
    const view = pdfViewer()?.getPageView(pageNumber - 1);
    if (view?.div) {
      attachLayers(view);
    }
    if (!restoringView) {
      if (!globalThis.__PDF_STUDIO_WEB__) {
        requestAnimationFrame(() => centerCurrentPage());
      } else if (pdfViewer()?.scrollMode === 3 && view?.div && viewerEl && view.div.clientWidth <= viewerEl.clientWidth) {
        requestAnimationFrame(() => centerCurrentPage({ verticalIfFit: true }));
      }
    }
  });
  // Scroll and spread modes are tracked per file in view-state rather than as a global preference.
  for (const [eventName, modeKey] of [["switchscrollmode", "scrollMode"], ["switchspreadmode", "spreadMode"]]) {
    bus.on(eventName, ({ mode }) => {
      if (restoringView || !currentFilePath) {
        return;
      }
      userAdjustedAfterLoad = true;
      const vs = currentViewState();
      if (vs) {
        toHost({ type: "view-state", ...vs, [modeKey]: mode });
      }
    });
  }
  onFreetextStyleChange((textStyle) => {
    if (restoringView || !currentFilePath || !perDocumentTextStyle) {
      return;
    }
    const vs = currentViewState();
    toHost({ type: "view-state", ...(vs ?? { filePath: currentFilePath }), textStyle });
  });
  // pdf.js measures (and caches) each text-layer font's ascent when it first lays out text, so the fonts must be loaded before a document is.
  const { TextLayer } = globalThis.pdfjsLib;
  for (const [generic, [name]] of Object.entries(TEXT_LAYER_FONTS)) {
    TextLayer.fontFamilyMap.set(generic, `"${name}", ${generic}`);
  }
  Promise.all(Object.values(TEXT_LAYER_FONTS).map(([name]) => document.fonts.load(`16px "${name}"`)))
    .catch(() => undefined)
    .finally(() => toHost({ type: "ready" }));
}

function togglePagesSidebar() {
  if (!pdfViewer()?.pdfDocument) {
    return;
  }
  const vm = pdfApp().viewsManager;
  if (!vm) {
    return;
  }
  vm.toggle();
  if (vm.isOpen && vm.visibleView === 1) {
    requestAnimationFrame(() => pdfApp().pdfThumbnailViewer?.scrollThumbnailIntoView(pdfViewer().currentPageNumber));
  }
}

function setScrollMode(mode) {
  if (!pdfViewer()?.pdfDocument) {
    return;
  }
  pdfApp().eventBus.dispatch("switchscrollmode", { source: window, mode });
}

function setZoomValue(value) {
  if (!pdfViewer()?.pdfDocument) {
    return;
  }
  pdfApp().eventBus.dispatch("scalechanged", { source: window, value });
}

function centerCurrentPage({ verticalIfFit = false } = {}) {
  const scroller = document.getElementById("viewerContainer");
  const viewer = PDFViewerApplication.pdfViewer;
  if (!scroller || !viewer?.pdfDocument) {
    return;
  }
  const pageDiv = viewer.getPageView(PDFViewerApplication.page - 1)?.div;
  if (!pageDiv) {
    return;
  }
  const targetEl = pageDiv.parentElement?.classList.contains("spread") ? pageDiv.parentElement : pageDiv;
  const box = targetEl.getBoundingClientRect();
  const sr = scroller.getBoundingClientRect();
  if (box.width > 0) {
    scroller.scrollLeft += box.left + box.width / 2 - (sr.left + scroller.clientWidth / 2);
  }
  if (verticalIfFit && viewer.scrollMode === 3 && box.height > 0 && box.height <= scroller.clientHeight) {
    scroller.scrollTop += box.top + box.height / 2 - (sr.top + scroller.clientHeight / 2);
  }
}

function alignInitialPageTop(pageNumber) {
  const scroller = document.getElementById("viewerContainer");
  const viewer = pdfViewer();
  const pageDiv = viewer?.getPageView(pageNumber - 1)?.div;
  if (!scroller || !viewer || !pageDiv) {
    return;
  }
  if (viewer.scrollMode === 3 && pageDiv.clientHeight <= scroller.clientHeight) {
    const sr = scroller.getBoundingClientRect();
    const pr = pageDiv.getBoundingClientRect();
    scroller.scrollTop += pr.top + pr.height / 2 - (sr.top + scroller.clientHeight / 2);
  } else {
    scroller.scrollTop = Math.max(0, pageDiv.offsetTop - 10);
  }
}

// --- Document lifecycle ----------------------------------------------------------

/** Reading position from pdf.js's last "updateviewarea", restored when the document is reloaded. */
let lastLocation = null;
let currentFilePath = null;
let perDocumentTextStyle = false;
let restoringView = false;
let pendingViewState = null;
let loadGeneration = 0;
let userAdjustedAfterLoad = false;
let readOnlyBanner = null;
let loadChain = Promise.resolve();
/** Settles when pdf.js has finished loading the current document's pages. */
let pagesSettled = Promise.resolve();
let workerReady;
let formEditTimer = 0;

// Loads run one after another, each first waiting (at most 5 s) for pdf.js to finish loading the
// previous document's pages: closing it half-way through aborts that work.
function queueLoad(message) {
  loadChain = loadChain.catch(() => undefined).then(() => loadDocument(message));
  return loadChain;
}

let viewStateTimer = 0;

function currentViewState() {
  if (restoringView && pendingViewState) {
    return { ...pendingViewState, filePath: currentFilePath };
  }
  const viewer = pdfViewer();
  if (!viewer?.pdfDocument) {
    return null;
  }
  const loc = viewer._location ?? lastLocation;
  const rawScaleValue = viewer.currentScaleValue;
  const scale =
    typeof rawScaleValue === "string" && rawScaleValue !== "" && Number.isNaN(Number(rawScaleValue))
      ? rawScaleValue
      : String(viewer.currentScale);
  return {
    filePath: currentFilePath,
    page: loc?.pageNumber ?? viewer.currentPageNumber ?? 1,
    scale,
    left: Number.isFinite(loc?.left) ? loc.left : null,
    top: Number.isFinite(loc?.top) ? loc.top : null,
    scrollMode: sanitizeScrollMode(viewer.scrollMode),
    spreadMode: sanitizeSpreadMode(viewer.spreadMode),
    ...(perDocumentTextStyle && { textStyle: documentTextStyle() }),
  };
}

function sanitizeScrollMode(mode) {
  return Number.isInteger(mode) && mode >= 0 && mode <= 3 ? mode : null;
}

function sanitizeSpreadMode(mode) {
  return Number.isInteger(mode) && mode >= 0 && mode <= 2 ? mode : null;
}

function sanitizeScale(scale) {
  if (!scale) {
    return null;
  }
  const str = String(scale).trim();
  if (!str) {
    return null;
  }
  const num = Number(str);
  if (!Number.isNaN(num)) {
    if (!Number.isFinite(num) || num < 0.1 || num > 10) {
      return null;
    }
    return String(num);
  }
  return str;
}

/** pdf.js's `defaultZoomValue` feeds `#zoom=...`, which parses numbers as percentages (145 = 1.45×). */
function toDefaultZoomOption(scale) {
  const clean = sanitizeScale(scale);
  if (!clean) {
    return config.defaultZoomValue || "auto";
  }
  const num = Number(clean);
  if (!Number.isNaN(num)) {
    return String(Math.round(num * 10000) / 100);
  }
  return clean;
}

function scheduleViewStateReport() {
  clearTimeout(viewStateTimer);
  if (restoringView || !currentFilePath) {
    return;
  }
  viewStateTimer = setTimeout(() => {
    if (restoringView || !currentFilePath) return;
    const vs = currentViewState();
    if (!vs) return;
    toHost({ type: "view-state", ...vs });
  }, 120);
}

async function loadDocument({ data, annotations, readOnly, page, viewState, filePath, keepSidebar }) {
  await Promise.race([pagesSettled, new Promise((resolve) => setTimeout(resolve, 5000))]);
  const gen = ++loadGeneration;
  restoringView = true;
  userAdjustedAfterLoad = false;
  clearTimeout(viewStateTimer);
  closeMenu();
  hidePeek();
  hideSelectionBar();
  clearThumbnailSelection();
  closeCard({ discard: true });
  const sameFile = Boolean(filePath && filePath === currentFilePath);
  const prevSidebarView = (keepSidebar || sameFile) && pdfApp().viewsManager?.isOpen ? pdfApp().viewsManager.visibleView : 0;
  const live = currentViewState();
  const hasPerDocTextStyle = viewState ? "textStyle" in viewState : perDocumentTextStyle;
  const textStyle = viewState ? (viewState.textStyle ?? null) : (live?.textStyle ?? null);
  perDocumentTextStyle = hasPerDocTextStyle;
  const previous = viewState
    ? {
        location: { pageNumber: viewState.page ?? page ?? 1, left: viewState.left ?? null, top: viewState.top ?? null },
        scale: sanitizeScale(viewState.scale),
        scrollMode: sanitizeScrollMode(viewState.scrollMode),
        spreadMode: sanitizeSpreadMode(viewState.spreadMode),
      }
    : live
      ? {
          location: { pageNumber: live.page, left: live.left, top: live.top },
          scale: sanitizeScale(live.scale),
          scrollMode: sanitizeScrollMode(live.scrollMode),
          spreadMode: sanitizeSpreadMode(live.spreadMode),
        }
      : null;
  pendingViewState = previous
    ? {
        page: previous.location?.pageNumber ?? page ?? 1,
        scale: previous.scale,
        left: previous.location?.left ?? null,
        top: previous.location?.top ?? null,
        scrollMode: previous.scrollMode,
        spreadMode: previous.spreadMode,
        ...(hasPerDocTextStyle && { textStyle }),
      }
    : null;
  if (filePath) {
    currentFilePath = filePath;
  }
  // Start pdf.js at the document's saved zoom and layout so setInitialView() does not flash or leak another file's mode.
  PDFViewerApplicationOptions.set("defaultZoomValue", toDefaultZoomOption(previous?.scale));
  PDFViewerApplicationOptions.set("scrollModeOnLoad", previous?.scrollMode ?? -1);
  PDFViewerApplicationOptions.set("spreadModeOnLoad", previous?.spreadMode ?? -1);
  PDFViewerApplicationOptions.set("sidebarViewOnLoad", prevSidebarView);
  // Otherwise pdf.js would offer to save changed form fields on close; saving is up to the host.
  pdfApp().pdfDocument?.annotationStorage.resetModified();
  clearLayers();
  setDocumentTextStyle(hasPerDocTextStyle ? textStyle : null, { perDocument: hasPerDocTextStyle });
  model.reset(annotations, readOnly);
  setDocumentMarkerHeight(lastHighlightHeightOf(annotations));
  showReadOnlyBanner(readOnly);

  const rawBytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const openWithRetry = async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        PDFViewerApplicationOptions.set("workerPort", await startWorker());
        await pdfApp().open({ data: rawBytes.slice(), filename: config.fileName, useWorkerFetch: false });
        if (pdfApp().pdfDocument) {
          return;
        }
        if (attempt === 0) {
          resetWorker();
          continue;
        }
        throw new Error("PDF viewer did not initialize a document.");
      } catch (err) {
        if (attempt === 0) {
          resetWorker();
          continue;
        }
        throw err;
      }
    }
  };

  const pagesInit = waitForEvent("pagesinit");
  const documentInit = waitForEvent("documentinit");
  const pagesLoaded = waitForEvent("pagesloaded");
  pagesSettled = pagesLoaded.promise;
  try {
    await openWithRetry();
    const fallback = pagesInit.promise.then(() => new Promise((resolve) => setTimeout(resolve, 350)));
    const hardTimeout = new Promise((resolve) => setTimeout(resolve, 4000));
    await Promise.race([documentInit.promise, fallback, hardTimeout]);
    pagesInit.cancel();
    documentInit.cancel();
  } catch (error) {
    pagesInit.cancel();
    documentInit.cancel();
    pagesLoaded.cancel();
    pagesSettled = Promise.resolve();
    resetWorker();
    if (gen === loadGeneration) {
      restoringView = false;
      pendingViewState = null;
    }
    toHost({
      type: "load-failed",
      filePath: filePath ?? currentFilePath,
      message: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
  if (gen !== loadGeneration) {
    return;
  }
  if (!pdfApp().pdfDocument) {
    pagesLoaded.cancel();
    pagesSettled = Promise.resolve();
    restoringView = false;
    pendingViewState = null;
    const msg = "PDF failed to display. Please try opening it again.";
    toHost({ type: "load-failed", filePath: filePath ?? currentFilePath, message: msg });
    throw new Error(msg);
  }
  toHost({ type: "loaded", filePath: currentFilePath });
  watchFormEdits();
  attachAllLayers();
  restoreView(previous, page ?? viewState?.page);
  if (prevSidebarView > 0) {
    pdfApp().viewsManager?.switchView(prevSidebarView, true);
    if (prevSidebarView === 1) {
      requestAnimationFrame(() => pdfApp().pdfThumbnailViewer?.scrollThumbnailIntoView(pdfViewer().currentPageNumber));
    }
  }
  // Sync pdf.js's ">>" menu checkmarks because _resetView() resets modes without emitting change events.
  const viewer = pdfViewer();
  pdfApp().eventBus.dispatch("scrollmodechanged", { source: viewer, mode: viewer.scrollMode });
  pdfApp().eventBus.dispatch("spreadmodechanged", { source: viewer, mode: viewer.spreadMode });
  lastLocation = viewer?._location ?? previous?.location ?? null;
  // For PDFs with unequal page sizes, pdf.js calls setInitialView a second time after pagesloaded.
  pagesLoaded.promise.then(() => {
    if (gen !== loadGeneration) {
      return;
    }
    syncAllLayers();
    if (!pdfViewer().hasEqualPageSizes && !userAdjustedAfterLoad) {
      restoringView = true;
      restoreView(previous, page ?? viewState?.page);
      lastLocation = pdfViewer()?._location ?? previous?.location ?? null;
      requestAnimationFrame(() => {
        if (gen === loadGeneration) {
          restoringView = false;
          pendingViewState = null;
        }
      });
    }
  });
  requestAnimationFrame(() => {
    if (gen === loadGeneration) {
      restoringView = false;
      pendingViewState = null;
    }
  });
}

/** Put back the layout, zoom and scroll position of the previous load, or go to the page the host asked for. */
function restoreView(previous, requestedPage) {
  const targetScroll = sanitizeScrollMode(previous?.scrollMode);
  if (targetScroll !== null && pdfViewer().scrollMode !== targetScroll) {
    pdfViewer().scrollMode = targetScroll;
  }
  const targetSpread = sanitizeSpreadMode(previous?.spreadMode);
  if (targetSpread !== null && pdfViewer().spreadMode !== targetSpread) {
    pdfViewer().spreadMode = targetSpread;
  }
  const cleanScale = sanitizeScale(previous?.scale);
  if (cleanScale) {
    pdfViewer().currentScaleValue = cleanScale;
  }
  const pageNumber = Math.min(Math.max(1, requestedPage ?? previous?.location?.pageNumber ?? 1), pdfViewer().pagesCount);
  if (previous?.location && previous.location.pageNumber === pageNumber && previous.location.top != null) {
    const { left, top } = previous.location;
    pdfViewer().scrollPageIntoView({ pageNumber, destArray: [null, { name: "XYZ" }, left, top, null], allowNegativeOffset: true });
    if (globalThis.__PDF_STUDIO_WEB__ && left == null) {
      centerCurrentPage();
    }
  } else if (globalThis.__PDF_STUDIO_WEB__) {
    pdfViewer().currentPageNumber = pageNumber;
    alignInitialPageTop(pageNumber);
    centerCurrentPage({ verticalIfFit: true });
    if (restoringView) {
      requestAnimationFrame(() => {
        alignInitialPageTop(pageNumber);
        centerCurrentPage({ verticalIfFit: true });
      });
    }
  } else if (requestedPage) {
    pdfViewer().currentPageNumber = pageNumber;
  }
}

function showReadOnlyBanner(reason) {
  readOnlyBanner?.remove();
  readOnlyBanner = null;
  if (reason) {
    readOnlyBanner = h("div", { className: "pdf-banner", role: "status" }, `Comments are read-only: ${reason}`);
    document.getElementById("viewerContainer")?.before(readOnlyBanner);
  }
}

/** A promise for the next pdf.js event `name`, plus `cancel()` for when that event never comes. */
function waitForEvent(name) {
  let listener;
  const promise = new Promise((resolve) => {
    listener = resolve;
    pdfApp().eventBus.on(name, listener, { once: true });
  });
  return { promise, cancel: () => pdfApp().eventBus.off(name, listener) };
}

/**
 * Extension files sit on another origin behind a VS Code service worker that only serves the page, so a
 * Worker loading or fetching them stalls (pdf.js gives up after ~30 s and parses on the main thread).
 * Hence a blob-URL worker, and the page fetches fonts, CMaps and WASM for it (`useWorkerFetch: false`).
 */
async function startWorker() {
  workerReady ??= fetch(`${config.pdfJsBuild}pdf.worker.mjs`)
    .then((response) => response.blob())
    .then((source) => new Worker(URL.createObjectURL(new Blob([source], { type: "text/javascript" })), { type: "module" }));
  return workerReady;
}

function resetWorker() {
  const prev = workerReady;
  workerReady = null;
  prev?.then((w) => w.terminate()).catch(() => undefined);
}

// Tell the host about form input after a pause. It replies by taking a snapshot, and taking one clears
// pdf.js's "modified" flag again, so every pause in typing ends one undo step.
function watchFormEdits() {
  clearTimeout(formEditTimer);
  const formValues = pdfApp().pdfDocument?.annotationStorage;
  if (!formValues) {
    return;
  }
  const pdfJsHandler = formValues.onSetModified;
  formValues.onSetModified = () => {
    pdfJsHandler?.();
    clearTimeout(formEditTimer);
    formEditTimer = setTimeout(() => toHost({ type: "form-edit" }), 400);
  };
}

/** State for the host to write, print or keep as a backup: the annotations, plus the PDF bytes when forms were filled in. */
async function takeSnapshot(flush) {
  if (flush) {
    // Unfinished typing must be saved too; File > Save never passes through the key handler below.
    commitTextBox();
    flushCard();
  }
  // These form values are in this snapshot; a report arriving after the save would flag the file as modified again.
  clearTimeout(formEditTimer);
  clearTimeout(viewStateTimer);
  const pdfDocument = pdfApp().pdfDocument;
  const state = { annotations: model.list(), viewState: currentViewState() };
  if (pdfDocument && pdfDocument.annotationStorage.size > 0) {
    state.formData = await pdfDocument.saveDocument();
    // So the next field edit fires onSetModified again.
    pdfDocument.annotationStorage.resetModified();
  }
  return state;
}

function wireDocumentEvents() {
  const bus = pdfApp().eventBus;
  bus.on("pagerendered", ({ source }) => attachLayers(source));
  bus.on("textlayerrendered", ({ source }) => attachLayers(source));
  bus.on("rotationchanging", () => redrawAll());
  bus.on("updateviewarea", ({ location }) => {
    lastLocation = location;
    if (!restoringView) {
      scheduleViewStateReport();
    }
  });
  bus.on("pagechanging", ({ pageNumber }) => {
    if (!restoringView && currentFilePath) {
      toHost({ type: "page", filePath: currentFilePath, page: pageNumber });
    }
  });
  const scroller = document.getElementById("viewerContainer");
  if (scroller) {
    const markUserAdjusted = () => {
      if (!restoringView) {
        userAdjustedAfterLoad = true;
      }
    };
    scroller.addEventListener("wheel", markUserAdjusted, { passive: true });
    scroller.addEventListener("scroll", markUserAdjusted, { passive: true });
  }
  window.addEventListener("pagehide", () => {
    if (!restoringView && currentFilePath) {
      const vs = currentViewState();
      if (vs) {
        toHost({ type: "view-state", ...vs });
      }
    }
  });

  // A relative link names a file next to the PDF; VS Code opens it rather than the webview.
  document.addEventListener(
    "click",
    (event) => {
      const link = event.target?.closest?.("a[href]");
      if (link && config.resourceRoot && link.href.startsWith(config.resourceRoot)) {
        event.preventDefault();
        event.stopPropagation();
        toHost({ type: "open", url: link.href });
      }
    },
    true,
  );
}

// --- Keyboard --------------------------------------------------------------------
// Shortcuts are caught in the capture phase: otherwise save, print, undo and redo could fire twice, once in
// VS Code (which receives them even from inputs) and once in pdf.js. Saving and undoing go through VS Code
// commands to keep its dirty state and history in sync; inside an input, undo stays the input's own.
function swallow(event) {
  event.preventDefault();
  event.stopImmediatePropagation();
}

const TOOL_SHORTCUTS = {
  s: "select",
  h: "hand",
  l: "lasso",
  m: "highlight",
  p: "ink",
  o: "shape",
  a: "arrow",
  t: "freetext",
  e: "eraser",
  i: "image",
};

function activateTool(tool, mode) {
  if (tool !== "select" && tool !== "hand" && (!pdfViewer()?.pdfDocument || model.readOnlyReason())) {
    toHost({ type: "active-tool", tool: activeTool() });
    return;
  }
  if (tool === "arrow" && (mode === "straight" || mode === "arched")) {
    if (toolStyle("arrow")?.style !== mode) {
      setToolStyle("arrow", { style: mode });
    }
  }
  if (tool === "image" && mode === "file") {
    pickPicture().then((ok) => {
      if (ok && activeTool() !== "image") {
        chooseTool("image");
      }
    });
    return;
  }
  if (tool === "image") {
    pickClipboardPicture().then((hasClip) => {
      if (hasClip) {
        if (activeTool() !== "image") {
          chooseTool("image");
        }
        window.dispatchEvent(new CustomEvent("ps:toast", { detail: { message: "Clipboard image ready — click to place" } }));
        return;
      }
      pickPicture().then((ok) => {
        if (ok && activeTool() !== "image") {
          chooseTool("image");
        }
      });
    });
    return;
  }
  if (tool === "signature" && !storedSignature()) {
    askSignature().then((ok) => {
      if (ok && activeTool() !== "signature") {
        chooseTool("signature");
      }
    });
    return;
  }
  if (mode === "menu" && TEXT_MARKS.includes(tool)) {
    const selection = snapshotSelection();
    if (selection) {
      markSelection(tool, selection);
      toHost({ type: "active-tool", tool: activeTool() });
      return;
    }
  }
  if (activeTool() !== tool) {
    chooseTool(tool);
  } else {
    toHost({ type: "active-tool", tool: activeTool() });
  }
}

function routeKey(event) {
  const withModifier = (event.ctrlKey || event.metaKey) && !event.altKey;
  const key = event.key.toLowerCase();
  const typing = isTextInput(event.target);

  if (withModifier && key === "s") {
    swallow(event);
    // Commit unfinished typing before saving.
    commitTextBox();
    closeCard();
    hostCommand("workbench.action.files.save");
    return;
  }
  if (event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey && event.code === "KeyP") {
    swallow(event);
    window.dispatchEvent(new CustomEvent("ps:open-file-picker"));
    return;
  }
  if (withModifier && !event.shiftKey && key === "o") {
    swallow(event);
    window.dispatchEvent(new CustomEvent("ps:open-file-dialog"));
    return;
  }
  if (withModifier && event.shiftKey && key === "o") {
    swallow(event);
    window.dispatchEvent(new CustomEvent("ps:open-workspace-dialog"));
    return;
  }
  if (withModifier && key === "p") {
    swallow(event);
    hostCommand("pdf-editor.print");
    return;
  }
  if (withModifier && (key === "z" || key === "y")) {
    if (typing) {
      // Hide the key from VS Code but keep its default, so the field undoes its own text.
      event.stopImmediatePropagation();
      return;
    }
    swallow(event);
    hostCommand(key === "y" || event.shiftKey ? "redo" : "undo");
    return;
  }
  if (withModifier && key === "a" && document.activeElement?.closest?.("#viewsManager")) {
    swallow(event);
    selectAllThumbnails();
    return;
  }
  if (withModifier && !event.shiftKey && !typing && !hasSelection() && key === "c") {
    if (hasLassoSelection()) {
      swallow(event);
      copyLassoSelection();
      return;
    }
    if (model.selectedId()) {
      swallow(event);
      copySingleAnnotation(model.selectedId());
      return;
    }
  }
  if (withModifier && !event.shiftKey && !typing && !hasSelection() && !model.readOnlyReason() && key === "x") {
    if (hasLassoSelection()) {
      swallow(event);
      cutLassoSelection();
      return;
    }
    if (model.selectedId()) {
      swallow(event);
      cutSingleAnnotation(model.selectedId());
      return;
    }
  }
  if (withModifier && !event.shiftKey && !typing && hasLassoSelection() && !model.readOnlyReason() && key === "d") {
    swallow(event);
    duplicateLassoSelection();
    return;
  }
  if (withModifier && !event.shiftKey && !event.target?.closest?.(".pdf-dialog-backdrop, .ps-palette-backdrop, .ps-newpdf-backdrop, .ps-web-modal-backdrop")) {
    if (event.code === "Digit1" || key === "&") {
      swallow(event);
      setScrollMode(0);
      return;
    }
    if (event.code === "Digit2" || key === "é") {
      swallow(event);
      setScrollMode(3);
      return;
    }
    if (event.code === "Digit3" || key === '"') {
      swallow(event);
      setZoomValue("page-width");
      return;
    }
    if (event.code === "Digit4" || key === "'") {
      swallow(event);
      setZoomValue("page-fit");
      return;
    }
  }
  // Every other key in a field or a dialog (the signature pad) belongs to it.
  if (typing || event.target.closest?.(".pdf-dialog-backdrop, .ps-newpdf-backdrop, .ps-web-modal-backdrop")) {
    return;
  }
  if (
    event.altKey &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    event.code === "KeyN" &&
    !event.target?.closest?.(".ps-palette-backdrop")
  ) {
    swallow(event);
    if (!event.repeat) {
      addPageWithCurrentTemplate();
    }
    return;
  }
  if (
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    !event.target?.closest?.(".ps-palette-backdrop, .ps-newpdf-backdrop, .ps-web-modal-backdrop") &&
    (event.key === "<" || (!event.shiftKey && event.key === "`"))
  ) {
    swallow(event);
    if (!event.repeat) {
      toggleMagnifier();
    }
    return;
  }
  if (magnifierOpen() && !event.ctrlKey && !event.metaKey && !event.altKey) {
    if (event.key === "+" || event.key === "=") {
      swallow(event);
      adjustMagnifierZoom(0.5);
      return;
    }
    if (event.key === "-") {
      swallow(event);
      adjustMagnifierZoom(-0.5);
      return;
    }
  }
  // In Single Page view (ScrollMode.PAGE === 3), let Space / Shift+Space advance or go back
  // whenever the slide fits or is already at the bottom/top edge (pdf.js only did this for literal "page-fit").
  if (!event.ctrlKey && !event.metaKey && !event.altKey && (event.code === "Space" || event.key === " ")) {
    const inUi =
      menuOpen() ||
      copilotOpen() ||
      event.target?.closest?.(".pdf-menu-root, .pdf-popup, #findbar, #viewsManager, .doorHanger, .doorHangerRight");
    const viewer = !inUi && pdfViewer();
    if (viewer?.pdfDocument && viewer.scrollMode === 3) {
      const scroller = document.getElementById("viewerContainer");
      const pageBox = viewer.getPageView(viewer.currentPageNumber - 1)?.div.getBoundingClientRect();
      const sr = scroller?.getBoundingClientRect();
      const fits = !pageBox || !sr || pageBox.height <= sr.height + 16;
      const atBottom = !pageBox || !sr || pageBox.bottom <= sr.bottom + 8;
      const atTop = !pageBox || !sr || pageBox.top >= sr.top - 8;
      const shouldTurn = event.shiftKey ? fits || atTop : fits || atBottom;
      if (document.activeElement?.closest?.("#toolbarContainer")) {
        document.activeElement.blur();
      }
      if (shouldTurn) {
        swallow(event);
        if (event.shiftKey) {
          viewer.previousPage();
        } else {
          viewer.nextPage();
        }
        if (scroller) {
          alignInitialPageTop(viewer.currentPageNumber);
        }
        return;
      }
      scroller?.focus({ preventScroll: true });
    }
  }
  // Shift+I always opens the Finder image picker directly in the screenshot folder.
  if (!event.ctrlKey && !event.metaKey && !event.altKey && event.shiftKey && key === "i") {
    swallow(event);
    activateTool("image", "file");
    return;
  }
  // Shift+A picks the arched arrow tool.
  if (!event.ctrlKey && !event.metaKey && !event.altKey && event.shiftKey && key === "a") {
    swallow(event);
    activateTool("arrow", "arched");
    return;
  }
  // Shift+M picks the straight-line freehand highlighter (ignores PDF text layer).
  if (!event.ctrlKey && !event.metaKey && !event.altKey && event.shiftKey && key === "m") {
    swallow(event);
    activateTool("marker");
    return;
  }
  // S, H, M, P, O, A, T, E and I pick Select, Hand, Highlight, Pen, Smart shapes, Arrow, Text box, Eraser and Image. pdf.js has S/H, but only for its own cursor tools, so with
  // another tool (say, Highlight) on, its S changed nothing.
  if (!event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && key in TOOL_SHORTCUTS) {
    swallow(event);
    activateTool(TOOL_SHORTCUTS[key], key === "a" ? "straight" : undefined);
    return;
  }
  // Escape closes one thing, innermost first.
  if (event.key === "Escape") {
    hideSelectionBar();
    if (magnifierOpen()) {
      closeMagnifier();
    } else if (menuOpen()) {
      closeMenu();
    } else if (copilotOpen()) {
      closeCopilot();
    } else if (cardId()) {
      closeCard({ discard: true });
    } else if (hasThumbnailSelection()) {
      clearThumbnailSelection();
    } else if (hasLassoSelection()) {
      clearLassoSelection();
    } else if (activeTool() !== "select") {
      backToSelect();
    } else if (model.selectedId()) {
      model.select(null);
    } else {
      return;
    }
    swallow(event);
    return;
  }
  if ((event.key === "Delete" || event.key === "Backspace") && !withModifier) {
    if (hasLassoSelection()) {
      swallow(event);
      deleteLassoSelection();
    } else if (model.selectedId()) {
      swallow(event);
      deleteThread(model.selectedId());
    } else if (hasThumbnailSelection()) {
      swallow(event);
      deleteSelectedThumbnails();
    } else {
      const focusedThumb = document.activeElement?.closest?.("#thumbnailsView .thumbnailImageContainer[page-number]");
      if (focusedThumb) {
        swallow(event);
        hostCommand("pdf-editor.deletePage", Number(focusedThumb.getAttribute("page-number")));
      }
    }
  }
}
