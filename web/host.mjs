/**
 * Browser/iPad PWA host shim for PDF Studio.
 * Synchronously installs `window.acquireVsCodeApi` and `window.pdfStudio` so the exact same
 * `resources/viewer/*` code runs unchanged in iPad Safari, with IndexedDB offline caching
 * and direct Google Drive REST API v3 sync.
 */
import {
  collectBakedImageIds,
  hydrateSidecarImages,
  imageAssetNameFor,
  mergeAnnotationLists,
  stripBakedImagesForSidecar,
} from "./pdf-helpers.mjs";
import * as gdrive from "./gdrive.mjs";
import {
  deleteCachedFile,
  getCachedFile,
  getMeta,
  listCachedFileMeta,
  listCachedFilesInFolder,
  listDirtyFiles,
  putCachedFile,
  putDraft,
  setMeta,
} from "./storage.mjs";

let pdfEnginePromise = null;
let pdfWorker = null;
let pdfWorkerFailed = false;
let pdfWorkerSeq = 1;
const pdfWorkerPending = new Map();

function resetPdfWorker(err) {
  const prev = pdfWorker;
  pdfWorker = null;
  if (prev) {
    try {
      prev.terminate();
    } catch {
      // ignore
    }
  }
  const error = err instanceof Error ? err : new Error(err || "PDF worker crashed");
  for (const entry of pdfWorkerPending.values()) {
    entry.reject(error);
  }
  pdfWorkerPending.clear();
}

function getPdfWorker() {
  if (pdfWorker) {
    return pdfWorker;
  }
  if (pdfWorkerFailed || typeof Worker !== "function") {
    return null;
  }
  try {
    const worker = new Worker(new URL("./pdf-worker.mjs", import.meta.url), { type: "module" });
    worker.addEventListener("message", (event) => {
      const { id, ok, result, error } = event.data ?? {};
      const entry = pdfWorkerPending.get(id);
      if (!entry) return;
      pdfWorkerPending.delete(id);
      if (ok) {
        entry.resolve(result);
      } else {
        entry.reject(new Error(error || "PDF worker error"));
      }
    });
    worker.addEventListener("error", (event) => {
      const hadNoSuccess = pdfWorkerSeq <= 2;
      if (hadNoSuccess) {
        pdfWorkerFailed = true;
      }
      resetPdfWorker(event?.message || "PDF worker failed");
    });
    pdfWorker = worker;
    return worker;
  } catch {
    pdfWorkerFailed = true;
    return null;
  }
}

function callPdfWorker(op, args) {
  const worker = getPdfWorker();
  if (!worker) {
    return import("./pdf-engine.mjs").then((engine) => engine[op](...args));
  }
  const id = pdfWorkerSeq++;
  return new Promise((resolve, reject) => {
    pdfWorkerPending.set(id, { resolve, reject });
    try {
      worker.postMessage({ id, op, args });
    } catch (err) {
      pdfWorkerPending.delete(id);
      pdfWorkerFailed = true;
      resetPdfWorker(err);
      import("./pdf-engine.mjs").then((engine) => engine[op](...args)).then(resolve, reject);
    }
  });
}

function getPdfEngine() {
  return (pdfEnginePromise ??= import("./pdf-helpers.mjs").then(({ mergeAnnotationLists, pageAfter }) => {
    if (typeof Worker !== "function" || pdfWorkerFailed) {
      return import("./pdf-engine.mjs");
    }
    return {
      mergeAnnotationLists,
      pageAfter,
      parsePdf: (...args) => callPdfWorker("parsePdf", args),
      mergeAnnotations: (...args) => callPdfWorker("mergeAnnotations", args),
      deletePages: (...args) => callPdfWorker("deletePages", args),
      rotatePages: (...args) => callPdfWorker("rotatePages", args),
      perform: (...args) => callPdfWorker("perform", args),
      createPdf: (...args) => callPdfWorker("createPdf", args),
      insertPageWithTemplate: (...args) => callPdfWorker("insertPageWithTemplate", args),
    };
  }));
}

globalThis.__PDF_STUDIO_FONTS_BASE__ = "./resources/fonts/";
globalThis.__PDF_STUDIO_WEB__ = true;

const STATE_KEY = "ps_web_state_v1";
const PRESET_SCALES = new Set(["auto", "page-width", "page-fit", "page-actual", "page-height"]);

function validScale(scale) {
  if (scale === null || scale === undefined) return null;
  const str = String(scale).trim();
  if (!str) return null;
  if (PRESET_SCALES.has(str)) return str;
  const num = Number(str);
  if (Number.isFinite(num) && num >= 0.1 && num <= 10) {
    return String(num);
  }
  return null;
}

function validScrollMode(mode) {
  return Number.isInteger(mode) && mode >= 0 && mode <= 3 ? mode : null;
}

function validSpreadMode(mode) {
  return Number.isInteger(mode) && mode >= 0 && mode <= 2 ? mode : null;
}

function cloneAnnotations(annotations) {
  if (!Array.isArray(annotations)) {
    return [];
  }
  if (typeof structuredClone === "function") {
    return structuredClone(annotations);
  }
  return JSON.parse(JSON.stringify(annotations));
}

function loadState() {
  try {
    const raw = localStorage.getItem(STATE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      return {
        workspaces: parsed?.workspaces && typeof parsed.workspaces === "object" ? parsed.workspaces : {},
        activeWorkspace: parsed?.activeWorkspace ?? null,
        fileViews: parsed?.fileViews && typeof parsed.fileViews === "object" ? parsed.fileViews : {},
        preferences: parsed?.preferences && typeof parsed.preferences === "object" ? parsed.preferences : {},
        toolbarHidden: Boolean(parsed?.toolbarHidden),
      };
    }
  } catch {
    // ignore corrupt state
  }
  return {
    workspaces: {},
    activeWorkspace: null,
    fileViews: {},
    preferences: {},
    toolbarHidden: false,
  };
}

const state = loadState();
let saveStateTimer = 0;

function saveState() {
  clearTimeout(saveStateTimer);
  saveStateTimer = setTimeout(() => {
    try {
      localStorage.setItem(STATE_KEY, JSON.stringify(state));
    } catch {
      // ignore quota failures
    }
  }, 150);
}

// Keep #pdf-config preferences in sync before viewer core.mjs reads it synchronously.
const configMeta = document.getElementById("pdf-config");
if (configMeta?.dataset.config) {
  try {
    const cfg = JSON.parse(configMeta.dataset.config);
    cfg.preferences = state.preferences || {};
    configMeta.dataset.config = JSON.stringify(cfg);
  } catch {
    // ignore
  }
}

// --- State helpers -----------------------------------------------------------------------

function getWorkspace(wsPath) {
  return wsPath ? state.workspaces[wsPath] ?? null : null;
}

function listWorkspaces() {
  return Object.values(state.workspaces).sort((a, b) => (b.lastOpened ?? 0) - (a.lastOpened ?? 0));
}

function emitWorkspaceChanged() {
  const ws = getWorkspace(state.activeWorkspace);
  window.dispatchEvent(
    new CustomEvent("ps:workspace-changed", {
      detail: { workspace: ws ? { name: ws.name, path: ws.path } : null },
    }),
  );
}

function touchWorkspace(wsPath, info = {}) {
  const existing = state.workspaces[wsPath];
  if (existing) {
    existing.lastOpened = Date.now();
    if (info.name) existing.name = info.name;
    if (info.folderId) existing.folderId = info.folderId;
    if (info.source) existing.source = info.source;
  } else {
    state.workspaces[wsPath] = {
      path: wsPath,
      name: info.name || "Workspace",
      source: info.source || "local",
      folderId: info.folderId || null,
      lastOpened: Date.now(),
      openFiles: [],
      activeFile: null,
    };
  }
  state.activeWorkspace = wsPath;
  saveState();
  emitWorkspaceChanged();
  return state.workspaces[wsPath];
}

function ensureOpenFile(wsPath, filePath, meta = {}) {
  const ws = touchWorkspace(wsPath);
  const idx = ws.openFiles.findIndex((f) => f.path === filePath);
  let entry;
  if (idx !== -1) {
    entry = ws.openFiles.splice(idx, 1)[0];
    if (meta.name) entry.name = meta.name;
    if (meta.relPath) entry.relPath = meta.relPath;
    if (meta.driveId) entry.driveId = meta.driveId;
    if (meta.source) entry.source = meta.source;
  } else {
    const remembered = state.fileViews[filePath];
    entry = {
      path: filePath,
      name: meta.name || "document.pdf",
      relPath: meta.relPath || meta.name || "document.pdf",
      source: meta.source || (filePath.startsWith("gdrive:") ? "gdrive" : "local"),
      driveId: meta.driveId || (filePath.startsWith("gdrive:") ? filePath.slice("gdrive:".length) : null),
      page: remembered?.page ?? 1,
      scale: validScale(remembered?.scale) ?? "auto",
      left: remembered?.left ?? null,
      top: remembered?.top ?? null,
      scrollMode: validScrollMode(remembered?.scrollMode),
      spreadMode: validSpreadMode(remembered?.spreadMode),
    };
  }
  entry.scale = validScale(entry.scale) ?? "auto";
  entry.scrollMode = validScrollMode(entry.scrollMode);
  entry.spreadMode = validSpreadMode(entry.spreadMode);
  ws.openFiles.unshift(entry);
  ws.activeFile = filePath;
  saveState();
  return entry;
}

function updateFileView(wsPath, filePath, view) {
  if (!view || typeof view !== "object") return;
  const apply = (target) => {
    if (typeof view.page === "number" && Number.isFinite(view.page) && view.page >= 1) {
      target.page = view.page;
    }
    const nextScale = validScale(view.scale);
    if (nextScale) {
      target.scale = nextScale;
    }
    if (typeof view.left === "number" && Number.isFinite(view.left)) {
      target.left = view.left;
    } else if (view.left === null) {
      target.left = null;
    }
    if (typeof view.top === "number" && Number.isFinite(view.top)) {
      target.top = view.top;
    } else if (view.top === null) {
      target.top = null;
    }
    const nextScroll = validScrollMode(view.scrollMode);
    if (nextScroll !== null) {
      target.scrollMode = nextScroll;
    } else if (view.scrollMode === null) {
      target.scrollMode = null;
    }
    const nextSpread = validSpreadMode(view.spreadMode);
    if (nextSpread !== null) {
      target.spreadMode = nextSpread;
    } else if (view.spreadMode === null) {
      target.spreadMode = null;
    }
  };
  const remembered =
    state.fileViews[filePath] ??
    (state.fileViews[filePath] = { page: 1, scale: "auto", left: null, top: null, scrollMode: null, spreadMode: null });
  apply(remembered);
  const ws = getWorkspace(wsPath);
  const entry = ws?.openFiles.find((f) => f.path === filePath);
  if (entry) {
    apply(entry);
  }
  saveState();
}

function removeOpenFile(wsPath, filePath) {
  const ws = getWorkspace(wsPath);
  if (!ws) return null;
  const idx = ws.openFiles.findIndex((f) => f.path === filePath);
  if (idx !== -1) ws.openFiles.splice(idx, 1);
  if (ws.activeFile === filePath) {
    const next = ws.openFiles[Math.min(idx, ws.openFiles.length - 1)] ?? null;
    ws.activeFile = next ? next.path : null;
  }
  saveState();
  return ws.activeFile;
}

function removeWorkspace(wsPath) {
  delete state.workspaces[wsPath];
  if (state.activeWorkspace === wsPath) {
    state.activeWorkspace = listWorkspaces()[0]?.path ?? null;
  }
  saveState();
  emitWorkspaceChanged();
}

// --- In-memory PDF document wrapper (mirrors src/document.cjs) ---------------------------

class BrowserPdfDoc {
  constructor(id, meta, baseBytes, parsed) {
    this.id = id;
    this.name = meta.name || "document.pdf";
    this.relPath = meta.relPath || this.name;
    this.source = meta.source || "local";
    this.driveId = meta.driveId || null;
    this.folderId = meta.folderId || null;
    this.parentId = meta.parentId || null;
    this.modifiedTime = meta.modifiedTime ?? null;
    this.pageCount = meta.pageCount ?? parsed.pageCount ?? null;
    this.sidecarId = meta.sidecarId ?? null;
    this.sidecarUpdatedAt = meta.sidecarUpdatedAt ?? null;
    this.sidecarDriveModifiedTime = meta.sidecarDriveModifiedTime ?? null;
    this.unbaked = Boolean(meta.unbaked);
    this.pdfBytesDirty = Boolean(meta.pdfBytesDirty);
    this.bakedImageIds = new Set(
      Array.isArray(meta.bakedImageIds)
        ? meta.bakedImageIds
        : collectBakedImageIds(parsed.annotations),
    );
    this.uploadedImageAssets = new Set(
      Array.isArray(meta.uploadedImageAssets) ? meta.uploadedImageAssets : [],
    );
    this.readOnly = parsed.readOnly;
    this.state = {
      baseBytes: baseBytes instanceof Uint8Array ? baseBytes : new Uint8Array(baseBytes),
      viewBytes: parsed.viewBytes instanceof Uint8Array ? parsed.viewBytes : new Uint8Array(parsed.viewBytes),
      annotations: cloneAnnotations(parsed.annotations),
      formData: null,
    };
    this.baseAnnotations =
      meta.baseAnnotations === null
        ? null
        : Array.isArray(meta.baseAnnotations)
          ? cloneAnnotations(meta.baseAnnotations)
          : cloneAnnotations(parsed.annotations);
    this.undoStack = [];
    this.redoStack = [];
    this.dirty = false;
    this.revision = 0;
    this.structureVersion = 0;
  }

  get baseBytes() {
    return this.state.baseBytes;
  }

  get viewBytes() {
    return this.state.viewBytes;
  }

  viewPayload() {
    const data = this.state.formData ?? this.state.viewBytes;
    return {
      // Clone so pdf.js transferring the buffer to its worker never detaches our cached copy.
      data: (data instanceof Uint8Array ? data : new Uint8Array(data)).slice(),
      annotations: cloneAnnotations(this.state.annotations),
      readOnly: this.readOnly,
    };
  }

  commit(label, annotations, formData = undefined) {
    const prev = {
      baseBytes: this.state.baseBytes,
      viewBytes: this.state.viewBytes,
      annotations: this.state.annotations,
      formData: this.state.formData,
    };
    const next = {
      baseBytes: this.state.baseBytes,
      viewBytes: this.state.viewBytes,
      annotations: annotations !== undefined ? [...annotations] : this.state.annotations,
      formData: formData !== undefined ? formData : this.state.formData,
    };
    this.undoStack.push({ label, state: prev });
    if (this.undoStack.length > 100) this.undoStack.shift();
    this.redoStack = [];
    if ((prev.formData ?? null) !== (next.formData ?? null)) {
      this.pdfBytesDirty = true;
    }
    this.state = next;
    this.revision += 1;
    this.dirty = true;
    if (this.source === "gdrive") {
      this.unbaked = true;
    }
    emitSyncState();
    return { needsFullReload: (prev.formData ?? null) !== (next.formData ?? null) || prev.viewBytes !== next.viewBytes };
  }

  async applyPageTransform(label, snapshot, transformFn) {
    if (this.readOnly) {
      throw new Error("Cannot modify pages of a read-only PDF.");
    }
    const { mergeAnnotations, parsePdf } = await getPdfEngine();
    const annotations = snapshot?.annotations ?? this.state.annotations;
    const formData = snapshot?.formData ?? this.state.formData;
    const source = formData ? new Uint8Array(formData) : this.state.baseBytes;
    const merged = await mergeAnnotations(source, annotations);
    let nextBaseBytes;
    try {
      nextBaseBytes = await transformFn(merged);
    } catch (err) {
      if (!formData && this.state.viewBytes && /out of range/i.test(String(err?.message || err))) {
        const recovered = await mergeAnnotations(this.state.viewBytes, annotations);
        nextBaseBytes = await transformFn(recovered);
      } else {
        throw err;
      }
    }
    if (!nextBaseBytes) {
      return null;
    }
    const parsed = await parsePdf(nextBaseBytes);
    if (parsed.readOnly) {
      throw new Error(parsed.readOnly);
    }
    const prev = {
      baseBytes: this.state.baseBytes,
      viewBytes: this.state.viewBytes,
      annotations: cloneAnnotations(this.state.annotations),
      formData: this.state.formData,
    };
    this.undoStack.push({ label, state: prev });
    if (this.undoStack.length > 100) this.undoStack.shift();
    this.redoStack = [];
    this.readOnly = parsed.readOnly;
    this.pageCount = parsed.pageCount ?? this.pageCount;
    this.pdfBytesDirty = true;
    this.state = {
      baseBytes: nextBaseBytes,
      viewBytes: parsed.viewBytes,
      annotations: cloneAnnotations(parsed.annotations),
      formData: null,
    };
    this.bakedImageIds = collectBakedImageIds(parsed.annotations);
    this.baseAnnotations = cloneAnnotations(this.state.annotations);
    this.revision += 1;
    this.structureVersion += 1;
    this.dirty = true;
    emitSyncState();
    return { needsFullReload: true };
  }

  undo() {
    const entry = this.undoStack.pop();
    if (!entry) return null;
    const prev = this.state;
    this.redoStack.push({ label: entry.label, state: prev });
    this.state = entry.state;
    const needsFullReload = (prev.formData ?? null) !== (this.state.formData ?? null) || prev.viewBytes !== this.state.viewBytes;
    if (needsFullReload) {
      this.structureVersion += 1;
      this.pdfBytesDirty = true;
    }
    this.revision += 1;
    this.dirty = true;
    if (this.source === "gdrive") {
      this.unbaked = true;
    }
    emitSyncState();
    return {
      label: entry.label,
      annotations: cloneAnnotations(this.state.annotations),
      needsFullReload,
    };
  }

  redo() {
    const entry = this.redoStack.pop();
    if (!entry) return null;
    const prev = this.state;
    this.undoStack.push({ label: entry.label, state: prev });
    this.state = entry.state;
    const needsFullReload = (prev.formData ?? null) !== (this.state.formData ?? null) || prev.viewBytes !== this.state.viewBytes;
    if (needsFullReload) {
      this.structureVersion += 1;
      this.pdfBytesDirty = true;
    }
    this.revision += 1;
    this.dirty = true;
    if (this.source === "gdrive") {
      this.unbaked = true;
    }
    emitSyncState();
    return {
      label: entry.label,
      annotations: cloneAnnotations(this.state.annotations),
      needsFullReload,
    };
  }

  async bakeBytes(snapshot) {
    const { mergeAnnotations, parsePdf } = await getPdfEngine();
    const rev = this.revision;
    const startStructure = this.structureVersion;
    const annotations = snapshot?.annotations ?? this.state.annotations;
    const formData = snapshot?.formData ?? this.state.formData;
    const source = formData ? new Uint8Array(formData) : this.state.baseBytes;
    const outBytes = await mergeAnnotations(source, annotations);
    if (this.structureVersion !== startStructure) {
      return null;
    }
    const keepAnnotations = this.revision === rev ? cloneAnnotations(annotations) : this.state.annotations;
    if (formData) {
      const parsed = await parsePdf(outBytes);
      if (this.structureVersion !== startStructure) {
        return null;
      }
      this.readOnly = parsed.readOnly;
      this.pageCount = parsed.pageCount ?? this.pageCount;
      this.state = {
        baseBytes: outBytes,
        viewBytes: parsed.viewBytes,
        annotations: this.revision === rev ? cloneAnnotations(annotations) : this.state.annotations,
        formData: null,
      };
    } else {
      // Skip the redundant second full-PDF parse when only annotations changed.
      this.state = {
        baseBytes: outBytes,
        viewBytes: this.state.viewBytes,
        annotations: keepAnnotations,
        formData: null,
      };
    }
    return outBytes;
  }

  async buildBytes(snapshot) {
    return this.bakeBytes(snapshot);
  }
}

// --- Runtime host state ------------------------------------------------------------------

const openDocs = new Map();
const driveMetaCache = new Map();
const remoteNewerFiles = new Map();
const shellListeners = new Set();
const stickyShellActions = new Map();
const pendingSnapshots = new Map();
let activeFile = null;
let activeFileLoaded = false;
let pageCommandQueue = Promise.resolve();
let viewerReady = false;
let pendingReqId = 1;
let saveQueue = Promise.resolve();
let syncingNow = false;
let bakingNow = false;
const IPAD_LOCAL_AUTOSAVE_MS = 600;
const IPAD_DRIVE_AUTOSAVE_MS = 3500;
const IPAD_FRESHNESS_POLL_MS = 15_000;
const IPAD_FRESHNESS_MIN_GAP_MS = 8_000;
const autosaveTimers = new Map();
const remoteAssetCache = new Map();
let lastAuthExpiredToastAt = 0;
let lastFreshnessCheckAt = 0;

async function prepareSidecarAnnotations(parentId, annotations, bakedImageIds, uploadedImageAssets, { interactive = false } = {}) {
  if (!Array.isArray(annotations)) {
    return [];
  }
  if (parentId && uploadedImageAssets && navigator.onLine && gdrive.isSignedIn()) {
    for (const a of annotations) {
      if (
        a?.kind !== "image" ||
        typeof a.image !== "string" ||
        !a.image.startsWith("data:") ||
        bakedImageIds?.has(a.id) ||
        uploadedImageAssets.has(a.id)
      ) {
        continue;
      }
      const assetName = imageAssetNameFor(a);
      if (!assetName) {
        continue;
      }
      try {
        const res = await gdrive.uploadSidecarAsset(parentId, assetName, a.image, { interactive });
        if (res?.id) {
          uploadedImageAssets.add(a.id);
          remoteAssetCache.set(`${parentId}/${assetName}`, a.image);
        }
      } catch {
        // Keep inline data URL as safe fallback if asset upload fails.
      }
    }
  }
  return stripBakedImagesForSidecar(annotations, bakedImageIds, uploadedImageAssets);
}

async function hydrateRemoteSidecarAnnotations(parentId, sidecarAnnotations, ...sources) {
  const baseList = hydrateSidecarImages(sidecarAnnotations, ...sources);
  if (!parentId || !Array.isArray(baseList) || !navigator.onLine || !gdrive.isSignedIn()) {
    return baseList;
  }
  let changed = false;
  const out = [];
  for (const a of baseList) {
    if (a?.kind === "image" && !a.image && typeof a.imageRef === "string") {
      const cacheKey = `${parentId}/${a.imageRef}`;
      let dataUrl = remoteAssetCache.get(cacheKey) ?? null;
      if (!dataUrl) {
        dataUrl = await gdrive.downloadSidecarAsset(parentId, a.imageRef, { interactive: false }).catch(() => null);
        if (dataUrl) {
          remoteAssetCache.set(cacheKey, dataUrl);
        }
      }
      if (dataUrl) {
        const { imageRef: _ref, imageOmitted: _omitted, ...rest } = a;
        out.push({ ...rest, image: dataUrl });
        changed = true;
        continue;
      }
    }
    out.push(a);
  }
  return changed ? out : baseList;
}
let freshnessCheckInFlight = false;
let activePointerCount = 0;
let pendingFreshnessAfterPointer = false;

function emitShellAction(action, payload) {
  if (action === "empty-state" || action === "toolbar-hidden") {
    stickyShellActions.set(action, payload);
  }
  for (const cb of shellListeners) {
    cb({ action, payload });
  }
}

function toast(message, kind = "info") {
  emitShellAction("toast", { message, kind });
}

function emitSyncState() {
  const doc = activeFile ? openDocs.get(activeFile) : null;
  const timerEntry = doc ? autosaveTimers.get(doc.id) : null;
  const canAutoDrive = Boolean(
    doc?.source === "gdrive" &&
      doc?.driveId &&
      !doc?.pdfBytesDirty &&
      navigator.onLine &&
      gdrive.getClientId() &&
      gdrive.isSignedIn(),
  );
  const authExpired = Boolean(
    doc?.source === "gdrive" &&
      doc?.driveId &&
      navigator.onLine &&
      gdrive.getClientId() &&
      !gdrive.isSignedIn(),
  );
  const pendingSync = Boolean(timerEntry && (timerEntry.localTimer || (timerEntry.driveTimer && canAutoDrive)));
  window.dispatchEvent(
    new CustomEvent("ps:sync-state", {
      detail: {
        dirty: Boolean(doc?.dirty),
        offline: !navigator.onLine,
        authExpired,
        syncing: syncingNow,
        pendingSync,
        remoteUpdate: Boolean(doc && remoteNewerFiles.has(doc.id)),
        isDrive: Boolean(doc?.source === "gdrive" && doc?.driveId),
        unbaked: Boolean(doc?.unbaked || doc?.pdfBytesDirty),
        baking: bakingNow,
      },
    }),
  );
}

function buildCachedRecord(doc, overrides = {}) {
  return {
    id: doc.id,
    name: doc.name,
    relPath: doc.relPath || doc.name,
    source: doc.source,
    driveId: doc.driveId ?? null,
    folderId: doc.folderId ?? null,
    parentId: doc.parentId ?? null,
    modifiedTime: doc.modifiedTime ?? null,
    pageCount: doc.pageCount ?? null,
    bytes: doc.state.baseBytes,
    viewBytes: doc.state.viewBytes,
    annotations: doc.state.annotations,
    baseAnnotations: Array.isArray(doc.baseAnnotations) ? doc.baseAnnotations : null,
    sidecarId: doc.sidecarId ?? null,
    sidecarUpdatedAt: doc.sidecarUpdatedAt ?? null,
    sidecarDriveModifiedTime: doc.sidecarDriveModifiedTime ?? null,
    unbaked: Boolean(doc.unbaked),
    pdfBytesDirty: Boolean(doc.pdfBytesDirty),
    bakedImageIds: [...(doc.bakedImageIds ?? [])],
    uploadedImageAssets: [...(doc.uploadedImageAssets ?? [])],
    dirty: Boolean(doc.dirty),
    ...overrides,
  };
}

function buildDraftRecord(doc, overrides = {}) {
  return {
    id: doc.id,
    annotations: doc.state.annotations,
    baseAnnotations: Array.isArray(doc.baseAnnotations) ? doc.baseAnnotations : null,
    parentId: doc.parentId ?? null,
    pageCount: doc.pageCount ?? null,
    sidecarId: doc.sidecarId ?? null,
    sidecarUpdatedAt: doc.sidecarUpdatedAt ?? null,
    sidecarDriveModifiedTime: doc.sidecarDriveModifiedTime ?? null,
    unbaked: Boolean(doc.unbaked),
    pdfBytesDirty: Boolean(doc.pdfBytesDirty),
    bakedImageIds: [...(doc.bakedImageIds ?? [])],
    uploadedImageAssets: [...(doc.uploadedImageAssets ?? [])],
    dirty: Boolean(doc.dirty),
    updatedAt: Date.now(),
    ...overrides,
  };
}

function cancelDocAutosave(filePath) {
  if (!filePath) return;
  const entry = autosaveTimers.get(filePath);
  if (!entry) return;
  clearTimeout(entry.localTimer);
  clearTimeout(entry.driveTimer);
  autosaveTimers.delete(filePath);
}

async function persistDocDraftLocally(doc) {
  if (!doc) return;
  const targetRev = doc.revision;
  if (doc.source !== "gdrive" && !doc.pdfBytesDirty) {
    await putDraft(buildDraftRecord(doc, { dirty: false, unbaked: false }));
    if (doc.revision === targetRev) {
      doc.dirty = false;
      doc.baseAnnotations = cloneAnnotations(doc.state.annotations);
      emitSyncState();
    }
    return;
  }
  await putDraft(buildDraftRecord(doc));
}

function autosaveDriveSidecar(filePath) {
  const run = async () => {
    const doc = openDocs.get(filePath);
    if (
      doc?.dirty &&
      doc?.source === "gdrive" &&
      doc?.driveId &&
      !doc?.pdfBytesDirty &&
      navigator.onLine &&
      gdrive.getClientId() &&
      !gdrive.isSignedIn() &&
      Date.now() - lastAuthExpiredToastAt > 60_000
    ) {
      lastAuthExpiredToastAt = Date.now();
      toast("Google Drive session expired — tap the orange ! icon to reconnect & sync", "error");
    }
    if (
      !doc ||
      !doc.dirty ||
      doc.source !== "gdrive" ||
      !doc.driveId ||
      doc.pdfBytesDirty ||
      !navigator.onLine ||
      !gdrive.getClientId() ||
      !gdrive.isSignedIn()
    ) {
      return false;
    }
    const targetRev = doc.revision;
    const localAnnotations = [...doc.state.annotations];
    syncingNow = true;
    emitSyncState();
    try {
      const nowIso = new Date().toISOString();
      doc.unbaked = true;
      await putDraft(buildDraftRecord(doc, { sidecarUpdatedAt: nowIso }));

      const parentId = await resolveParentId(doc, { interactive: false });
      if (!parentId) {
        return false;
      }

      let annotationsToWrite = localAnnotations;
      let mergedWithRemote = false;
      const remoteSidecar = await gdrive.findSidecarFile(parentId, doc.name, { interactive: false }).catch(() => null);
      if (isSidecarNewer(remoteSidecar, doc.sidecarDriveModifiedTime)) {
        const remoteSc = await gdrive.downloadSidecar(remoteSidecar.id, { interactive: false }).catch(() => null);
        if (
          remoteSc &&
          Array.isArray(remoteSc.annotations) &&
          (!remoteSc.pageCount || !doc.pageCount || remoteSc.pageCount === doc.pageCount)
        ) {
          const { mergeAnnotationLists } = await getPdfEngine();
          const hydratedRemote = await hydrateRemoteSidecarAnnotations(
            parentId,
            remoteSc.annotations,
            localAnnotations,
            doc.baseAnnotations,
          );
          const merged = mergeAnnotationLists(doc.baseAnnotations, localAnnotations, hydratedRemote);
          annotationsToWrite = merged.annotations;
          mergedWithRemote = merged.changedFromLocal;
        }
      }

      const payload = {
        version: 1,
        fileName: doc.name,
        updatedAt: nowIso,
        updatedBy: "ipad",
        unbaked: true,
        pdfModifiedTime: doc.modifiedTime ?? null,
        pageCount: doc.pageCount ?? null,
        annotations: await prepareSidecarAnnotations(
          parentId,
          annotationsToWrite,
          doc.bakedImageIds,
          doc.uploadedImageAssets,
          { interactive: false },
        ),
      };
      const uploaded = await gdrive.uploadSidecar(parentId, doc.name, payload, {
        sidecarId: doc.sidecarId ?? remoteSidecar?.id ?? null,
        interactive: false,
      });

      doc.parentId = parentId;
      doc.sidecarId = uploaded?.id ?? doc.sidecarId ?? remoteSidecar?.id ?? null;
      doc.sidecarUpdatedAt = nowIso;
      doc.sidecarDriveModifiedTime = uploaded?.modifiedTime ?? nowIso;
      doc.unbaked = true;
      doc.baseAnnotations = cloneAnnotations(annotationsToWrite);

      if (doc.revision === targetRev) {
        doc.state.annotations = cloneAnnotations(annotationsToWrite);
        doc.dirty = false;
      } else if (mergedWithRemote) {
        const { mergeAnnotationLists } = await getPdfEngine();
        doc.state.annotations = mergeAnnotationLists(
          localAnnotations,
          doc.state.annotations,
          annotationsToWrite,
        ).annotations;
        doc.dirty = true;
      } else {
        doc.dirty = true;
      }

      remoteNewerFiles.delete(doc.id);
      await putDraft(buildDraftRecord(doc));

      if (mergedWithRemote && doc.id === activeFile) {
        postToViewer({ type: "annotations", annotations: cloneAnnotations(doc.state.annotations) });
        toast("Merged Drive + iPad annotations");
      }
      if (doc.dirty) {
        scheduleDocAutosave(filePath);
      }
      return true;
    } catch {
      // Keep dirty locally so the next online retry or manual Save syncs it.
      doc.dirty = true;
      await putDraft(buildDraftRecord(doc)).catch(() => undefined);
      return false;
    } finally {
      syncingNow = false;
      emitSyncState();
    }
  };
  const promise = saveQueue.then(run);
  saveQueue = promise.catch(() => {});
  return promise;
}

function scheduleDocAutosave(filePath, { immediate = false } = {}) {
  if (!filePath) return;
  const doc = openDocs.get(filePath);
  if (!doc || !doc.dirty) return;
  cancelDocAutosave(filePath);
  const canDriveSidecar = doc.source === "gdrive" && Boolean(doc.driveId) && !doc.pdfBytesDirty;
  if (immediate) {
    void persistDocDraftLocally(doc).catch(() => undefined);
    if (canDriveSidecar) {
      void autosaveDriveSidecar(filePath);
    }
    return;
  }

  const scheduleLocal = (delayMs) =>
    setTimeout(() => {
      const current = autosaveTimers.get(filePath);
      if (activePointerCount > 0) {
        if (current) {
          current.localTimer = scheduleLocal(2000);
        }
        return;
      }
      if (current) {
        current.localTimer = null;
        if (!current.driveTimer) {
          autosaveTimers.delete(filePath);
        }
      }
      const latest = openDocs.get(filePath);
      if (latest?.dirty) {
        void persistDocDraftLocally(latest)
          .catch(() => undefined)
          .finally(() => emitSyncState());
      } else {
        emitSyncState();
      }
    }, delayMs);

  const scheduleDrive = (delayMs) =>
    setTimeout(() => {
      const current = autosaveTimers.get(filePath);
      if (activePointerCount > 0) {
        if (current) {
          current.driveTimer = scheduleDrive(2000);
        }
        return;
      }
      if (current) {
        current.driveTimer = null;
        if (!current.localTimer) {
          autosaveTimers.delete(filePath);
        }
      }
      void autosaveDriveSidecar(filePath).finally(() => emitSyncState());
    }, delayMs);

  const entry = {
    localTimer: scheduleLocal(IPAD_LOCAL_AUTOSAVE_MS),
    driveTimer: canDriveSidecar ? scheduleDrive(IPAD_DRIVE_AUTOSAVE_MS) : null,
  };
  autosaveTimers.set(filePath, entry);
  emitSyncState();
}

async function resolveParentId(doc, { interactive = false } = {}) {
  if (doc.parentId) {
    return doc.parentId;
  }
  const cachedMeta = driveMetaCache.get(doc.id);
  if (cachedMeta?.parentId) {
    doc.parentId = cachedMeta.parentId;
    return doc.parentId;
  }
  const meta = await gdrive.getFileMeta(doc.driveId, { interactive }).catch(() => null);
  const parent = meta?.parents?.[0] ?? doc.folderId ?? null;
  if (parent) {
    doc.parentId = parent;
  }
  return parent;
}

async function applyAnnotationsInPlace(
  filePath,
  doc,
  annotations,
  { sidecarId, sidecarUpdatedAt, sidecarDriveModifiedTime, unbaked, toastMessage } = {},
) {
  doc.state.annotations = cloneAnnotations(annotations);
  doc.baseAnnotations = cloneAnnotations(doc.state.annotations);
  doc.undoStack = [];
  doc.redoStack = [];
  doc.dirty = false;
  if (sidecarId !== undefined) doc.sidecarId = sidecarId;
  if (sidecarUpdatedAt !== undefined) doc.sidecarUpdatedAt = sidecarUpdatedAt;
  if (sidecarDriveModifiedTime !== undefined) doc.sidecarDriveModifiedTime = sidecarDriveModifiedTime;
  if (unbaked !== undefined) doc.unbaked = Boolean(unbaked);
  remoteNewerFiles.delete(filePath);
  await putDraft(buildDraftRecord(doc)).catch(() => undefined);
  if (filePath === activeFile) {
    postToViewer({ type: "annotations", annotations: cloneAnnotations(doc.state.annotations) });
  }
  emitSyncState();
  if (toastMessage) {
    toast(toastMessage);
  }
}

function postToViewer(msg) {
  window.postMessage(msg, "*");
}

function requestSnapshot(flush = true, timeoutMs = 4000) {
  if (!viewerReady || !activeFile) {
    const doc = activeFile ? openDocs.get(activeFile) : null;
    return Promise.resolve({ annotations: doc ? doc.state.annotations : [] });
  }
  const requestId = `snap-${pendingReqId++}`;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingSnapshots.delete(requestId);
      const doc = activeFile ? openDocs.get(activeFile) : null;
      resolve({ annotations: doc ? doc.state.annotations : [] });
    }, timeoutMs);
    pendingSnapshots.set(requestId, (snapshot) => {
      clearTimeout(timer);
      resolve(snapshot);
    });
    postToViewer({ type: "request-snapshot", requestId, flush });
  });
}

async function flushCurrentFileEdits() {
  if (!activeFile) return;
  const doc = openDocs.get(activeFile);
  if (!doc) return;
  const snap = await requestSnapshot(true);
  if (snap?.viewState && (!snap.viewState.filePath || snap.viewState.filePath === activeFile)) {
    updateFileView(state.activeWorkspace, activeFile, snap.viewState);
  }
  if (snap && Array.isArray(snap.annotations)) {
    const prevStr = JSON.stringify(doc.state.annotations);
    const nextStr = JSON.stringify(snap.annotations);
    if (prevStr !== nextStr || snap.formData) {
      doc.commit("Edit", snap.annotations, snap.formData ?? undefined);
    }
  }
}

function sendEmptyState() {
  const ws = getWorkspace(state.activeWorkspace);
  emitShellAction("empty-state", {
    show: true,
    workspace: ws ? { name: ws.name, path: ws.path } : null,
  });
  emitSyncState();
}

function isRemoteNewer(remoteTime, localTime) {
  if (!remoteTime) return false;
  if (!localTime) return true;
  if (remoteTime === localTime) return false;
  const r = Date.parse(remoteTime);
  const l = Date.parse(localTime);
  if (Number.isNaN(r) || Number.isNaN(l)) {
    return remoteTime !== localTime;
  }
  return r > l;
}

function isSidecarNewer(remoteSidecar, localDriveModTime) {
  if (!remoteSidecar?.id) return false;
  if (!localDriveModTime) return true;
  return isRemoteNewer(remoteSidecar.modifiedTime, localDriveModTime);
}

function showConfirmModal({ title, message, buttons }) {
  return new Promise((resolve) => {
    const backdrop = document.createElement("div");
    backdrop.className = "ps-web-modal-backdrop";
    const modal = document.createElement("div");
    modal.className = "ps-web-modal";
    modal.setAttribute("role", "alertdialog");
    modal.setAttribute("aria-modal", "true");

    const heading = document.createElement("h2");
    heading.textContent = title;
    const body = document.createElement("p");
    body.textContent = message;

    const actions = document.createElement("div");
    actions.className = "ps-web-actions";

    const finish = (id) => {
      backdrop.remove();
      resolve(id);
    };

    for (const spec of buttons) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = spec.className || "ps-web-btn";
      btn.textContent = spec.label;
      btn.onclick = () => finish(spec.id);
      actions.append(btn);
    }

    backdrop.addEventListener("mousedown", (event) => {
      if (event.target === backdrop) finish("cancel");
    });

    modal.append(heading, body, actions);
    backdrop.append(modal);
    document.body.append(backdrop);
  });
}

async function reloadActiveFileWithDoc(filePath, freshDoc, { toastMessage } = {}) {
  const snap = filePath === activeFile ? await requestSnapshot(false) : null;
  const ws = getWorkspace(state.activeWorkspace);
  const entry = ws?.openFiles.find((f) => f.path === filePath);
  const viewState = {
    page: snap?.viewState?.page ?? entry?.page ?? 1,
    scale: validScale(snap?.viewState?.scale ?? entry?.scale) ?? "auto",
    left: snap?.viewState?.left ?? entry?.left ?? null,
    top: snap?.viewState?.top ?? entry?.top ?? null,
    scrollMode: validScrollMode(snap?.viewState?.scrollMode ?? entry?.scrollMode),
    spreadMode: validSpreadMode(snap?.viewState?.spreadMode ?? entry?.spreadMode),
  };
  openDocs.set(filePath, freshDoc);
  remoteNewerFiles.delete(filePath);
  if (filePath === activeFile) {
    activeFileLoaded = false;
    postToViewer({
      type: "load",
      ...freshDoc.viewPayload(),
      filePath,
      fileName: freshDoc.name,
      page: viewState.page,
      viewState,
      keepSidebar: true,
    });
  }
  emitSyncState();
  if (toastMessage) {
    toast(toastMessage);
  }
}

async function downloadAndCacheDriveDoc(filePath, baseMeta = {}, { interactive = false, prefetchedMeta = null } = {}) {
  const driveId = baseMeta.driveId || filePath.slice("gdrive:".length);
  const ws = getWorkspace(state.activeWorkspace);
  const { parsePdf } = await getPdfEngine();
  const [bytes, remoteMeta] = await Promise.all([
    gdrive.downloadFile(driveId, { interactive }),
    prefetchedMeta ? Promise.resolve(prefetchedMeta) : gdrive.getFileMeta(driveId, { interactive: false }).catch(() => null),
  ]);
  const name = remoteMeta?.name || baseMeta.name || "document.pdf";
  const relPath = baseMeta.relPath || name;
  const folderId = baseMeta.folderId || ws?.folderId || null;
  const parentId = remoteMeta?.parents?.[0] ?? baseMeta.parentId ?? folderId ?? null;
  const modifiedTime = remoteMeta?.modifiedTime ?? baseMeta.modifiedTime ?? null;
  const parsed = await parsePdf(bytes);

  let annotations = parsed.annotations;
  let sidecarId = null;
  let sidecarUpdatedAt = null;
  let sidecarDriveModifiedTime = null;
  let unbaked = false;

  if (parentId && gdrive.isSignedIn()) {
    const sidecarMeta = await gdrive.findSidecarFile(parentId, name, { interactive: false }).catch(() => null);
    if (sidecarMeta?.id) {
      sidecarId = sidecarMeta.id;
      sidecarDriveModifiedTime = sidecarMeta.modifiedTime ?? null;
      const sc = await gdrive.downloadSidecar(sidecarMeta.id, { interactive: false }).catch(() => null);
      if (
        sc &&
        Array.isArray(sc.annotations) &&
        (!sc.pageCount || !parsed.pageCount || sc.pageCount === parsed.pageCount) &&
        (!modifiedTime || (sc.updatedAt && isRemoteNewer(sc.updatedAt, modifiedTime)) || (sc.updatedBy === "ipad" && sidecarMeta.modifiedTime && !isRemoteNewer(modifiedTime, sidecarMeta.modifiedTime)))
      ) {
        annotations = await hydrateRemoteSidecarAnnotations(parentId, sc.annotations, parsed.annotations);
        sidecarUpdatedAt = sc.updatedAt ?? sidecarMeta.modifiedTime ?? null;
        unbaked = sc.unbaked !== false;
      } else if (sc?.updatedAt) {
        sidecarUpdatedAt = sc.updatedAt;
      }
    }
  }

  const doc = new BrowserPdfDoc(
    filePath,
    {
      name,
      relPath,
      source: "gdrive",
      driveId,
      folderId,
      parentId,
      modifiedTime,
      pageCount: parsed.pageCount ?? null,
      sidecarId,
      sidecarUpdatedAt,
      sidecarDriveModifiedTime,
      unbaked,
      pdfBytesDirty: false,
    },
    bytes,
    { ...parsed, annotations },
  );
  await putCachedFile(buildCachedRecord(doc));
  driveMetaCache.set(filePath, { name, relPath, driveId, folderId, parentId, modifiedTime });
  return doc;
}

async function checkFileFreshness(filePath, { autoReload = true, silent = true } = {}) {
  if (
    !filePath?.startsWith("gdrive:") ||
    !navigator.onLine ||
    !gdrive.getClientId() ||
    !gdrive.isSignedIn() ||
    freshnessCheckInFlight ||
    syncingNow ||
    bakingNow
  ) {
    return false;
  }
  const doc = openDocs.get(filePath);
  if (!doc || doc.source !== "gdrive" || !doc.driveId) {
    return false;
  }
  freshnessCheckInFlight = true;
  lastFreshnessCheckAt = Date.now();
  try {
    const meta = await gdrive.getFileMeta(doc.driveId, { interactive: false });
    const parentId = meta?.parents?.[0] ?? doc.parentId ?? doc.folderId ?? null;
    if (parentId && !doc.parentId) {
      doc.parentId = parentId;
    }
    const sidecarMeta = parentId ? await gdrive.findSidecarFile(parentId, doc.name, { interactive: false }).catch(() => null) : null;
    const pdfNewer = Boolean(meta?.modifiedTime && isRemoteNewer(meta.modifiedTime, doc.modifiedTime));
    const sidecarNewer = isSidecarNewer(sidecarMeta, doc.sidecarDriveModifiedTime);

    if (sidecarNewer && sidecarMeta?.id && !pdfNewer) {
      const sc = await gdrive.downloadSidecar(sidecarMeta.id, { interactive: false }).catch(() => null);
      const pagesMatch = !sc?.pageCount || !doc.pageCount || sc.pageCount === doc.pageCount;
      if (sc && Array.isArray(sc.annotations) && pagesMatch) {
        if (autoReload && !doc.dirty && filePath === activeFile && activePointerCount === 0) {
          const hydratedSc = await hydrateRemoteSidecarAnnotations(parentId, sc.annotations, doc.state.annotations, doc.baseAnnotations);
          await applyAnnotationsInPlace(filePath, doc, hydratedSc, {
            sidecarId: sidecarMeta.id,
            sidecarUpdatedAt: sc.updatedAt ?? sidecarMeta.modifiedTime ?? null,
            sidecarDriveModifiedTime: sidecarMeta.modifiedTime ?? null,
            unbaked: sc.unbaked !== false,
            toastMessage: "Updated annotations from Drive",
          });
          return true;
        } else {
          remoteNewerFiles.set(filePath, sidecarMeta.modifiedTime);
          emitSyncState();
          if (!silent || doc.dirty) {
            toast(
              doc.dirty
                ? "Newer annotations on Drive — Save will merge automatically"
                : "Newer annotations on Google Drive — tap Refresh to load",
            );
          }
          return false;
        }
      }
    }

    if (pdfNewer) {
      if (autoReload && !doc.dirty && filePath === activeFile && activePointerCount === 0) {
        syncingNow = true;
        emitSyncState();
        try {
          const freshDoc = await downloadAndCacheDriveDoc(filePath, doc, { interactive: false, prefetchedMeta: meta });
          if (openDocs.get(filePath) !== doc || doc.dirty || filePath !== activeFile) {
            remoteNewerFiles.set(filePath, meta.modifiedTime);
            emitSyncState();
            return false;
          }
          await reloadActiveFileWithDoc(filePath, freshDoc, { toastMessage: "Updated from Google Drive" });
          return true;
        } finally {
          syncingNow = false;
          emitSyncState();
        }
      } else {
        remoteNewerFiles.set(filePath, meta.modifiedTime);
        emitSyncState();
        if (!silent || doc.dirty) {
          toast("Newer version on Google Drive — tap Refresh to load");
        }
        return false;
      }
    } else if (meta?.modifiedTime) {
      if (!doc.modifiedTime) {
        doc.modifiedTime = meta.modifiedTime;
        await putCachedFile(buildCachedRecord(doc)).catch(() => undefined);
      }
      remoteNewerFiles.delete(filePath);
      emitSyncState();
    }
    return false;
  } catch {
    // Ignore transient offline/auth failures during background freshness check.
    return false;
  } finally {
    freshnessCheckInFlight = false;
  }
}

async function refreshActiveFileFromDrive({ interactive = true } = {}) {
  if (!activeFile) return false;
  const doc = openDocs.get(activeFile);
  if (!doc || doc.source !== "gdrive" || !doc.driveId) {
    toast("Refresh is only available for Google Drive PDFs");
    return false;
  }
  if (!navigator.onLine) {
    toast("You are offline — connect to Wi-Fi to refresh", "error");
    return false;
  }
  if (!gdrive.isSignedIn()) {
    if (!interactive) {
      toast("Sign in to Google Drive to refresh");
      return false;
    }
    try {
      await gdrive.signIn({ interactive: true });
    } catch (err) {
      toast(err?.message || "Google sign-in failed", "error");
      return false;
    }
  }
  let refreshMode = "discard";
  if (doc.dirty) {
    const choice = await showConfirmModal({
      title: "Local changes on this iPad",
      message: `"${doc.name}" has unsaved edits on this iPad. Merge both sets of annotations, or discard your iPad edits and load Google Drive's version?`,
      buttons: [
        { id: "cancel", label: "Cancel", className: "ps-web-btn" },
        { id: "discard", label: "Discard iPad Edits", className: "ps-web-btn danger" },
        { id: "merge", label: "Merge (Keep Both)", className: "ps-web-btn primary" },
      ],
    });
    if (choice !== "discard" && choice !== "merge") {
      return false;
    }
    refreshMode = choice;
  }
  syncingNow = true;
  emitSyncState();
  try {
    const remoteMeta = await gdrive.getFileMeta(doc.driveId, { interactive }).catch(() => null);
    const parentId = remoteMeta?.parents?.[0] ?? doc.parentId ?? doc.folderId ?? null;
    if (parentId) {
      doc.parentId = parentId;
    }
    const sidecarMeta = parentId ? await gdrive.findSidecarFile(parentId, doc.name, { interactive: false }).catch(() => null) : null;
    const pdfNewer = Boolean(remoteMeta?.modifiedTime && isRemoteNewer(remoteMeta.modifiedTime, doc.modifiedTime));

    if (doc.dirty && refreshMode === "merge") {
      const snap = await requestSnapshot(true);
      if (snap && Array.isArray(snap.annotations)) {
        doc.state.annotations = cloneAnnotations(snap.annotations);
      }
      let remoteAnnotations = null;
      let nextSidecarId = sidecarMeta?.id ?? doc.sidecarId;
      let nextSidecarMod = sidecarMeta?.modifiedTime ?? doc.sidecarDriveModifiedTime;
      if (sidecarMeta?.id && (!pdfNewer || isSidecarNewer(sidecarMeta, doc.sidecarDriveModifiedTime))) {
        const sc = await gdrive.downloadSidecar(sidecarMeta.id, { interactive: false }).catch(() => null);
        if (sc && Array.isArray(sc.annotations) && (!sc.pageCount || !doc.pageCount || sc.pageCount === doc.pageCount)) {
          remoteAnnotations = await hydrateRemoteSidecarAnnotations(parentId, sc.annotations, doc.state.annotations, doc.baseAnnotations);
        }
      }
      let baseDoc = doc;
      if (!remoteAnnotations && pdfNewer) {
        const freshRemote = await downloadAndCacheDriveDoc(doc.id, doc, { interactive, prefetchedMeta: remoteMeta });
        if (!freshRemote.pageCount || !doc.pageCount || freshRemote.pageCount === doc.pageCount) {
          remoteAnnotations = freshRemote.state.annotations;
          baseDoc = freshRemote;
          nextSidecarId = freshRemote.sidecarId ?? nextSidecarId;
          nextSidecarMod = freshRemote.sidecarDriveModifiedTime ?? nextSidecarMod;
        }
      }
      if (remoteAnnotations) {
        const { mergeAnnotationLists } = await getPdfEngine();
        const merged = mergeAnnotationLists(doc.baseAnnotations, doc.state.annotations, remoteAnnotations);
        const nowIso = new Date().toISOString();
        const scPayload = {
          version: 1,
          fileName: baseDoc.name,
          updatedAt: nowIso,
          updatedBy: "ipad",
          pdfModifiedTime: baseDoc.modifiedTime ?? null,
          pageCount: baseDoc.pageCount ?? null,
          annotations: await prepareSidecarAnnotations(
            parentId,
            merged.annotations,
            baseDoc.bakedImageIds,
            baseDoc.uploadedImageAssets,
            { interactive },
          ),
        };
        let uploaded = null;
        if (parentId) {
          uploaded = await gdrive
            .uploadSidecar(parentId, baseDoc.name, scPayload, { sidecarId: nextSidecarId, interactive })
            .catch(() => null);
        }
        baseDoc.state.annotations = cloneAnnotations(merged.annotations);
        baseDoc.baseAnnotations = cloneAnnotations(merged.annotations);
        baseDoc.sidecarId = uploaded?.id ?? nextSidecarId ?? null;
        baseDoc.sidecarUpdatedAt = nowIso;
        baseDoc.sidecarDriveModifiedTime = uploaded?.modifiedTime ?? nextSidecarMod ?? nowIso;
        baseDoc.unbaked = true;
        baseDoc.dirty = !uploaded;
        remoteNewerFiles.delete(doc.id);
        if (baseDoc !== doc) {
          await putCachedFile(buildCachedRecord(baseDoc));
          await reloadActiveFileWithDoc(doc.id, baseDoc, { toastMessage: "Merged Drive + iPad annotations" });
        } else {
          await putDraft(buildDraftRecord(baseDoc));
          if (doc.id === activeFile) {
            postToViewer({ type: "annotations", annotations: cloneAnnotations(merged.annotations) });
          }
          emitSyncState();
          toast("Merged Drive + iPad annotations");
        }
        return true;
      }
      toast("No newer Drive changes found — keeping your iPad edits");
      return true;
    }

    if (!pdfNewer && sidecarMeta?.id) {
      const sc = await gdrive.downloadSidecar(sidecarMeta.id, { interactive: false }).catch(() => null);
      if (sc && Array.isArray(sc.annotations) && (!sc.pageCount || !doc.pageCount || sc.pageCount === doc.pageCount)) {
        const hydratedSc = await hydrateRemoteSidecarAnnotations(parentId, sc.annotations, doc.state.annotations, doc.baseAnnotations);
        await applyAnnotationsInPlace(doc.id, doc, hydratedSc, {
          sidecarId: sidecarMeta.id,
          sidecarUpdatedAt: sc.updatedAt ?? sidecarMeta.modifiedTime ?? null,
          sidecarDriveModifiedTime: sidecarMeta.modifiedTime ?? null,
          unbaked: true,
          toastMessage: "Refreshed annotations from Drive",
        });
        return true;
      }
    }
    if (!pdfNewer && remoteMeta?.modifiedTime && doc.modifiedTime && !sidecarMeta) {
      remoteNewerFiles.delete(doc.id);
      emitSyncState();
      toast("Already up to date");
      return true;
    }
    const freshDoc = await downloadAndCacheDriveDoc(doc.id, doc, { interactive, prefetchedMeta: remoteMeta });
    await reloadActiveFileWithDoc(doc.id, freshDoc, { toastMessage: "Refreshed from Google Drive" });
    return true;
  } catch (err) {
    toast(`Refresh failed: ${err?.message || err}`, "error");
    return false;
  } finally {
    syncingNow = false;
    emitSyncState();
  }
}

async function buildDocFromCached(filePath, cached, mergedMeta = {}, { parsePdfIfMissing = true } = {}) {
  const bytes = new Uint8Array(cached.bytes);
  let parsed;
  let needsCachePersist = false;
  if (cached.viewBytes && Array.isArray(cached.annotations)) {
    parsed = {
      viewBytes: new Uint8Array(cached.viewBytes),
      annotations: cached.annotations,
      readOnly: undefined,
      pageCount: cached.pageCount ?? null,
    };
  } else if (parsePdfIfMissing) {
    const { parsePdf } = await getPdfEngine();
    parsed = await parsePdf(bytes);
    needsCachePersist = true;
  } else {
    throw new Error("Cached PDF missing parsed view bytes.");
  }
  const doc = new BrowserPdfDoc(
    filePath,
    {
      name: cached.name || mergedMeta.name || "document.pdf",
      relPath: cached.relPath || mergedMeta.relPath || cached.name || "document.pdf",
      source: cached.source || (filePath.startsWith("gdrive:") ? "gdrive" : "local"),
      driveId: cached.driveId || mergedMeta.driveId || (filePath.startsWith("gdrive:") ? filePath.slice("gdrive:".length) : null),
      folderId: cached.folderId ?? mergedMeta.folderId ?? null,
      parentId: cached.parentId ?? mergedMeta.parentId ?? null,
      modifiedTime: cached.modifiedTime ?? mergedMeta.modifiedTime ?? null,
      pageCount: parsed.pageCount ?? cached.pageCount ?? null,
      sidecarId: cached.sidecarId ?? null,
      sidecarUpdatedAt: cached.sidecarUpdatedAt ?? null,
      sidecarDriveModifiedTime: cached.sidecarDriveModifiedTime ?? null,
      baseAnnotations: Array.isArray(cached.baseAnnotations)
        ? cached.baseAnnotations
        : cached.dirty
          ? null
          : parsed.annotations,
      unbaked: Boolean(cached.unbaked),
      pdfBytesDirty: Boolean(cached.pdfBytesDirty),
      ...(Array.isArray(cached.bakedImageIds) ? { bakedImageIds: cached.bakedImageIds } : {}),
      ...(Array.isArray(cached.uploadedImageAssets) ? { uploadedImageAssets: cached.uploadedImageAssets } : {}),
    },
    bytes,
    parsed,
  );
  doc.dirty = Boolean(cached.dirty);
  if (needsCachePersist) {
    void putCachedFile(buildCachedRecord(doc)).catch(() => undefined);
  }
  return doc;
}

async function fetchOrLoadDoc(filePath, meta = {}) {
  const existing = openDocs.get(filePath);
  if (existing) {
    return existing;
  }
  const mergedMeta = { ...(driveMetaCache.get(filePath) || {}), ...meta };
  const cached = await getCachedFile(filePath);
  if (filePath.startsWith("gdrive:")) {
    const driveId = mergedMeta.driveId || filePath.slice("gdrive:".length);
    const ws = getWorkspace(state.activeWorkspace);
    // Prefer dirty offline edits so we never clobber unsynced work.
    if (cached?.dirty && cached?.bytes) {
      const doc = await buildDocFromCached(filePath, cached, mergedMeta);
      doc.dirty = true;
      openDocs.set(filePath, doc);
      return doc;
    }
    if (navigator.onLine && gdrive.getClientId()) {
      try {
        const baseMeta = {
          name: mergedMeta.name || cached?.name || "document.pdf",
          relPath: mergedMeta.relPath || cached?.relPath || mergedMeta.name || cached?.name || "document.pdf",
          driveId,
          folderId: mergedMeta.folderId || cached?.folderId || ws?.folderId || null,
          parentId: mergedMeta.parentId || cached?.parentId || null,
          modifiedTime: mergedMeta.modifiedTime || cached?.modifiedTime || null,
        };
        if (cached?.bytes && gdrive.isSignedIn()) {
          const remoteMeta = await gdrive.getFileMeta(driveId, { interactive: false });
          const parentId = remoteMeta?.parents?.[0] ?? baseMeta.parentId ?? baseMeta.folderId ?? null;
          baseMeta.parentId = parentId;
          const pdfNewer = Boolean(remoteMeta?.modifiedTime && isRemoteNewer(remoteMeta.modifiedTime, cached.modifiedTime));
          const sidecarMeta = parentId ? await gdrive.findSidecarFile(parentId, baseMeta.name, { interactive: false }).catch(() => null) : null;

          if (isSidecarNewer(sidecarMeta, cached.sidecarDriveModifiedTime)) {
            const sc = await gdrive.downloadSidecar(sidecarMeta.id, { interactive: false }).catch(() => null);
            const pagesMatch = !sc?.pageCount || !cached.pageCount || sc.pageCount === cached.pageCount;
            const sidecarCoversPdf = !pdfNewer || (sc?.updatedAt && !isRemoteNewer(remoteMeta?.modifiedTime, sc.updatedAt));
            if (sc && Array.isArray(sc.annotations) && pagesMatch && sidecarCoversPdf) {
              const hydratedSc = await hydrateRemoteSidecarAnnotations(parentId, sc.annotations, cached.annotations, cached.baseAnnotations);
              const doc = await buildDocFromCached(filePath, {
                ...cached,
                parentId,
                annotations: hydratedSc,
                sidecarId: sidecarMeta.id,
                sidecarUpdatedAt: sc.updatedAt ?? sidecarMeta.modifiedTime ?? null,
                sidecarDriveModifiedTime: sidecarMeta.modifiedTime ?? null,
                unbaked: true,
              }, mergedMeta);
              await putCachedFile(buildCachedRecord(doc)).catch(() => undefined);
              remoteNewerFiles.delete(filePath);
              openDocs.set(filePath, doc);
              return doc;
            }
          }

          if (cached.modifiedTime && !pdfNewer) {
            const doc = await buildDocFromCached(filePath, { ...cached, parentId }, mergedMeta);
            remoteNewerFiles.delete(filePath);
            openDocs.set(filePath, doc);
            return doc;
          }

          toast("Downloading updated PDF from Google Drive…");
          const doc = await downloadAndCacheDriveDoc(filePath, baseMeta, { interactive: true, prefetchedMeta: remoteMeta });
          remoteNewerFiles.delete(filePath);
          openDocs.set(filePath, doc);
          return doc;
        }
        toast("Downloading from Google Drive…");
        const doc = await downloadAndCacheDriveDoc(filePath, baseMeta, { interactive: true });
        remoteNewerFiles.delete(filePath);
        openDocs.set(filePath, doc);
        return doc;
      } catch (err) {
        if (!cached?.bytes) {
          throw err;
        }
        if (err?.message === "AUTH_REQUIRED") {
          toast("Drive sign-in expired — opened cached copy (tap Refresh to sync)");
        } else {
          toast("Offline — opened cached copy");
        }
      }
    }
    if (cached?.bytes) {
      const doc = await buildDocFromCached(filePath, cached, mergedMeta);
      openDocs.set(filePath, doc);
      return doc;
    }
    throw new Error("PDF not cached offline. Connect to Wi-Fi to download it.");
  }

  if (!cached?.bytes) {
    throw new Error("Local PDF not found in browser storage.");
  }
  const doc = await buildDocFromCached(filePath, cached, mergedMeta);
  openDocs.set(filePath, doc);
  return doc;
}

async function loadFileIntoViewer(filePath, meta = {}) {
  const mergedMeta = { ...(driveMetaCache.get(filePath) || {}), ...meta };
  const wasOpen = openDocs.has(filePath);
  let doc;
  try {
    doc = await fetchOrLoadDoc(filePath, mergedMeta);
  } catch (err) {
    toast(err?.message || String(err), "error");
    return false;
  }
  const wsPath = state.activeWorkspace || (doc.source === "local" ? "local:default" : `gdrive:${doc.folderId || "root"}`);
  if (!state.workspaces[wsPath]) {
    touchWorkspace(wsPath, { name: doc.source === "local" ? "Local PDFs" : "Google Drive", source: doc.source, folderId: doc.folderId });
  }
  const entry = ensureOpenFile(wsPath, filePath, { name: doc.name, relPath: mergedMeta.relPath || doc.name, source: doc.source, driveId: doc.driveId });
  activeFile = filePath;
  activeFileLoaded = false;
  document.title = doc.name;

  const viewState = {
    page: entry.page || 1,
    scale: validScale(entry.scale) ?? "auto",
    left: entry.left ?? null,
    top: entry.top ?? null,
    scrollMode: entry.scrollMode ?? null,
    spreadMode: entry.spreadMode ?? null,
  };
  emitShellAction("empty-state", { show: false });
  postToViewer({
    type: "load",
    ...doc.viewPayload(),
    filePath,
    fileName: doc.name,
    page: viewState.page,
    viewState,
  });
  emitSyncState();
  if (wasOpen && doc.source === "gdrive" && navigator.onLine && gdrive.isSignedIn()) {
    void checkFileFreshness(filePath, { autoReload: !doc.dirty, silent: true });
  }
  return true;
}

async function runBakeDoc(doc, { interactive = true, silent = false, snapshot = null } = {}) {
  if (silent && (!navigator.onLine || !gdrive.getClientId() || !gdrive.isSignedIn())) {
    return false;
  }
  syncingNow = true;
  bakingNow = true;
  emitSyncState();
  try {
    if (!silent) {
      toast("Embedding annotations into PDF…");
    }
    const snap = snapshot ?? (interactive && doc.id === activeFile ? await requestSnapshot(true) : null);
    if (snap && Array.isArray(snap.annotations)) {
      doc.state.annotations = cloneAnnotations(snap.annotations);
    }
    if (snap?.formData) {
      doc.state.formData = snap.formData;
      doc.pdfBytesDirty = true;
    }

    const remoteMeta = await gdrive.getFileMeta(doc.driveId, { interactive }).catch(() => null);
    if (remoteMeta?.parents?.[0]) {
      doc.parentId = remoteMeta.parents[0];
    }
    const bakeParentId = doc.parentId ?? doc.folderId ?? null;
    if (bakeParentId) {
      const remoteSidecar = await gdrive.findSidecarFile(bakeParentId, doc.name, { interactive: false }).catch(() => null);
      if (isSidecarNewer(remoteSidecar, doc.sidecarDriveModifiedTime)) {
        const sc = await gdrive.downloadSidecar(remoteSidecar.id, { interactive: false }).catch(() => null);
        if (sc && Array.isArray(sc.annotations) && (!sc.pageCount || !doc.pageCount || sc.pageCount === doc.pageCount)) {
          const { mergeAnnotationLists } = await getPdfEngine();
          const hydratedSc = await hydrateRemoteSidecarAnnotations(bakeParentId, sc.annotations, doc.state.annotations, doc.baseAnnotations);
          const merged = mergeAnnotationLists(doc.baseAnnotations, doc.state.annotations, hydratedSc);
          doc.state.annotations = merged.annotations;
          doc.sidecarId = remoteSidecar.id;
          doc.sidecarDriveModifiedTime = remoteSidecar.modifiedTime ?? doc.sidecarDriveModifiedTime;
          if (merged.changedFromLocal && doc.id === activeFile) {
            postToViewer({ type: "annotations", annotations: cloneAnnotations(merged.annotations) });
          }
        }
      }
    }
    const pdfChangedRemotely = Boolean(remoteMeta?.modifiedTime && isRemoteNewer(remoteMeta.modifiedTime, doc.modifiedTime));
    const changedAfterSidecar = !doc.sidecarUpdatedAt || (remoteMeta?.modifiedTime && isRemoteNewer(remoteMeta.modifiedTime, doc.sidecarUpdatedAt));
    if (pdfChangedRemotely && (!doc.unbaked || changedAfterSidecar)) {
      if (silent) {
        remoteNewerFiles.set(doc.id, remoteMeta.modifiedTime);
        return false;
      }
      const choice = await showConfirmModal({
        title: "Newer PDF on Google Drive",
        message: `"${doc.name}" was updated on Google Drive. Load Drive's version or overwrite it with your iPad PDF?`,
        buttons: [
          { id: "cancel", label: "Cancel", className: "ps-web-btn" },
          { id: "overwrite", label: "Overwrite Drive", className: "ps-web-btn danger" },
          { id: "load-remote", label: "Load Drive Version", className: "ps-web-btn primary" },
        ],
      });
      if (choice === "load-remote") {
        const freshDoc = await downloadAndCacheDriveDoc(doc.id, doc, { interactive, prefetchedMeta: remoteMeta });
        await reloadActiveFileWithDoc(doc.id, freshDoc, { toastMessage: "Loaded newer version from Google Drive" });
        return false;
      }
      if (choice !== "overwrite") {
        return false;
      }
    }

    const targetRev = doc.revision;
    const startStructure = doc.structureVersion;
    const annotationsToBake = cloneAnnotations(doc.state.annotations);
    const outBytes = await doc.bakeBytes({ annotations: annotationsToBake, formData: snap?.formData ?? doc.state.formData });
    if (!outBytes || doc.structureVersion !== startStructure) {
      scheduleDocAutosave(doc.id);
      return false;
    }
    const uploaded = await gdrive.uploadFile(doc.driveId, outBytes, { interactive });
    const nextModifiedTime = uploaded?.modifiedTime ?? remoteMeta?.modifiedTime ?? new Date().toISOString();
    doc.modifiedTime = nextModifiedTime;
    doc.baseAnnotations = cloneAnnotations(annotationsToBake);
    doc.bakedImageIds = collectBakedImageIds(annotationsToBake);
    remoteNewerFiles.delete(doc.id);

    if (doc.revision === targetRev) {
      doc.dirty = false;
      doc.pdfBytesDirty = false;
      doc.unbaked = false;
      const parentId = await resolveParentId(doc, { interactive: false }).catch(() => null);
      if (parentId) {
        const scPayload = {
          version: 1,
          fileName: doc.name,
          updatedAt: nextModifiedTime,
          updatedBy: "ipad",
          unbaked: false,
          pdfModifiedTime: nextModifiedTime,
          pageCount: doc.pageCount ?? null,
          annotations: stripBakedImagesForSidecar(annotationsToBake, doc.bakedImageIds),
        };
        const scRes = await gdrive
          .uploadSidecar(parentId, doc.name, scPayload, { sidecarId: doc.sidecarId, interactive: false })
          .catch(() => null);
        if (scRes?.id) {
          doc.sidecarId = scRes.id;
          doc.sidecarUpdatedAt = nextModifiedTime;
          doc.sidecarDriveModifiedTime = scRes.modifiedTime ?? nextModifiedTime;
        }
        // Delete temporary unbaked image assets from .pdfstudio/ now that they live inside the PDF.
        for (const a of annotationsToBake) {
          if (a?.kind === "image" && doc.uploadedImageAssets.has(a.id)) {
            const assetName = imageAssetNameFor(a);
            if (assetName) {
              void gdrive.deleteSidecarAsset(parentId, assetName, { interactive: false }).catch(() => undefined);
              remoteAssetCache.delete(`${parentId}/${assetName}`);
            }
            doc.uploadedImageAssets.delete(a.id);
          }
        }
      }
    } else {
      doc.dirty = true;
      doc.unbaked = true;
      scheduleDocAutosave(doc.id);
    }

    await putCachedFile(buildCachedRecord(doc));
    if (!silent) {
      toast(`Embedded annotations into ${doc.name}`);
    }
    return true;
  } catch (err) {
    if (!silent) {
      toast(`Embed to PDF failed: ${err?.message || err}`, "error");
    }
    return false;
  } finally {
    syncingNow = false;
    bakingNow = false;
    emitSyncState();
  }
}

async function bakeFileToPdf(filePath, { interactive = true, silent = false, snapshot = null } = {}) {
  if (!filePath) return false;
  if (silent && (!navigator.onLine || !gdrive.getClientId() || !gdrive.isSignedIn())) {
    return false;
  }
  let doc = openDocs.get(filePath);
  if (!doc && filePath.startsWith("gdrive:")) {
    const cached = await getCachedFile(filePath);
    if (cached?.bytes) {
      doc = await buildDocFromCached(filePath, cached);
      openDocs.set(filePath, doc);
    }
  }
  if (!doc || doc.source !== "gdrive" || !doc.driveId) {
    if (!silent) {
      toast("Embed to PDF is only needed for Google Drive PDFs");
    }
    return false;
  }
  if (!navigator.onLine) {
    if (!silent) {
      toast("You are offline — connect to Wi-Fi to embed into PDF", "error");
    }
    return false;
  }

  const effectiveSnap = filePath === activeFile ? snapshot : null;
  const promise = saveQueue.then(() => runBakeDoc(doc, { interactive, silent, snapshot: effectiveSnap }));
  saveQueue = promise.catch(() => {});
  return promise;
}

async function bakeActiveFileToPdf({ interactive = true, snapshot = null } = {}) {
  return bakeFileToPdf(activeFile, { interactive, snapshot });
}

async function saveActiveFile() {
  if (!activeFile) return false;
  const targetId = activeFile;
  const doc = openDocs.get(targetId);
  if (!doc) return false;

  cancelDocAutosave(targetId);

  if (doc.source === "gdrive" && doc.driveId && doc.pdfBytesDirty) {
    return bakeActiveFileToPdf({ interactive: true });
  }

  const run = async () => {
    syncingNow = true;
    emitSyncState();
    try {
      const snapshot = await requestSnapshot(true);
      if (snapshot && Array.isArray(snapshot.annotations)) {
        doc.state.annotations = cloneAnnotations(snapshot.annotations);
      }
      if (snapshot?.formData) {
        doc.state.formData = snapshot.formData;
        doc.pdfBytesDirty = true;
      }

      if (doc.source === "gdrive" && doc.driveId) {
        if (doc.pdfBytesDirty) {
          return await runBakeDoc(doc, { interactive: true, snapshot });
        }

        const nowIso = new Date().toISOString();
        const payload = {
          version: 1,
          fileName: doc.name,
          updatedAt: nowIso,
          updatedBy: "ipad",
          unbaked: true,
          pdfModifiedTime: doc.modifiedTime ?? null,
          pageCount: doc.pageCount ?? null,
          annotations: stripBakedImagesForSidecar(doc.state.annotations, doc.bakedImageIds),
        };
        doc.dirty = true;
        doc.unbaked = true;
        await putDraft(buildDraftRecord(doc, { sidecarUpdatedAt: nowIso }));

        if (!navigator.onLine) {
          toast("Saved annotations offline — will sync when online");
          return true;
        }
        try {
          const parentId = await resolveParentId(doc, { interactive: true });
          if (!parentId) {
            throw new Error("Could not resolve Drive folder for annotations.");
          }
          const remoteSidecar = await gdrive.findSidecarFile(parentId, doc.name, { interactive: true }).catch(() => null);
          let mergedWithRemote = false;
          let needsViewerReload = false;

          if (isSidecarNewer(remoteSidecar, doc.sidecarDriveModifiedTime)) {
            const remoteSc = await gdrive.downloadSidecar(remoteSidecar.id, { interactive: true }).catch(() => null);
            if (
              remoteSc &&
              Array.isArray(remoteSc.annotations) &&
              (!remoteSc.pageCount || !doc.pageCount || remoteSc.pageCount === doc.pageCount)
            ) {
              const { mergeAnnotationLists } = await getPdfEngine();
              const hydratedRemote = await hydrateRemoteSidecarAnnotations(parentId, remoteSc.annotations, doc.state.annotations, doc.baseAnnotations);
              const merged = mergeAnnotationLists(doc.baseAnnotations, doc.state.annotations, hydratedRemote);
              doc.state.annotations = merged.annotations;
              payload.annotations = await prepareSidecarAnnotations(parentId, merged.annotations, doc.bakedImageIds, doc.uploadedImageAssets, { interactive: true });
              mergedWithRemote = merged.changedFromLocal;
            }
          } else if (!remoteSidecar) {
            const remoteMeta = await gdrive.getFileMeta(doc.driveId, { interactive: false }).catch(() => null);
            if (remoteMeta?.modifiedTime && isRemoteNewer(remoteMeta.modifiedTime, doc.modifiedTime)) {
              const { parsePdf, mergeAnnotationLists } = await getPdfEngine();
              const remoteBytes = await gdrive.downloadFile(doc.driveId, { interactive: false });
              const remoteParsed = await parsePdf(remoteBytes);
              if (!remoteParsed.pageCount || !doc.pageCount || remoteParsed.pageCount === doc.pageCount) {
                const merged = mergeAnnotationLists(doc.baseAnnotations, doc.state.annotations, remoteParsed.annotations);
                doc.state.baseBytes = remoteBytes;
                doc.state.viewBytes = remoteParsed.viewBytes;
                doc.state.annotations = merged.annotations;
                doc.modifiedTime = remoteMeta.modifiedTime;
                doc.pageCount = remoteParsed.pageCount ?? doc.pageCount;
                doc.bakedImageIds = collectBakedImageIds(remoteParsed.annotations);
                payload.annotations = stripBakedImagesForSidecar(merged.annotations, doc.bakedImageIds);
                payload.pdfModifiedTime = remoteMeta.modifiedTime;
                payload.pageCount = doc.pageCount ?? null;
                mergedWithRemote = merged.changedFromLocal;
                needsViewerReload = true;
              }
            }
          }

          if (!isSidecarNewer(remoteSidecar, doc.sidecarDriveModifiedTime)) {
            payload.annotations = await prepareSidecarAnnotations(parentId, doc.state.annotations, doc.bakedImageIds, doc.uploadedImageAssets, { interactive: true });
          }
          const uploaded = await gdrive.uploadSidecar(parentId, doc.name, payload, {
            sidecarId: doc.sidecarId ?? remoteSidecar?.id ?? null,
            interactive: true,
          });
          doc.dirty = false;
          doc.unbaked = true;
          doc.parentId = parentId;
          doc.sidecarId = uploaded?.id ?? doc.sidecarId;
          doc.sidecarUpdatedAt = nowIso;
          doc.sidecarDriveModifiedTime = uploaded?.modifiedTime ?? nowIso;
          doc.baseAnnotations = cloneAnnotations(doc.state.annotations);
          remoteNewerFiles.delete(doc.id);
          if (needsViewerReload) {
            await putCachedFile(buildCachedRecord(doc));
          } else {
            await putDraft(buildDraftRecord(doc));
          }
          if (needsViewerReload && doc.id === activeFile) {
            await reloadActiveFileWithDoc(doc.id, doc, {
              toastMessage: mergedWithRemote ? "Merged & synced annotations with Drive" : "Synced annotations to Drive",
            });
          } else {
            if (mergedWithRemote && doc.id === activeFile) {
              postToViewer({ type: "annotations", annotations: cloneAnnotations(doc.state.annotations) });
            }
            toast(mergedWithRemote ? "Merged & synced annotations with Drive" : "Synced annotations to Drive");
          }
          return true;
        } catch (err) {
          doc.dirty = true;
          toast(`Saved locally — Drive sync failed: ${err.message || err}`, "error");
          return true;
        }
      }

      if (doc.pdfBytesDirty) {
        const outBytes = await doc.bakeBytes(snapshot);
        if (!outBytes) {
          return false;
        }
        doc.dirty = false;
        doc.pdfBytesDirty = false;
        doc.unbaked = false;
        doc.baseAnnotations = cloneAnnotations(doc.state.annotations);
        await putCachedFile(buildCachedRecord(doc, { bytes: outBytes, dirty: false, unbaked: false, pdfBytesDirty: false }));
      } else {
        doc.dirty = false;
        doc.unbaked = false;
        doc.baseAnnotations = cloneAnnotations(doc.state.annotations);
        await putDraft(buildDraftRecord(doc, { dirty: false, unbaked: false, pdfBytesDirty: false }));
      }
      toast(`Saved ${doc.name} locally`);
      return true;
    } catch (err) {
      toast(`Save failed: ${err.message || err}`, "error");
      return false;
    } finally {
      syncingNow = false;
      emitSyncState();
    }
  };

  const promise = saveQueue.then(run);
  saveQueue = promise.catch(() => {});
  return promise;
}

async function syncOfflineFiles() {
  if (!navigator.onLine || !gdrive.getClientId() || !gdrive.isSignedIn()) {
    emitSyncState();
    return;
  }
  const dirty = await listDirtyFiles();
  if (!dirty.length) {
    emitSyncState();
    return;
  }
  syncingNow = true;
  emitSyncState();
  let synced = 0;
  for (const item of dirty) {
    try {
      if (!item.pdfBytesDirty && Array.isArray(item.annotations)) {
        const parentId = item.parentId ?? (await gdrive.getFileMeta(item.driveId, { interactive: false }).catch(() => null))?.parents?.[0] ?? item.folderId;
        if (!parentId) continue;
        const remoteSidecar = await gdrive.findSidecarFile(parentId, item.name, { interactive: false }).catch(() => null);
        let mergedAnnotations = item.annotations;
        let changedFromLocal = false;
        if (isSidecarNewer(remoteSidecar, item.sidecarDriveModifiedTime)) {
          const remoteSc = await gdrive.downloadSidecar(remoteSidecar.id, { interactive: false }).catch(() => null);
          if (
            remoteSc &&
            Array.isArray(remoteSc.annotations) &&
            (!remoteSc.pageCount || !item.pageCount || remoteSc.pageCount === item.pageCount)
          ) {
            const { mergeAnnotationLists } = await getPdfEngine();
            const hydratedRemote = await hydrateRemoteSidecarAnnotations(parentId, remoteSc.annotations, item.annotations, item.baseAnnotations);
            const merged = mergeAnnotationLists(
              Array.isArray(item.baseAnnotations) ? item.baseAnnotations : null,
              item.annotations,
              hydratedRemote,
            );
            mergedAnnotations = merged.annotations;
            changedFromLocal = merged.changedFromLocal;
          }
        }
        const nowIso = new Date().toISOString();
        const itemBakedIds = new Set(Array.isArray(item.bakedImageIds) ? item.bakedImageIds : []);
        const itemUploadedAssets = new Set(Array.isArray(item.uploadedImageAssets) ? item.uploadedImageAssets : []);
        const payload = {
          version: 1,
          fileName: item.name,
          updatedAt: nowIso,
          updatedBy: "ipad",
          unbaked: true,
          pdfModifiedTime: item.modifiedTime ?? null,
          pageCount: item.pageCount ?? null,
          annotations: await prepareSidecarAnnotations(parentId, mergedAnnotations, itemBakedIds, itemUploadedAssets, { interactive: false }),
        };
        const uploaded = await gdrive.uploadSidecar(parentId, item.name, payload, {
          sidecarId: item.sidecarId ?? remoteSidecar?.id ?? null,
          interactive: false,
        });
        const nextScMod = uploaded?.modifiedTime ?? nowIso;
        await putDraft({
          id: item.id,
          parentId,
          pageCount: item.pageCount ?? null,
          annotations: mergedAnnotations,
          baseAnnotations: cloneAnnotations(mergedAnnotations),
          sidecarId: uploaded?.id ?? item.sidecarId ?? null,
          sidecarUpdatedAt: nowIso,
          sidecarDriveModifiedTime: nextScMod,
          unbaked: true,
          pdfBytesDirty: Boolean(item.pdfBytesDirty),
          dirty: false,
          updatedAt: Date.now(),
        });
        remoteNewerFiles.delete(item.id);
        const openDoc = openDocs.get(item.id);
        if (openDoc) {
          openDoc.state.annotations = cloneAnnotations(mergedAnnotations);
          openDoc.baseAnnotations = cloneAnnotations(mergedAnnotations);
          openDoc.dirty = false;
          openDoc.parentId = parentId;
          openDoc.sidecarId = uploaded?.id ?? openDoc.sidecarId;
          openDoc.sidecarUpdatedAt = nowIso;
          openDoc.sidecarDriveModifiedTime = nextScMod;
          openDoc.unbaked = true;
          if (changedFromLocal && item.id === activeFile) {
            postToViewer({ type: "annotations", annotations: cloneAnnotations(mergedAnnotations) });
          }
        }
        synced++;
        continue;
      }

      const remoteMeta = await gdrive.getFileMeta(item.driveId, { interactive: false }).catch(() => null);
      if (remoteMeta?.modifiedTime && isRemoteNewer(remoteMeta.modifiedTime, item.modifiedTime)) {
        remoteNewerFiles.set(item.id, remoteMeta.modifiedTime);
        toast(`Drive has a newer copy of ${item.name} — tap Save or Refresh to resolve`);
        continue;
      }
      const uploaded = await gdrive.uploadFile(item.driveId, new Uint8Array(item.bytes), { interactive: false });
      const nextModifiedTime = uploaded?.modifiedTime ?? item.modifiedTime ?? new Date().toISOString();
      await putCachedFile({ ...item, modifiedTime: nextModifiedTime, dirty: false, pdfBytesDirty: false, unbaked: false });
      remoteNewerFiles.delete(item.id);
      const openDoc = openDocs.get(item.id);
      if (openDoc) {
        openDoc.dirty = false;
        openDoc.pdfBytesDirty = false;
        openDoc.unbaked = false;
        openDoc.modifiedTime = nextModifiedTime;
      }
      synced++;
    } catch {
      // Leave dirty for next online retry
    }
  }
  syncingNow = false;
  emitSyncState();
  if (synced > 0) {
    toast(`Synced ${synced} offline PDF${synced > 1 ? "s" : ""} to Google Drive`);
  }
}

async function exportActivePdf() {
  if (!activeFile) return false;
  const doc = openDocs.get(activeFile);
  if (!doc) return false;
  const snapshot = await requestSnapshot(true);
  const outBytes = await doc.bakeBytes(snapshot);
  if (!outBytes) return false;
  const file = new File([outBytes], doc.name, { type: "application/pdf" });
  if (navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: doc.name });
      return true;
    } catch {
      // Fall through to download if share sheet unsupported
    }
  }
  const url = URL.createObjectURL(file);
  const a = document.createElement("a");
  a.href = url;
  a.download = doc.name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return true;
}

function performUndoRedo(isRedo) {
  if (!activeFile) return;
  const doc = openDocs.get(activeFile);
  if (!doc) return;
  const res = isRedo ? doc.redo() : doc.undo();
  if (!res) return;
  scheduleDocAutosave(activeFile);
  if (res.needsFullReload) {
    const ws = getWorkspace(state.activeWorkspace);
    const entry = ws?.openFiles.find((f) => f.path === activeFile);
    activeFileLoaded = false;
    postToViewer({
      type: "load",
      ...doc.viewPayload(),
      filePath: activeFile,
      fileName: doc.name,
      page: entry?.page || 1,
      viewState: entry,
      keepSidebar: true,
    });
  } else {
    postToViewer({ type: "annotations", annotations: res.annotations });
  }
}

const PAGE_COMMANDS = new Set([
  "pdf-editor.deletePages",
  "pdf-editor.rotatePages",
  "pdf-editor.deletePage",
  "pdf-editor.rotatePage",
  "pdf-editor.movePageUp",
  "pdf-editor.movePageDown",
  "pdf-editor.insertBlankPageBefore",
  "pdf-editor.insertBlankPageAfter",
  "pdf-editor.insertPage",
]);

function runPageCommand(command, args) {
  const next = pageCommandQueue
    .catch(() => undefined)
    .then(() => runPageCommandInner(command, args));
  pageCommandQueue = next;
  return next;
}

async function runPageCommandInner(command, args) {
  if (!activeFile) return;
  const targetFile = activeFile;
  const doc = openDocs.get(targetFile);
  if (!doc) return;
  if (doc.readOnly) {
    toast("Cannot edit pages: document is read-only", "error");
    return;
  }
  const { deletePages, rotatePages, perform, pageAfter, insertPageWithTemplate } = await getPdfEngine();
  const snap = await requestSnapshot(true);
  let label = "Edit Pages";
  let transform;
  const currentViewPage = snap?.viewState?.page || 1;
  let targetPage = currentViewPage;
  let preserveSpot = false;
  let message = "";
  const page = Number(args?.[0]);
  switch (command) {
    case "pdf-editor.deletePages": {
      const pages = (Array.isArray(args?.[0]) ? args[0] : [args?.[0]]).filter((p) => Number.isInteger(p));
      if (!pages.length) return;
      label = "Delete Pages";
      transform = (bytes) => deletePages(bytes, pages);
      targetPage = Math.max(1, Math.min(...pages));
      message = `Deleted ${pages.length} ${pages.length === 1 ? "page" : "pages"}`;
      break;
    }
    case "pdf-editor.rotatePages": {
      const pages = (Array.isArray(args?.[0]) ? args[0] : [args?.[0]]).filter((p) => Number.isInteger(p));
      if (!pages.length) return;
      const clockwise = args?.[1] !== false;
      label = "Rotate Pages";
      transform = (bytes) => rotatePages(bytes, pages, clockwise);
      targetPage = Math.max(1, Math.min(...pages));
      message = `Rotated ${pages.length} ${pages.length === 1 ? "page" : "pages"}`;
      break;
    }
    case "pdf-editor.deletePage": {
      if (!Number.isInteger(page)) return;
      label = "Delete Page";
      transform = (bytes) => deletePages(bytes, [page]);
      targetPage = page;
      message = `Deleted page ${page}`;
      break;
    }
    case "pdf-editor.rotatePage": {
      if (!Number.isInteger(page)) return;
      label = "Rotate Page";
      transform = (bytes) => perform("rotate", bytes, page);
      targetPage = page;
      message = `Rotated page ${page}`;
      break;
    }
    case "pdf-editor.movePageUp": {
      if (!Number.isInteger(page)) return;
      label = "Move Page Up";
      transform = (bytes) => perform("move-up", bytes, page);
      targetPage = pageAfter("move-up", page);
      break;
    }
    case "pdf-editor.movePageDown": {
      if (!Number.isInteger(page)) return;
      label = "Move Page Down";
      transform = (bytes) => perform("move-down", bytes, page);
      targetPage = pageAfter("move-down", page);
      break;
    }
    case "pdf-editor.insertBlankPageBefore": {
      if (!Number.isInteger(page)) return;
      label = "Insert Blank Page";
      transform = (bytes) => perform("insert-before", bytes, page);
      targetPage = currentViewPage >= page ? currentViewPage + 1 : currentViewPage;
      preserveSpot = true;
      message = "Inserted blank page";
      break;
    }
    case "pdf-editor.insertBlankPageAfter": {
      if (!Number.isInteger(page)) return;
      label = "Insert Blank Page";
      transform = (bytes) => perform("insert-after", bytes, page);
      targetPage = currentViewPage > page ? currentViewPage + 1 : currentViewPage;
      preserveSpot = true;
      message = "Inserted blank page";
      break;
    }
    case "pdf-editor.insertPage": {
      if (!Number.isInteger(page)) return;
      const position = args?.[1] === "before" ? "before" : "after";
      const opts = args?.[2] && typeof args[2] === "object" ? args[2] : {};
      const count = Math.max(1, Math.min(50, Math.floor(Number(opts.count) || 1)));
      label = count > 1 ? `Insert ${count} Pages` : "Insert Page";
      transform = (bytes) => insertPageWithTemplate(bytes, page, position, { ...opts, count });
      targetPage =
        position === "before"
          ? currentViewPage >= page
            ? currentViewPage + count
            : currentViewPage
          : currentViewPage > page
            ? currentViewPage + count
            : currentViewPage;
      preserveSpot = true;
      message = count > 1 ? `Added ${count} pages` : "Added page";
      break;
    }
    default:
      return;
  }
  try {
    const res = await doc.applyPageTransform(label, snap, transform);
    if (!res) return;
    await putCachedFile(buildCachedRecord(doc)).catch(() => undefined);
    scheduleDocAutosave(targetFile);
    const ws = getWorkspace(state.activeWorkspace);
    const entry = ws?.openFiles.find((f) => f.path === targetFile);
    const viewState = {
      page: targetPage,
      scale: validScale(snap?.viewState?.scale ?? entry?.scale) ?? "auto",
      left: preserveSpot ? (snap?.viewState?.left ?? null) : null,
      top: preserveSpot ? (snap?.viewState?.top ?? null) : null,
      scrollMode: validScrollMode(snap?.viewState?.scrollMode ?? entry?.scrollMode),
      spreadMode: validSpreadMode(snap?.viewState?.spreadMode ?? entry?.spreadMode),
    };
    activeFileLoaded = false;
    postToViewer({
      type: "load",
      ...doc.viewPayload(),
      filePath: targetFile,
      fileName: doc.name,
      page: targetPage,
      viewState,
      keepSidebar: true,
    });
    if (message) {
      toast(message);
    }
  } catch (err) {
    toast(err?.message || String(err), "error");
  }
}

async function switchWorkspace(wsPath, { openPicker = true } = {}) {
  const ws = getWorkspace(wsPath);
  if (!ws) return false;
  const prevFile = activeFile;
  if (prevFile) {
    await flushCurrentFileEdits();
    if (openDocs.get(prevFile)?.dirty) {
      scheduleDocAutosave(prevFile, { immediate: true });
    }
  }
  touchWorkspace(wsPath);
  if (ws.activeFile) {
    await loadFileIntoViewer(ws.activeFile);
    toast(`Workspace: ${ws.name}`);
  } else {
    activeFile = null;
    activeFileLoaded = false;
    sendEmptyState();
    toast(`Workspace: ${ws.name}`);
    if (openPicker) {
      emitShellAction("open-file-picker");
    }
  }
  return true;
}

async function openFile(filePath, meta = {}) {
  if (activeFile === filePath && activeFileLoaded) {
    if (filePath.startsWith("gdrive:") && navigator.onLine && gdrive.isSignedIn()) {
      void checkFileFreshness(filePath, { autoReload: true, silent: false });
    }
    return true;
  }
  const prevFile = activeFile;
  if (prevFile) {
    await flushCurrentFileEdits();
    if (openDocs.get(prevFile)?.dirty) {
      scheduleDocAutosave(prevFile, { immediate: true });
    }
  }
  return loadFileIntoViewer(filePath, meta);
}

async function cycleOpenFile(delta) {
  const ws = getWorkspace(state.activeWorkspace);
  if (!ws || ws.openFiles.length <= 1) return;
  const idx = ws.openFiles.findIndex((f) => f.path === activeFile);
  const start = idx === -1 ? 0 : idx;
  const next = ws.openFiles[(start + delta + ws.openFiles.length) % ws.openFiles.length];
  if (next) {
    await openFile(next.path);
  }
}

async function closeSpecificFile(filePath) {
  const isActive = filePath === activeFile;
  if (isActive) {
    await flushCurrentFileEdits();
  }
  cancelDocAutosave(filePath);
  const doc = openDocs.get(filePath);
  if (doc?.dirty) {
    await persistDocDraftLocally(doc).catch(() => undefined);
    if (doc.source === "gdrive" && navigator.onLine && gdrive.isSignedIn()) {
      if (doc.pdfBytesDirty) {
        await saveActiveFile();
      } else {
        await autosaveDriveSidecar(filePath);
      }
    }
  }
  openDocs.delete(filePath);
  const nextPath = state.activeWorkspace ? removeOpenFile(state.activeWorkspace, filePath) : null;
  if (isActive) {
    if (nextPath) {
      await loadFileIntoViewer(nextPath);
    } else {
      activeFile = null;
      activeFileLoaded = false;
      sendEmptyState();
    }
  }
  return true;
}

function getShellState() {
  const ws = getWorkspace(state.activeWorkspace);
  const openFiles = (ws?.openFiles ?? []).map((entry) => {
    const doc = openDocs.get(entry.path);
    return {
      path: entry.path,
      name: entry.name,
      relPath: entry.relPath || entry.name,
      page: entry.page || 1,
      dirty: Boolean(doc?.dirty),
      exists: true,
    };
  });
  return {
    activeWorkspace: ws ? { path: ws.path, name: ws.name } : null,
    workspaces: listWorkspaces().map((w) => ({
      path: w.path,
      name: w.name,
      openCount: w.openFiles?.length ?? 0,
      lastOpened: w.lastOpened ?? 0,
    })),
    openFiles,
    activeFile,
    toolbarHidden: Boolean(state.toolbarHidden),
  };
}

// --- Local file pickers ------------------------------------------------------------------

function pickLocalFile(accept) {
  return new Promise((resolve) => {
    const input = Object.assign(document.createElement("input"), { type: "file", accept });
    input.addEventListener("cancel", () => resolve(null));
    input.addEventListener("change", () => resolve(input.files?.[0] ?? null));
    input.click();
  });
}

function sanitizePdfFilename(rawName) {
  let clean = String(rawName ?? "")
    .replaceAll("\0", "")
    .replace(/[/\\]/g, "-")
    .replace(/^\.+/, "")
    .trim();
  if (!clean) clean = "Untitled";
  if (!/\.pdf$/i.test(clean)) clean += ".pdf";
  return clean;
}

async function createNewPdfInWorkspace(options = {}) {
  const { createPdf, parsePdf } = await getPdfEngine();
  const bytes = await createPdf(options);
  const fileName = sanitizePdfFilename(options.name);
  let ws = getWorkspace(state.activeWorkspace);

  const prevFile = activeFile;
  if (prevFile) {
    await flushCurrentFileEdits();
    if (openDocs.get(prevFile)?.dirty) {
      scheduleDocAutosave(prevFile, { immediate: true });
    }
  }

  if (ws?.source === "gdrive" && ws.folderId && navigator.onLine && gdrive.getClientId()) {
    const parentId = options.subfolderId || ws.folderId;
    const created = await gdrive.createPdfFile(parentId, fileName, bytes, { interactive: true });
    const filePath = `gdrive:${created.id}`;
    const relPath = options.subfolderName ? `${options.subfolderName}/${created.name}` : created.name;
    const parsed = await parsePdf(bytes);
    const doc = new BrowserPdfDoc(
      filePath,
      {
        name: created.name,
        relPath,
        source: "gdrive",
        driveId: created.id,
        folderId: ws.folderId,
        parentId,
        modifiedTime: created.modifiedTime ?? new Date().toISOString(),
        pageCount: parsed.pageCount ?? null,
        unbaked: false,
        pdfBytesDirty: false,
      },
      bytes,
      parsed,
    );
    openDocs.set(filePath, doc);
    await putCachedFile(buildCachedRecord(doc));
    driveMetaCache.set(filePath, {
      name: created.name,
      relPath,
      driveId: created.id,
      folderId: ws.folderId,
      parentId,
      modifiedTime: doc.modifiedTime,
    });
    const cachedIndex = await getMeta(`ws-index:${ws.folderId}`, null).catch(() => null);
    if (cachedIndex && Array.isArray(cachedIndex.pdfs)) {
      const nextPdfs = [
        ...cachedIndex.pdfs,
        { id: created.id, path: filePath, name: created.name, relPath, modifiedTime: doc.modifiedTime, parentId },
      ].sort((a, b) => (a.relPath || a.name).localeCompare(b.relPath || b.name));
      void setMeta(`ws-index:${ws.folderId}`, { ...cachedIndex, pdfs: nextPdfs, updatedAt: Date.now() }).catch(() => undefined);
    }
    const ok = await loadFileIntoViewer(filePath, {
      name: created.name,
      relPath,
      driveId: created.id,
      folderId: ws.folderId,
      parentId,
      modifiedTime: doc.modifiedTime,
    });
    if (ok) toast(`Created ${created.name} in Google Drive`);
    return ok;
  }

  if (!ws) {
    ws = touchWorkspace("local:default", { name: "Local PDFs", source: "local", folderId: "local" });
  }
  const id = `local:new-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
  const folderId = ws.folderId || "local";
  await putCachedFile({
    id,
    name: fileName,
    relPath: fileName,
    source: "local",
    driveId: null,
    folderId,
    bytes,
    dirty: false,
  });
  openDocs.delete(id);
  const ok = await loadFileIntoViewer(id, { name: fileName, relPath: fileName, source: "local" });
  if (ok) {
    toast(ws.source === "gdrive" ? `Created ${fileName} locally (offline)` : `Created ${fileName}`);
  }
  return ok;
}

async function openLocalPdfDialog() {
  const file = await pickLocalFile("application/pdf");
  if (!file) return false;
  const bytes = new Uint8Array(await file.arrayBuffer());
  const id = `local:${file.name}:${file.size}`;
  const wsPath = state.activeWorkspace || "local:default";
  if (!state.workspaces[wsPath]) {
    touchWorkspace(wsPath, { name: "Local PDFs", source: "local", folderId: "local" });
  }
  await putCachedFile({ id, name: file.name, source: "local", driveId: null, folderId: state.workspaces[wsPath].folderId || "local", bytes, dirty: false });
  openDocs.delete(id);
  return openFile(id, { name: file.name, relPath: file.name, source: "local" });
}

// --- Google Drive Workspace Picker Modal -------------------------------------------------

function openDriveWorkspaceModal() {
  return new Promise((resolve) => {
    const backdrop = document.createElement("div");
    backdrop.className = "ps-web-modal-backdrop";
    const modal = document.createElement("div");
    modal.className = "ps-web-modal";
    backdrop.append(modal);
    document.body.append(backdrop);

    const close = (result = false) => {
      backdrop.remove();
      resolve(result);
    };
    backdrop.addEventListener("mousedown", (event) => {
      if (event.target === backdrop) close(false);
    });

    const stack = [{ id: "root", name: "My Drive" }];

    function renderSetup(errorMessage = "") {
      modal.innerHTML = "";
      const title = document.createElement("h2");
      title.textContent = "Connect Google Drive";
      const info = document.createElement("p");
      info.textContent =
        "Paste your Google Cloud OAuth Web Client ID to browse your course folders on iPad and sync PDFs directly with Google Drive (origin: " +
        location.origin +
        ").";
      const input = document.createElement("input");
      input.type = "text";
      input.className = "ps-web-input";
      input.placeholder = "123456789-xxxx.apps.googleusercontent.com";
      input.value = gdrive.getClientId();
      const err = document.createElement("p");
      err.style.color = "#ff453a";
      err.textContent = errorMessage;

      const actions = document.createElement("div");
      actions.className = "ps-web-actions";
      const localBtn = document.createElement("button");
      localBtn.type = "button";
      localBtn.className = "ps-web-btn";
      localBtn.textContent = "Open Local PDF";
      localBtn.onclick = async () => {
        close(false);
        await openLocalPdfDialog();
      };
      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "ps-web-btn";
      cancelBtn.textContent = "Cancel";
      cancelBtn.onclick = () => close(false);
      const saveBtn = document.createElement("button");
      saveBtn.type = "button";
      saveBtn.className = "ps-web-btn primary";
      saveBtn.textContent = "Sign In & Browse";
      saveBtn.onclick = async () => {
        gdrive.setClientId(input.value);
        if (!gdrive.getClientId()) {
          err.textContent = "Please enter a valid OAuth Client ID.";
          return;
        }
        try {
          saveBtn.disabled = true;
          saveBtn.textContent = "Connecting…";
          await gdrive.signIn({ interactive: true });
          await renderBrowser();
        } catch (e) {
          renderSetup(e?.message || String(e));
        }
      };
      actions.append(localBtn, cancelBtn, saveBtn);
      modal.append(title, info, input, ...(errorMessage ? [err] : []), actions);
      input.focus();
    }

    async function renderBrowser() {
      const current = stack[stack.length - 1];
      modal.innerHTML = "";
      const title = document.createElement("h2");
      title.textContent = "Choose Course Folder";

      const crumbs = document.createElement("div");
      crumbs.className = "ps-web-breadcrumbs";
      stack.forEach((node, idx) => {
        if (idx > 0) crumbs.append(" / ");
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "ps-web-crumb";
        btn.textContent = node.name;
        btn.onclick = () => {
          stack.splice(idx + 1);
          void renderBrowser();
        };
        crumbs.append(btn);
      });

      const list = document.createElement("div");
      list.className = "ps-web-folder-list";
      list.textContent = "Loading folders…";

      const actions = document.createElement("div");
      actions.className = "ps-web-actions";
      const cfgBtn = document.createElement("button");
      cfgBtn.type = "button";
      cfgBtn.className = "ps-web-btn";
      cfgBtn.textContent = "OAuth Settings";
      cfgBtn.onclick = () => renderSetup();
      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "ps-web-btn";
      cancelBtn.textContent = "Cancel";
      cancelBtn.onclick = () => close(false);
      const useBtn = document.createElement("button");
      useBtn.type = "button";
      useBtn.className = "ps-web-btn primary";
      useBtn.textContent = `Add "${current.name}"`;
      useBtn.onclick = async () => {
        const wsPath = `gdrive:${current.id}`;
        touchWorkspace(wsPath, { name: current.name, source: "gdrive", folderId: current.id });
        close(true);
        await switchWorkspace(wsPath);
      };
      actions.append(cfgBtn, cancelBtn, useBtn);

      modal.append(title, crumbs, list, actions);

      try {
        const folders = await gdrive.listFolders(current.id, { interactive: true });
        list.innerHTML = "";
        if (!folders.length) {
          const empty = document.createElement("p");
          empty.style.padding = "12px";
          empty.textContent = "No subfolders here. Tap Add above to use this folder.";
          list.append(empty);
        } else {
          for (const folder of folders) {
            const row = document.createElement("button");
            row.type = "button";
            row.className = "ps-web-folder-row";
            row.textContent = `📁  ${folder.name}`;
            row.onclick = () => {
              stack.push({ id: folder.id, name: folder.name });
              void renderBrowser();
            };
            list.append(row);
          }
        }
      } catch (e) {
        renderSetup(e?.message || String(e));
      }
    }

    if (!gdrive.getClientId()) {
      renderSetup();
    } else if (!gdrive.isSignedIn()) {
      renderSetup("Sign in to access your Google Drive folders.");
    } else {
      void renderBrowser();
    }
  });
}

// --- Unified iPad Workspaces & Files Hub Modal -------------------------------------------

let activeHubBackdrop = null;
let activeOfflineJob = null;

async function downloadWorkspaceOffline(ws, pdfs, { onProgress, isCancelled }) {
  if (!navigator.onLine) {
    toast("Connect to Wi-Fi to download files for offline use", "error");
    return { ok: false, downloaded: 0, skipped: 0, failed: 0, authFailed: false };
  }
  if (!gdrive.isSignedIn()) {
    await gdrive.signIn({ interactive: true });
  }
  const cachedList = await listCachedFileMeta();
  const cachedById = new Map(cachedList.map((item) => [item.id, item]));
  const toDownload = [];
  let skipped = 0;

  for (const pdf of pdfs) {
    const cached = cachedById.get(pdf.path);
    if (cached?.dirty) {
      skipped++;
      continue;
    }
    if (cached && (!pdf.modifiedTime || (cached.modifiedTime && cached.modifiedTime === pdf.modifiedTime))) {
      skipped++;
      continue;
    }
    toDownload.push(pdf);
  }

  const total = pdfs.length;
  let done = skipped;
  let downloaded = 0;
  let failed = 0;
  let authFailed = false;
  let cursor = 0;

  onProgress?.({ done, total, downloaded, skipped, failed, cachedItem: null });

  const workers = Array.from({ length: Math.min(3, toDownload.length) }, async () => {
    while (!authFailed && !isCancelled?.()) {
      const idx = cursor++;
      if (idx >= toDownload.length) break;
      const pdf = toDownload[idx];
      let cachedItem = null;
      try {
        const bytes = await gdrive.downloadFile(pdf.id, { interactive: false });
        const record = {
          id: pdf.path,
          name: pdf.name,
          relPath: pdf.relPath || pdf.name,
          source: "gdrive",
          driveId: pdf.id,
          folderId: ws.folderId,
          modifiedTime: pdf.modifiedTime ?? null,
          bytes,
          dirty: false,
        };
        await putCachedFile(record);
        const openDoc = openDocs.get(pdf.path);
        if (openDoc && !openDoc.dirty) {
          openDocs.delete(pdf.path);
          if (pdf.path === activeFile) {
            const { parsePdf } = await getPdfEngine();
            const freshDoc = new BrowserPdfDoc(
              pdf.path,
              {
                name: record.name,
                relPath: record.relPath,
                source: "gdrive",
                driveId: record.driveId,
                folderId: record.folderId,
                modifiedTime: record.modifiedTime,
              },
              bytes,
              await parsePdf(bytes),
            );
            void reloadActiveFileWithDoc(pdf.path, freshDoc, { toastMessage: `Updated ${pdf.name} from Google Drive` });
          }
        }
        downloaded++;
        cachedItem = {
          id: pdf.path,
          name: pdf.name,
          relPath: record.relPath,
          source: "gdrive",
          driveId: pdf.id,
          folderId: ws.folderId,
          dirty: false,
          modifiedTime: record.modifiedTime,
          size: bytes.byteLength,
        };
      } catch (err) {
        if (err?.message === "AUTH_REQUIRED") {
          authFailed = true;
          break;
        }
        failed++;
      }
      done++;
      onProgress?.({ done, total, downloaded, skipped, failed, cachedItem });
    }
  });

  await Promise.all(workers);
  return { ok: !authFailed, downloaded, skipped, failed, authFailed, cancelled: Boolean(isCancelled?.()) };
}

function openIpadHubModal() {
  activeHubBackdrop?.remove();
  const backdrop = document.createElement("div");
  backdrop.className = "ps-web-modal-backdrop";
  const modal = document.createElement("div");
  modal.className = "ps-web-modal ps-hub-modal";
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-label", "Workspaces and Files");
  backdrop.append(modal);
  document.body.append(backdrop);
  activeHubBackdrop = backdrop;

  const close = () => {
    if (activeHubBackdrop === backdrop) {
      activeHubBackdrop = null;
    }
    backdrop.remove();
  };
  backdrop.addEventListener("mousedown", (event) => {
    if (event.target === backdrop) close();
  });

  const header = document.createElement("div");
  header.className = "ps-hub-header";
  const titleWrap = document.createElement("div");
  titleWrap.className = "ps-hub-title-wrap";
  const titleEl = document.createElement("h2");
  titleEl.textContent = "Workspaces & Files";
  const badgeEl = document.createElement("span");
  badgeEl.className = "ps-hub-active-badge";
  titleWrap.append(titleEl, badgeEl);
  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "ps-hub-close";
  closeBtn.setAttribute("aria-label", "Close");
  closeBtn.textContent = "×";
  closeBtn.onclick = close;
  header.append(titleWrap, closeBtn);

  const search = document.createElement("input");
  search.type = "search";
  search.className = "ps-hub-search";
  search.placeholder = "Filter files or folders…";
  search.autocomplete = "off";

  const wsHead = document.createElement("div");
  wsHead.className = "ps-hub-section-head";
  const wsLabel = document.createElement("span");
  wsLabel.textContent = "Workspaces";
  const wsActions = document.createElement("div");
  wsActions.className = "ps-hub-head-actions";
  const newPdfBtn = document.createElement("button");
  newPdfBtn.type = "button";
  newPdfBtn.className = "ps-hub-mini-btn";
  newPdfBtn.textContent = "+ New PDF";
  newPdfBtn.onclick = () => {
    close();
    window.dispatchEvent(new CustomEvent("ps:open-new-pdf"));
  };
  const addDriveBtn = document.createElement("button");
  addDriveBtn.type = "button";
  addDriveBtn.className = "ps-hub-mini-btn";
  addDriveBtn.textContent = "+ Drive Folder";
  addDriveBtn.onclick = () => {
    close();
    void openDriveWorkspaceModal();
  };
  const addLocalBtn = document.createElement("button");
  addLocalBtn.type = "button";
  addLocalBtn.className = "ps-hub-mini-btn";
  addLocalBtn.textContent = "+ Local PDF";
  addLocalBtn.onclick = () => {
    close();
    void openLocalPdfDialog();
  };
  wsActions.append(newPdfBtn, addDriveBtn, addLocalBtn);
  wsHead.append(wsLabel, wsActions);

  const wsStrip = document.createElement("div");
  wsStrip.className = "ps-hub-ws-strip";

  const offlineBar = document.createElement("div");
  offlineBar.className = "ps-hub-offline-bar";
  offlineBar.hidden = true;
  const offlineInfo = document.createElement("span");
  offlineInfo.className = "ps-hub-offline-info";
  const offlineBtn = document.createElement("button");
  offlineBtn.type = "button";
  offlineBtn.className = "ps-hub-mini-btn";
  offlineBar.append(offlineInfo, offlineBtn);

  const list = document.createElement("div");
  list.className = "ps-hub-list";

  modal.append(header, search, wsHead, wsStrip, offlineBar, list);

  let loadedFolders = [];
  let loadedPdfs = [];
  let cachedMap = new Map();
  let loadError = "";
  let needsSignIn = false;
  let loading = false;
  let loadTicket = 0;

  function renderOfflineBar() {
    const ws = getWorkspace(state.activeWorkspace);
    if (!ws || ws.source !== "gdrive" || !ws.folderId) {
      offlineBar.hidden = true;
      return;
    }
    offlineBar.hidden = false;
    const job = activeOfflineJob?.wsPath === ws.path ? activeOfflineJob : null;
    if (job) {
      offlineInfo.textContent = `Downloading ${job.done} / ${job.total} PDFs for offline use…`;
      offlineBtn.textContent = `Cancel (${job.done}/${job.total})`;
      offlineBtn.disabled = false;
      offlineBtn.classList.remove("offline-ready");
      return;
    }
    const allPaths = new Set();
    for (const f of ws.openFiles ?? []) {
      if (f.path.startsWith("gdrive:")) allPaths.add(f.path);
    }
    for (const p of loadedPdfs) {
      if (p.path.startsWith("gdrive:")) allPaths.add(p.path);
    }
    const total = allPaths.size;
    let cachedCount = 0;
    for (const path of allPaths) {
      if (cachedMap.has(path)) cachedCount++;
    }
    if (loading) {
      offlineInfo.textContent = "Checking offline status…";
      offlineBtn.textContent = "⬇ Save Offline";
      offlineBtn.disabled = true;
      offlineBtn.classList.remove("offline-ready");
    } else if (total === 0) {
      offlineInfo.textContent = "No Drive PDFs in this workspace";
      offlineBtn.textContent = "⬇ Save Offline";
      offlineBtn.disabled = true;
      offlineBtn.classList.remove("offline-ready");
    } else if (cachedCount >= total) {
      offlineInfo.textContent = `✓ All ${total} PDFs available offline`;
      offlineBtn.textContent = navigator.onLine ? "✓ Update Offline" : "✓ All Offline";
      offlineBtn.disabled = !navigator.onLine;
      offlineBtn.classList.add("offline-ready");
    } else {
      offlineInfo.textContent = `Offline: ${cachedCount} / ${total} PDFs cached`;
      offlineBtn.textContent = "⬇ Save Offline";
      offlineBtn.disabled = !navigator.onLine;
      offlineBtn.classList.remove("offline-ready");
    }
  }

  function makeOfflineBadge(path, doc, remoteModifiedTime = null) {
    const cached = cachedMap.get(path);
    if (cached?.dirty || doc?.dirty) {
      const b = document.createElement("span");
      b.className = "ps-hub-badge-dirty";
      b.textContent = "Unsynced";
      return b;
    }
    const remoteTime = remoteModifiedTime ?? driveMetaCache.get(path)?.modifiedTime ?? null;
    if (cached && remoteTime && isRemoteNewer(remoteTime, cached.modifiedTime)) {
      const b = document.createElement("span");
      b.className = "ps-hub-badge-update";
      b.textContent = "Update";
      return b;
    }
    if (cached) {
      const b = document.createElement("span");
      b.className = "ps-hub-badge-offline";
      b.textContent = "✓ Offline";
      return b;
    }
    return null;
  }

  offlineBtn.onclick = async () => {
    const ws = getWorkspace(state.activeWorkspace);
    if (!ws || ws.source !== "gdrive" || !ws.folderId) return;
    if (activeOfflineJob?.wsPath === ws.path) {
      activeOfflineJob.cancelled = true;
      offlineInfo.textContent = "Cancelling download…";
      offlineBtn.disabled = true;
      return;
    }
    if (!loadedPdfs.length) return;
    const job = { wsPath: ws.path, total: loadedPdfs.length, done: 0, downloaded: 0, skipped: 0, failed: 0, cancelled: false };
    activeOfflineJob = job;
    renderOfflineBar();
    try {
      const result = await downloadWorkspaceOffline(ws, loadedPdfs, {
        isCancelled: () => job.cancelled,
        onProgress: ({ done, total, downloaded, skipped, failed, cachedItem }) => {
          job.done = done;
          job.total = total;
          job.downloaded = downloaded;
          job.skipped = skipped;
          job.failed = failed;
          if (cachedItem) {
            cachedMap.set(cachedItem.id, cachedItem);
          }
          if (backdrop.isConnected) {
            renderOfflineBar();
            if (cachedItem) renderContents();
          }
        },
      });
      if (result.authFailed) {
        toast("Sign in to Google Drive to finish offline download", "error");
      } else if (result.cancelled) {
        toast(`Cancelled — saved ${result.downloaded} PDF${result.downloaded === 1 ? "" : "s"} offline`);
      } else if (result.downloaded > 0) {
        toast(`Saved ${result.downloaded} PDF${result.downloaded === 1 ? "" : "s"} offline${result.failed ? ` (${result.failed} failed)` : ""}`);
      } else if (result.failed > 0) {
        toast(`Failed to download ${result.failed} PDF${result.failed === 1 ? "" : "s"}`, "error");
      } else if (result.ok) {
        toast("All PDFs are already saved offline");
      }
    } catch (err) {
      toast(err?.message || "Offline download failed", "error");
    } finally {
      if (activeOfflineJob === job) {
        activeOfflineJob = null;
      }
      if (backdrop.isConnected) {
        renderOfflineBar();
        renderContents();
      }
    }
  };

  function makeSectionHead(text) {
    const el = document.createElement("div");
    el.className = "ps-hub-section-label";
    el.textContent = text;
    return el;
  }

  function renderWorkspaces() {
    const ws = getWorkspace(state.activeWorkspace);
    badgeEl.textContent = ws ? `Workspace: ${ws.name}` : "No workspace";
    wsStrip.innerHTML = "";
    const all = listWorkspaces();
    if (!all.length) {
      const empty = document.createElement("span");
      empty.className = "ps-hub-empty-inline";
      empty.textContent = "No workspaces yet — tap + Drive Folder";
      wsStrip.append(empty);
      return;
    }
    for (const item of all) {
      const isActive = item.path === state.activeWorkspace;
      const chip = document.createElement("div");
      chip.className = `ps-hub-ws-chip${isActive ? " active" : ""}`;
      const main = document.createElement("button");
      main.type = "button";
      main.className = "ps-hub-ws-chip-btn";
      main.textContent = `📁 ${item.name}`;
      const meta = document.createElement("span");
      meta.className = "ps-hub-ws-chip-meta";
      meta.textContent = isActive ? "Active" : `${item.openFiles?.length ?? 0}`;
      main.append(meta);
      main.onclick = async () => {
        if (isActive) return;
        await switchWorkspace(item.path, { openPicker: false });
        renderWorkspaces();
        void refreshContents();
      };
      chip.append(main);
      if (!isActive) {
        const rm = document.createElement("button");
        rm.type = "button";
        rm.className = "ps-hub-ws-chip-x";
        rm.title = "Remove workspace";
        rm.textContent = "×";
        rm.onclick = (e) => {
          e.stopPropagation();
          removeWorkspace(item.path);
          renderWorkspaces();
          void refreshContents();
        };
        chip.append(rm);
      }
      wsStrip.append(chip);
    }
  }

  function renderContents() {
    list.innerHTML = "";
    const ws = getWorkspace(state.activeWorkspace);
    const q = search.value.trim().toLowerCase();

    if (needsSignIn) {
      const banner = document.createElement("div");
      banner.className = "ps-hub-signin-banner";
      const txt = document.createElement("span");
      txt.textContent = "Sign in to Google Drive to browse all folders & PDFs.";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ps-web-btn primary";
      btn.textContent = "Sign In";
      btn.onclick = async () => {
        try {
          btn.disabled = true;
          btn.textContent = "Connecting…";
          await gdrive.signIn({ interactive: true });
          needsSignIn = false;
          for (const d of openDocs.values()) {
            if (d.dirty) {
              await persistDocDraftLocally(d).catch(() => undefined);
            }
          }
          await syncOfflineFiles();
          void refreshContents();
        } catch (err) {
          btn.disabled = false;
          btn.textContent = "Sign In";
          toast(err?.message || "Google sign-in failed", "error");
        }
      };
      banner.append(txt, btn);
      list.append(banner);
    }

    if (!ws) {
      const empty = document.createElement("div");
      empty.className = "ps-empty-list";
      empty.textContent = "Choose a Drive folder or open a local PDF to get started.";
      list.append(empty);
      return;
    }

    const openFiles = (ws.openFiles ?? []).filter(
      (f) => !q || f.name.toLowerCase().includes(q) || (f.relPath || "").toLowerCase().includes(q),
    );
    const openSet = new Set((ws.openFiles ?? []).map((f) => f.path));

    if (openFiles.length) {
      list.append(makeSectionHead("Open in Workspace"));
      for (const entry of openFiles) {
        const doc = openDocs.get(entry.path);
        const isCached = cachedMap.has(entry.path);
        const row = document.createElement("div");
        row.className = `ps-hub-row${entry.path === activeFile ? " active" : ""}${!navigator.onLine && !isCached ? " uncached" : ""}`;
        const main = document.createElement("button");
        main.type = "button";
        main.className = "ps-hub-row-main";
        const name = document.createElement("span");
        name.className = "ps-hub-row-title";
        if (doc?.dirty) {
          const dot = document.createElement("span");
          dot.className = "ps-dirty-dot";
          name.append(dot);
        }
        name.append(`📄 ${entry.name}`);
        main.append(name);
        if (entry.relPath && entry.relPath !== entry.name) {
          const sub = document.createElement("span");
          sub.className = "ps-hub-row-sub";
          sub.textContent = entry.relPath;
          main.append(sub);
        }
        main.onclick = async () => {
          close();
          await openFile(entry.path, { name: entry.name, relPath: entry.relPath });
        };
        const badge = makeOfflineBadge(entry.path, doc);
        const meta = document.createElement("span");
        meta.className = "ps-hub-row-meta";
        meta.textContent = !navigator.onLine && !isCached
          ? "Online only"
          : `${entry.path === activeFile ? "Active · " : ""}p.${entry.page || 1}`;
        const closeFileBtn = document.createElement("button");
        closeFileBtn.type = "button";
        closeFileBtn.className = "ps-tab-close";
        closeFileBtn.title = "Close PDF";
        closeFileBtn.textContent = "×";
        closeFileBtn.onclick = async (e) => {
          e.stopPropagation();
          await closeSpecificFile(entry.path);
          renderWorkspaces();
          renderOfflineBar();
          renderContents();
        };
        row.append(main);
        if (badge) row.append(badge);
        if (entry.path.startsWith("gdrive:")) {
          const cachedEntry = cachedMap.get(entry.path);
          const hasUnbaked = Boolean(
            doc?.dirty ||
              doc?.unbaked ||
              doc?.pdfBytesDirty ||
              cachedEntry?.dirty ||
              cachedEntry?.unbaked ||
              cachedEntry?.pdfBytesDirty,
          );
          const bakeRowBtn = document.createElement("button");
          bakeRowBtn.type = "button";
          bakeRowBtn.className = hasUnbaked ? "ps-hub-bake-btn" : "ps-hub-bake-btn clean";
          bakeRowBtn.title = "Embed annotations directly into the real PDF file on Google Drive";
          bakeRowBtn.textContent = "Save to PDF";
          bakeRowBtn.onclick = (e) => {
            e.stopPropagation();
            close();
            void bakeFileToPdf(entry.path, { interactive: true });
          };
          row.append(bakeRowBtn);
          if (entry.path === activeFile) {
            const refreshRowBtn = document.createElement("button");
            refreshRowBtn.type = "button";
            refreshRowBtn.className = "ps-hub-refresh-btn";
            refreshRowBtn.title = "Refresh from Google Drive";
            refreshRowBtn.setAttribute("aria-label", "Refresh from Google Drive");
            refreshRowBtn.textContent = "↻";
            refreshRowBtn.onclick = (e) => {
              e.stopPropagation();
              close();
              void refreshActiveFileFromDrive({ interactive: true });
            };
            row.append(refreshRowBtn);
          }
        }
        row.append(meta, closeFileBtn);
        list.append(row);
      }
    }

    const filteredFolders = loadedFolders.filter((f) => !q || f.name.toLowerCase().includes(q));
    if (filteredFolders.length) {
      list.append(makeSectionHead("Subfolders (Switch as Workspace)"));
      for (const folder of filteredFolders) {
        const row = document.createElement("button");
        row.type = "button";
        row.className = "ps-hub-row ps-hub-row-btn";
        const name = document.createElement("span");
        name.className = "ps-hub-row-title";
        name.textContent = `📁 ${folder.name}`;
        const meta = document.createElement("span");
        meta.className = "ps-hub-row-meta";
        meta.textContent = "Open as workspace";
        row.append(name, meta);
        row.onclick = async () => {
          const wsPath = `gdrive:${folder.id}`;
          if (activeFile) {
            await flushCurrentFileEdits();
          }
          touchWorkspace(wsPath, { name: folder.name, source: "gdrive", folderId: folder.id });
          toast(`Workspace: ${folder.name}`);
          const targetWs = getWorkspace(wsPath);
          if (targetWs?.activeFile) {
            void loadFileIntoViewer(targetWs.activeFile);
          } else {
            activeFile = null;
            sendEmptyState();
          }
          renderWorkspaces();
          void refreshContents();
        };
        list.append(row);
      }
    }

    const filteredPdfs = loadedPdfs.filter(
      (f) => !openSet.has(f.path) && (!q || f.name.toLowerCase().includes(q) || (f.relPath || "").toLowerCase().includes(q)),
    );
    if (loading) {
      const loadingEl = document.createElement("div");
      loadingEl.className = "ps-empty-list";
      loadingEl.textContent = "Loading files from Google Drive…";
      list.append(loadingEl);
    } else if (loadError) {
      const errEl = document.createElement("div");
      errEl.className = "ps-empty-list";
      errEl.textContent = loadError;
      list.append(errEl);
    } else if (filteredPdfs.length) {
      list.append(makeSectionHead("Files"));
      for (const pdf of filteredPdfs) {
        const isCached = cachedMap.has(pdf.path);
        const row = document.createElement("button");
        row.type = "button";
        row.className = `ps-hub-row ps-hub-row-btn${!navigator.onLine && !isCached ? " uncached" : ""}`;
        const left = document.createElement("div");
        left.className = "ps-hub-row-main";
        const name = document.createElement("span");
        name.className = "ps-hub-row-title";
        name.textContent = `📄 ${pdf.name}`;
        left.append(name);
        if (pdf.relPath && pdf.relPath !== pdf.name) {
          const sub = document.createElement("span");
          sub.className = "ps-hub-row-sub";
          sub.textContent = pdf.relPath;
          left.append(sub);
        }
        const badge = makeOfflineBadge(pdf.path, openDocs.get(pdf.path), pdf.modifiedTime);
        const meta = document.createElement("span");
        meta.className = "ps-hub-row-meta";
        meta.textContent = !navigator.onLine && !isCached ? "Online only" : "Open";
        row.append(left);
        if (badge) row.append(badge);
        row.append(meta);
        row.onclick = async () => {
          close();
          await openFile(pdf.path, {
            name: pdf.name,
            relPath: pdf.relPath,
            driveId: pdf.id,
            folderId: ws.folderId,
            modifiedTime: pdf.modifiedTime ?? null,
          });
        };
        list.append(row);
      }
    } else if (!openFiles.length && !filteredFolders.length && !needsSignIn) {
      const empty = document.createElement("div");
      empty.className = "ps-empty-list";
      empty.textContent = q ? "No matching files or folders." : "No PDFs or subfolders found in this workspace.";
      list.append(empty);
    }
  }

  async function refreshContents() {
    const ticket = ++loadTicket;
    const ws = getWorkspace(state.activeWorkspace);
    loadedFolders = [];
    loadedPdfs = [];
    loadError = "";
    needsSignIn = false;

    if (!ws) {
      loading = false;
      renderOfflineBar();
      renderContents();
      return;
    }

    loading = true;
    renderOfflineBar();
    renderContents();

    const cachedList = await listCachedFileMeta();
    if (ticket !== loadTicket) return;
    cachedMap = new Map(cachedList.map((item) => [item.id, item]));

    if (ws.source === "gdrive" && ws.folderId && navigator.onLine && gdrive.getClientId()) {
      if (!gdrive.isSignedIn()) {
        needsSignIn = true;
      } else {
        try {
          const { folders, pdfs } = await gdrive.listWorkspaceContents(ws.folderId);
          if (ticket !== loadTicket) return;
          loadedFolders = folders;
          loadedPdfs = pdfs;
          void setMeta(`ws-index:${ws.folderId}`, { folders, pdfs, updatedAt: Date.now() }).catch(() => undefined);
          for (const pdf of pdfs) {
            driveMetaCache.set(pdf.path, {
              name: pdf.name,
              relPath: pdf.relPath,
              driveId: pdf.id,
              folderId: ws.folderId,
              parentId: pdf.parentId ?? null,
              modifiedTime: pdf.modifiedTime ?? null,
            });
          }
          loading = false;
          renderOfflineBar();
          renderContents();
          if (activeFile && activeFile.startsWith("gdrive:")) {
            void checkFileFreshness(activeFile, { autoReload: true, silent: true }).then(async (updated) => {
              if (!updated || !backdrop.isConnected || ticket !== loadTicket) return;
              const refreshed = await listCachedFileMeta();
              if (!backdrop.isConnected || ticket !== loadTicket) return;
              cachedMap = new Map(refreshed.map((item) => [item.id, item]));
              renderOfflineBar();
              renderContents();
            });
          }
          return;
        } catch (err) {
          if (ticket !== loadTicket) return;
          if (err?.message === "AUTH_REQUIRED") {
            needsSignIn = true;
          } else {
            loadError = err?.message || "Could not load Google Drive folder.";
          }
        }
      }
    }

    const folderKey = ws.folderId || "local";
    const cachedIndex = ws.folderId ? await getMeta(`ws-index:${ws.folderId}`, null) : null;
    if (ticket !== loadTicket) return;
    loadedFolders = cachedIndex?.folders ?? [];
    const byPath = new Map();
    for (const pdf of cachedIndex?.pdfs ?? []) {
      byPath.set(pdf.path, pdf);
    }
    for (const item of cachedList) {
      if (item.folderId === folderKey && !byPath.has(item.id)) {
        byPath.set(item.id, {
          path: item.id,
          name: item.name,
          relPath: item.relPath || item.name,
          id: item.driveId,
          modifiedTime: item.modifiedTime ?? null,
        });
      }
    }
    loadedPdfs = [...byPath.values()].sort((a, b) => (a.relPath || a.name).localeCompare(b.relPath || b.name));
    loading = false;
    renderOfflineBar();
    renderContents();
  }

  search.addEventListener("input", renderContents);
  renderWorkspaces();
  void refreshContents();
}

window.addEventListener("ps:open-ipad-hub", () => openIpadHubModal());

// --- Viewer message router ---------------------------------------------------------------

async function handleViewerMessage(msg) {
  if (!msg || typeof msg !== "object") return;
  switch (msg.type) {
    case "ready": {
      viewerReady = true;
      emitShellAction("toolbar-hidden", { hidden: Boolean(state.toolbarHidden) });
      emitWorkspaceChanged();
      const ws = getWorkspace(state.activeWorkspace);
      if (ws?.activeFile) {
        const ok = await loadFileIntoViewer(ws.activeFile);
        if (!ok) sendEmptyState();
      } else {
        sendEmptyState();
      }
      void syncOfflineFiles();
      break;
    }
    case "loaded": {
      const target = msg.filePath || activeFile;
      if (!target || target === activeFile) {
        activeFileLoaded = true;
      }
      break;
    }
    case "load-failed": {
      const target = msg.filePath || activeFile;
      if (!target || target === activeFile) {
        activeFileLoaded = false;
      }
      break;
    }
    case "edit": {
      if (!activeFile) return;
      const doc = openDocs.get(activeFile);
      if (!doc) return;
      doc.commit(msg.label || "Edit", msg.annotations);
      scheduleDocAutosave(activeFile);
      break;
    }
    case "form-edit": {
      if (!activeFile) return;
      const doc = openDocs.get(activeFile);
      if (!doc) return;
      const snap = await requestSnapshot(false);
      if (snap?.formData) {
        doc.commit("Fill Form Field", undefined, snap.formData);
        scheduleDocAutosave(activeFile);
      }
      break;
    }
    case "page": {
      const target = msg.filePath || activeFile;
      if (target && target === activeFile && state.activeWorkspace) {
        updateFileView(state.activeWorkspace, target, { page: msg.page });
      }
      break;
    }
    case "view-state": {
      const target = msg.filePath || activeFile;
      if (target && target === activeFile && state.activeWorkspace) {
        updateFileView(state.activeWorkspace, target, {
          page: msg.page,
          scale: msg.scale,
          left: msg.left,
          top: msg.top,
          scrollMode: msg.scrollMode,
          spreadMode: msg.spreadMode,
        });
      }
      break;
    }
    case "preferences": {
      state.preferences = msg.preferences && typeof msg.preferences === "object" ? msg.preferences : {};
      saveState();
      break;
    }
    case "snapshot": {
      const resolver = pendingSnapshots.get(msg.requestId);
      if (resolver) {
        pendingSnapshots.delete(msg.requestId);
        resolver(msg.snapshot);
      }
      break;
    }
    case "command": {
      if (msg.command === "workbench.action.files.save") {
        await saveActiveFile();
      } else if (msg.command === "pdf-editor.bakePdf") {
        await bakeActiveFileToPdf({ interactive: true });
      } else if (msg.command === "pdf-editor.refreshFromDrive") {
        await refreshActiveFileFromDrive({ interactive: true });
      } else if (msg.command === "undo") {
        performUndoRedo(false);
      } else if (msg.command === "redo") {
        performUndoRedo(true);
      } else if (msg.command === "pdf-editor.print") {
        window.print();
      } else if (PAGE_COMMANDS.has(msg.command)) {
        await runPageCommand(msg.command, msg.args);
      }
      break;
    }
    case "save-image": {
      if (msg.data) {
        const blob = new Blob([msg.data], { type: "image/png" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = msg.name || "export.png";
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
      break;
    }
    case "open": {
      if (typeof msg.url === "string" && /^https?:\/\//i.test(msg.url)) {
        window.open(msg.url, "_blank", "noopener");
      }
      break;
    }
    case "error": {
      if (msg.message) toast(msg.message, "error");
      break;
    }
  }
}

// --- Synchronously expose VS Code & PDF Studio bridges BEFORE viewer modules load --------

const vsCodeApi = {
  postMessage: (msg) => void handleViewerMessage(msg),
  getState: () => undefined,
  setState: () => {},
};

globalThis.acquireVsCodeApi = () => vsCodeApi;

globalThis.pdfStudio = {
  invoke: async (channel, ...args) => {
    switch (channel) {
      case "shell:get-state":
        return getShellState();
      case "shell:open-workspace-dialog":
        return openDriveWorkspaceModal();
      case "shell:open-file-dialog":
        return openLocalPdfDialog();
      case "shell:switch-workspace":
        return switchWorkspace(args[0]);
      case "shell:remove-workspace":
        removeWorkspace(args[0]);
        return getShellState();
      case "shell:list-subfolders": {
        const ws = getWorkspace(state.activeWorkspace);
        if (!ws || ws.source !== "gdrive" || !ws.folderId) return [];
        const cachedIndex = await getMeta(`ws-index:${ws.folderId}`, null).catch(() => null);
        if (cachedIndex && Array.isArray(cachedIndex.folders) && cachedIndex.folders.length > 0) {
          return cachedIndex.folders.map((f) => ({ id: f.id, name: f.name, relPath: f.name }));
        }
        if (navigator.onLine && gdrive.getClientId() && gdrive.isSignedIn()) {
          try {
            const folders = await gdrive.listFolders(ws.folderId, { interactive: false });
            return folders.map((f) => ({ id: f.id, name: f.name, relPath: f.name }));
          } catch {
            return [];
          }
        }
        return [];
      }
      case "shell:create-pdf":
        return createNewPdfInWorkspace(args[0]);
      case "shell:list-pdfs": {
        const ws = getWorkspace(state.activeWorkspace);
        if (!ws) return [];
        if (ws.source === "gdrive" && ws.folderId && navigator.onLine && gdrive.getClientId()) {
          if (!gdrive.isSignedIn()) {
            toast("Sign in to Google Drive to refresh PDFs (showing cached offline files)");
          } else {
            try {
              const pdfs = await gdrive.listPdfsRecursive(ws.folderId);
              for (const pdf of pdfs) {
                driveMetaCache.set(pdf.path, {
                  name: pdf.name,
                  relPath: pdf.relPath,
                  driveId: pdf.id,
                  folderId: ws.folderId,
                });
              }
              return pdfs;
            } catch (err) {
              if (err?.message === "AUTH_REQUIRED") {
                toast("Sign in to Google Drive to refresh PDFs (showing cached offline files)");
              } else {
                toast(err?.message || "Could not load PDFs from Google Drive", "error");
              }
            }
          }
        }
        const cached = await listCachedFilesInFolder(ws.folderId || "local");
        return cached.map((item) => ({ path: item.id, name: item.name, relPath: item.name }));
      }
      case "shell:open-file":
        return openFile(args[0]);
      case "shell:cycle-file":
        return cycleOpenFile(args[0]);
      case "shell:close-file":
        return activeFile ? closeSpecificFile(activeFile) : false;
      case "shell:close-specific-file":
        return closeSpecificFile(args[0]);
      case "shell:save-active":
        return saveActiveFile();
      case "shell:bake-pdf":
        return bakeActiveFileToPdf({ interactive: true });
      case "shell:refresh-drive":
        return refreshActiveFileFromDrive({ interactive: true });
      case "shell:export-active":
        return exportActivePdf();
      case "shell:toggle-toolbar":
        state.toolbarHidden = !state.toolbarHidden;
        saveState();
        emitShellAction("toolbar-hidden", { hidden: state.toolbarHidden });
        return state.toolbarHidden;
      case "shell:pick-image-file": {
        const file = await pickLocalFile("image/*");
        if (!file) return null;
        const url = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(file);
        });
        return { url, mime: file.type || "image/png" };
      }
      case "shell:read-clipboard-image": {
        try {
          if (!navigator.clipboard?.read) return null;
          const items = await navigator.clipboard.read();
          for (const item of items) {
            const imgType = item.types.find((t) => t.startsWith("image/"));
            if (imgType) {
              const blob = await item.getType(imgType);
              const url = await new Promise((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () => resolve(reader.result);
                reader.onerror = () => reject(reader.error);
                reader.readAsDataURL(blob);
              });
              return { url, mime: imgType };
            }
          }
        } catch {
          // Clipboard read unsupported or denied
        }
        return null;
      }
      default:
        return null;
    }
  },
  send: (channel, ...args) => {
    if (channel === "viewer-message") {
      void handleViewerMessage(args[0]);
    }
  },
  on: (channel, callback) => {
    if (channel !== "shell-action") return () => {};
    shellListeners.add(callback);
    for (const [action, payload] of stickyShellActions) {
      callback({ action, payload });
    }
    return () => shellListeners.delete(callback);
  },
};

function maybeCheckActiveFreshness({ force = false } = {}) {
  if (
    !activeFile ||
    !activeFile.startsWith("gdrive:") ||
    !navigator.onLine ||
    !gdrive.isSignedIn() ||
    syncingNow ||
    bakingNow ||
    freshnessCheckInFlight
  ) {
    return;
  }
  if (activePointerCount > 0) {
    pendingFreshnessAfterPointer = true;
    return;
  }
  if (!force && Date.now() - lastFreshnessCheckAt < IPAD_FRESHNESS_MIN_GAP_MS) {
    return;
  }
  void checkFileFreshness(activeFile, { autoReload: true, silent: true });
}

window.addEventListener(
  "pointerdown",
  () => {
    activePointerCount += 1;
  },
  { capture: true, passive: true },
);
const onPointerEnd = () => {
  activePointerCount = Math.max(0, activePointerCount - 1);
  if (activePointerCount === 0 && pendingFreshnessAfterPointer) {
    pendingFreshnessAfterPointer = false;
    maybeCheckActiveFreshness();
  }
};
window.addEventListener("pointerup", onPointerEnd, { capture: true, passive: true });
window.addEventListener("pointercancel", onPointerEnd, { capture: true, passive: true });

setInterval(() => {
  if (document.visibilityState === "visible") {
    maybeCheckActiveFreshness();
  }
}, IPAD_FRESHNESS_POLL_MS);

function flushDirtyDocsOnHide() {
  for (const [id, doc] of openDocs) {
    if (doc?.dirty) {
      scheduleDocAutosave(id, { immediate: true });
    }
  }
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    maybeCheckActiveFreshness();
  } else if (document.visibilityState === "hidden") {
    flushDirtyDocsOnHide();
  }
});

window.addEventListener("pagehide", () => {
  flushDirtyDocsOnHide();
});

window.addEventListener("focus", () => {
  maybeCheckActiveFreshness();
});

window.addEventListener("online", () => {
  emitSyncState();
  void syncOfflineFiles();
  maybeCheckActiveFreshness();
});
window.addEventListener("offline", () => emitSyncState());

// Register service worker for offline shell caching.
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js").catch(() => undefined);
  });
}
