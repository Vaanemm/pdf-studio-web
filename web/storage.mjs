/**
 * IndexedDB offline cache for PDF Studio Web (iPad PWA).
 * Stores PDF bytes (Google Drive and local imports) in "files", lightweight annotation
 * drafts/sidecar metadata in "drafts" (so autosaves never rewrite multi-MB PDFs),
 * and app metadata in "meta".
 */

const DB_NAME = "pdf-studio-web";
const DB_VERSION = 2;

let dbPromise = null;

function openDb() {
  if (dbPromise) {
    return dbPromise;
  }
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("files")) {
        const files = db.createObjectStore("files", { keyPath: "id" });
        files.createIndex("dirty", "dirty", { unique: false });
        files.createIndex("folderId", "folderId", { unique: false });
      }
      if (!db.objectStoreNames.contains("drafts")) {
        db.createObjectStore("drafts", { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains("meta")) {
        db.createObjectStore("meta", { keyPath: "key" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function runTx(storeNames, mode, fn) {
  return openDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const names = Array.isArray(storeNames) ? storeNames : [storeNames];
        const tx = db.transaction(names, mode);
        const stores = Array.isArray(storeNames)
          ? Object.fromEntries(names.map((name) => [name, tx.objectStore(name)]))
          : tx.objectStore(names[0]);
        let value;
        const result = fn(stores, (v) => {
          value = v;
        });
        if (result && typeof result === "object" && "onsuccess" in result) {
          result.onsuccess = () => {
            value = result.result;
          };
          result.onerror = () => reject(result.error);
        }
        tx.oncomplete = () => resolve(value);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
      }),
  );
}

function mergeDraft(file, draft) {
  if (!draft) {
    return file;
  }
  const merged = { ...file };
  for (const key of [
    "annotations",
    "baseAnnotations",
    "parentId",
    "pageCount",
    "sidecarId",
    "sidecarUpdatedAt",
    "sidecarDriveModifiedTime",
    "unbaked",
    "pdfBytesDirty",
    "bakedImageIds",
    "uploadedImageAssets",
    "dirty",
    "updatedAt",
  ]) {
    if (draft[key] !== undefined) {
      merged[key] = draft[key];
    }
  }
  return merged;
}

export async function getMeta(key, fallback = null) {
  const row = await runTx("meta", "readonly", (store) => store.get(key));
  return row ? row.value : fallback;
}

export async function setMeta(key, value) {
  await runTx("meta", "readwrite", (store) => store.put({ key, value }));
}

export async function getDraft(id) {
  return (await runTx("drafts", "readonly", (store) => store.get(id))) ?? null;
}

export async function putDraft(draft) {
  const next = {
    ...draft,
    updatedAt: draft.updatedAt ?? Date.now(),
  };
  await runTx("drafts", "readwrite", (store) => store.put(next));
}

export async function deleteDraft(id) {
  await runTx("drafts", "readwrite", (store) => store.delete(id));
}

export async function getCachedFile(id) {
  return runTx(["files", "drafts"], "readonly", ({ files, drafts }, setValue) => {
    let file;
    let draft;
    const fReq = files.get(id);
    const dReq = drafts.get(id);
    fReq.onsuccess = () => {
      file = fReq.result ?? null;
      if (dReq.readyState === "done") {
        setValue(file ? mergeDraft(file, draft) : null);
      }
    };
    dReq.onsuccess = () => {
      draft = dReq.result ?? null;
      if (fReq.readyState === "done") {
        setValue(file ? mergeDraft(file, draft) : null);
      }
    };
  });
}

export async function putCachedFile(record) {
  const bytes = record.bytes instanceof Uint8Array ? record.bytes.slice().buffer : record.bytes;
  const viewBytes =
    record.viewBytes instanceof Uint8Array ? record.viewBytes.slice().buffer : record.viewBytes;
  const next = {
    ...record,
    bytes,
    updatedAt: record.updatedAt ?? Date.now(),
  };
  if (viewBytes !== undefined) {
    next.viewBytes = viewBytes;
  }
  await runTx(["files", "drafts"], "readwrite", ({ files, drafts }) => {
    files.put(next);
    drafts.delete(next.id);
  });
}

export async function deleteCachedFile(id) {
  await runTx(["files", "drafts"], "readwrite", ({ files, drafts }) => {
    files.delete(id);
    drafts.delete(id);
  });
}

async function listMergedFiles() {
  return runTx(["files", "drafts"], "readonly", ({ files, drafts }, setValue) => {
    let allFiles;
    let allDrafts;
    const finish = () => {
      const draftById = new Map((allDrafts ?? []).map((d) => [d.id, d]));
      setValue((allFiles ?? []).map((file) => mergeDraft(file, draftById.get(file.id))));
    };
    const fReq = files.getAll();
    const dReq = drafts.getAll();
    fReq.onsuccess = () => {
      allFiles = fReq.result ?? [];
      if (allDrafts !== undefined) finish();
    };
    dReq.onsuccess = () => {
      allDrafts = dReq.result ?? [];
      if (allFiles !== undefined) finish();
    };
  });
}

export async function listDirtyFiles() {
  const all = await listMergedFiles();
  return all.filter((item) => item.dirty && item.source === "gdrive" && item.driveId);
}

export async function listCachedFilesInFolder(folderId) {
  const all = await listMergedFiles();
  return all.filter((item) => item.folderId === folderId);
}

/** Return lightweight metadata for all cached files without copying PDF byte buffers. */
export async function listCachedFileMeta() {
  return openDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const items = [];
        const draftById = new Map();
        const tx = db.transaction(["files", "drafts"], "readonly");
        const draftsReq = tx.objectStore("drafts").getAll();
        draftsReq.onsuccess = () => {
          for (const d of draftsReq.result ?? []) {
            draftById.set(d.id, d);
          }
        };
        const req = tx.objectStore("files").openCursor();
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor) return;
          const v = cursor.value;
          const base = {
            id: v.id,
            name: v.name,
            relPath: v.relPath ?? v.name,
            source: v.source,
            driveId: v.driveId ?? null,
            folderId: v.folderId ?? null,
            parentId: v.parentId ?? null,
            pageCount: v.pageCount ?? null,
            sidecarId: v.sidecarId ?? null,
            sidecarUpdatedAt: v.sidecarUpdatedAt ?? null,
            sidecarDriveModifiedTime: v.sidecarDriveModifiedTime ?? null,
            unbaked: Boolean(v.unbaked),
            pdfBytesDirty: Boolean(v.pdfBytesDirty),
            dirty: Boolean(v.dirty),
            modifiedTime: v.modifiedTime ?? null,
            updatedAt: v.updatedAt ?? null,
            size: v.bytes?.byteLength ?? 0,
          };
          items.push(base);
          cursor.continue();
        };
        req.onerror = () => reject(req.error);
        draftsReq.onerror = () => reject(draftsReq.error);
        tx.oncomplete = () => {
          for (const item of items) {
            const d = draftById.get(item.id);
            if (!d) continue;
            if (d.parentId !== undefined) item.parentId = d.parentId;
            if (d.pageCount !== undefined) item.pageCount = d.pageCount;
            if (d.sidecarId !== undefined) item.sidecarId = d.sidecarId;
            if (d.sidecarUpdatedAt !== undefined) item.sidecarUpdatedAt = d.sidecarUpdatedAt;
            if (d.sidecarDriveModifiedTime !== undefined) item.sidecarDriveModifiedTime = d.sidecarDriveModifiedTime;
            if (d.unbaked !== undefined) item.unbaked = Boolean(d.unbaked);
            if (d.pdfBytesDirty !== undefined) item.pdfBytesDirty = Boolean(d.pdfBytesDirty);
            if (d.dirty !== undefined) item.dirty = Boolean(d.dirty);
            if (d.updatedAt !== undefined) item.updatedAt = d.updatedAt;
          }
          resolve(items);
        };
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
      }),
  );
}
