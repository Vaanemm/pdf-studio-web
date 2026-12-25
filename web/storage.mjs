/**
 * IndexedDB offline cache for PDF Studio Web (iPad PWA).
 * Stores PDF bytes (Google Drive and local imports), dirty sync flags, and metadata.
 */

const DB_NAME = "pdf-studio-web";
const DB_VERSION = 1;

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
      if (!db.objectStoreNames.contains("meta")) {
        db.createObjectStore("meta", { keyPath: "key" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function runTx(storeName, mode, fn) {
  return openDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, mode);
        const store = tx.objectStore(storeName);
        const result = fn(store);
        let value;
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

export async function getMeta(key, fallback = null) {
  const row = await runTx("meta", "readonly", (store) => store.get(key));
  return row ? row.value : fallback;
}

export async function setMeta(key, value) {
  await runTx("meta", "readwrite", (store) => store.put({ key, value }));
}

export async function getCachedFile(id) {
  return (await runTx("files", "readonly", (store) => store.get(id))) ?? null;
}

export async function putCachedFile(record) {
  const bytes = record.bytes instanceof Uint8Array ? record.bytes.slice().buffer : record.bytes;
  await runTx("files", "readwrite", (store) =>
    store.put({
      ...record,
      bytes,
      updatedAt: record.updatedAt ?? Date.now(),
    }),
  );
}

export async function deleteCachedFile(id) {
  await runTx("files", "readwrite", (store) => store.delete(id));
}

export async function listDirtyFiles() {
  const all = (await runTx("files", "readonly", (store) => store.getAll())) ?? [];
  return all.filter((item) => item.dirty && item.source === "gdrive" && item.driveId);
}

export async function listCachedFilesInFolder(folderId) {
  const all = (await runTx("files", "readonly", (store) => store.getAll())) ?? [];
  return all.filter((item) => item.folderId === folderId);
}
