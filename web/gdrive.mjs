/**
 * Google Drive REST API v3 + Google Identity Services (OAuth 2.0 implicit token client).
 * Zero backend required — works straight from a static GitHub Pages / Cloudflare Pages / Vercel app.
 */

const DEFAULT_CLIENT_ID = "625471159422-t3c2miq9n6odf7ma88djkbbjnga1iu34.apps.googleusercontent.com";
const CLIENT_ID_KEY = "ps_gdrive_client_id";
const TOKEN_KEY = "ps_gdrive_token";
const SCOPE = "https://www.googleapis.com/auth/drive";
const GIS_SRC = "https://accounts.google.com/gsi/client";
const SKIP_FOLDERS = /^(\..*|node_modules|venv|__pycache__|dist|build)$/i;
const SIDECAR_DIR = ".pdfstudio";
const META_TIMEOUT_MS = 20_000;
const TRANSFER_TIMEOUT_MS = 120_000;
const RESUMABLE_THRESHOLD_BYTES = 4 * 1024 * 1024;
const MAX_CRAWL_FOLDERS = 60;
const CRAWL_CONCURRENCY = 6;

let gisLoading = null;
const sidecarFolderCache = new Map();
const sidecarFolderInFlight = new Map();

export function getClientId() {
  try {
    return localStorage.getItem(CLIENT_ID_KEY)?.trim() || DEFAULT_CLIENT_ID;
  } catch {
    return DEFAULT_CLIENT_ID;
  }
}

export function setClientId(id) {
  try {
    const clean = (id || "").trim();
    if (clean) {
      localStorage.setItem(CLIENT_ID_KEY, clean);
    } else {
      localStorage.removeItem(CLIENT_ID_KEY);
    }
  } catch {
    // ignore storage failures
  }
}

function readToken() {
  try {
    const raw = localStorage.getItem(TOKEN_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed?.token || Date.now() >= (parsed.expiresAt ?? 0) - 60_000) {
      return null;
    }
    return parsed.token;
  } catch {
    return null;
  }
}

function storeToken(token, expiresInSeconds = 3500) {
  try {
    localStorage.setItem(
      TOKEN_KEY,
      JSON.stringify({ token, expiresAt: Date.now() + expiresInSeconds * 1000 }),
    );
  } catch {
    // ignore
  }
}

export function isSignedIn() {
  return Boolean(readToken());
}

export function signOut() {
  try {
    localStorage.removeItem(TOKEN_KEY);
  } catch {
    // ignore
  }
}

function loadGis() {
  if (globalThis.google?.accounts?.oauth2) {
    return Promise.resolve();
  }
  if (gisLoading) {
    return gisLoading;
  }
  gisLoading = new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = GIS_SRC;
    script.async = true;
    script.defer = true;
    script.onload = () => resolve();
    script.onerror = () => {
      gisLoading = null;
      reject(new Error("Could not load Google sign-in script (check internet connection)."));
    };
    document.head.append(script);
  });
  return gisLoading;
}

export async function signIn({ interactive = true } = {}) {
  const clientId = getClientId();
  if (!clientId) {
    throw new Error("Google OAuth Client ID is not configured.");
  }
  const existing = readToken();
  if (existing) {
    return existing;
  }
  if (!navigator.onLine) {
    throw new Error("You are offline.");
  }
  await loadGis();
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error("Google sign-in timed out. Please try again."));
      }
    }, 60_000);
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const client = globalThis.google.accounts.oauth2.initTokenClient({
      client_id: clientId,
      scope: SCOPE,
      callback: (resp) => {
        if (resp?.error) {
          finish(reject, new Error(resp.error_description || resp.error));
          return;
        }
        storeToken(resp.access_token, Number(resp.expires_in) || 3500);
        finish(resolve, resp.access_token);
      },
      error_callback: (err) => {
        finish(reject, new Error(err?.message || "Google sign-in cancelled."));
      },
    });
    client.requestAccessToken({ prompt: interactive ? "" : "none" });
  });
}

export async function ensureToken({ interactive = false } = {}) {
  const cached = readToken();
  if (cached) {
    return cached;
  }
  if (!interactive) {
    throw new Error("AUTH_REQUIRED");
  }
  return signIn({ interactive: true });
}

async function fetchWithTimeout(url, options = {}, timeoutMs = META_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (err) {
    if (err?.name === "AbortError") {
      throw new Error("Google Drive request timed out.");
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function isRetryableTransferError(err) {
  if (!err || err.message === "AUTH_REQUIRED") {
    return false;
  }
  if (err instanceof TypeError) {
    return true;
  }
  if (typeof err.message === "string" && err.message.toLowerCase().includes("timed out")) {
    return true;
  }
  return false;
}

async function withOneRetry(fn) {
  try {
    return await fn();
  } catch (err) {
    if (!isRetryableTransferError(err) || !navigator.onLine) {
      throw err;
    }
    await new Promise((resolve) => setTimeout(resolve, 800));
    return fn();
  }
}

async function driveFetch(url, options = {}, { interactive = false, timeoutMs = META_TIMEOUT_MS } = {}) {
  const token = await ensureToken({ interactive });
  const headers = new Headers(options.headers || {});
  headers.set("Authorization", `Bearer ${token}`);
  const resp = await fetchWithTimeout(url, { ...options, headers }, timeoutMs);
  if (resp.status === 401) {
    signOut();
    if (!interactive) {
      throw new Error("AUTH_REQUIRED");
    }
    const fresh = await signIn({ interactive: true });
    headers.set("Authorization", `Bearer ${fresh}`);
    const retry = await fetchWithTimeout(url, { ...options, headers }, timeoutMs);
    if (!retry.ok) {
      throw new Error(`Google Drive error (${retry.status})`);
    }
    return retry;
  }
  if (!resp.ok) {
    const detail = await resp.text().catch(() => "");
    throw new Error(`Google Drive error (${resp.status}): ${detail.slice(0, 120)}`);
  }
  return resp;
}

export async function listFolders(parentId = "root", { interactive = true } = {}) {
  const q = `mimeType = 'application/vnd.google-apps.folder' and trashed = false and '${parentId}' in parents`;
  const url = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name)&orderBy=name&pageSize=200&includeItemsFromAllDrives=true&supportsAllDrives=true`;
  const resp = await driveFetch(url, {}, { interactive });
  const json = await resp.json();
  return json.files ?? [];
}

export async function listWorkspaceContents(rootFolderId, maxResults = 500) {
  const folders = [];
  const pdfs = [];
  const seenFiles = new Set();
  const visitedFolders = new Set([rootFolderId]);
  const queue = [{ id: rootFolderId, prefix: "", isRoot: true }];
  let crawledFolders = 0;

  async function processFolder({ id, prefix, isRoot }) {
    if (pdfs.length >= maxResults) return;
    const q = `trashed = false and '${id}' in parents and (mimeType = 'application/pdf' or mimeType = 'application/vnd.google-apps.folder' or mimeType = 'application/vnd.google-apps.shortcut')`;
    const url = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name,mimeType,modifiedTime,parents,shortcutDetails(targetId,targetMimeType))&orderBy=name&pageSize=200&includeItemsFromAllDrives=true&supportsAllDrives=true`;
    const resp = await driveFetch(url, {}, { interactive: false });
    const json = await resp.json();
    for (const file of json.files ?? []) {
      const relPath = prefix ? `${prefix}/${file.name}` : file.name;
      const isShortcut = file.mimeType === "application/vnd.google-apps.shortcut";
      const effectiveMime = isShortcut ? file.shortcutDetails?.targetMimeType : file.mimeType;
      const effectiveId = isShortcut ? file.shortcutDetails?.targetId : file.id;
      if (!effectiveId) continue;

      if (effectiveMime === "application/vnd.google-apps.folder") {
        if (isRoot && !SKIP_FOLDERS.test(file.name)) {
          folders.push({
            id: effectiveId,
            path: `gdrive:${effectiveId}`,
            name: file.name,
          });
        }
        if (!SKIP_FOLDERS.test(file.name) && !visitedFolders.has(effectiveId) && visitedFolders.size < MAX_CRAWL_FOLDERS) {
          visitedFolders.add(effectiveId);
          queue.push({ id: effectiveId, prefix: relPath, isRoot: false });
        }
      } else if (effectiveMime === "application/pdf" && !seenFiles.has(effectiveId)) {
        seenFiles.add(effectiveId);
        pdfs.push({
          id: effectiveId,
          path: `gdrive:${effectiveId}`,
          name: file.name,
          relPath,
          modifiedTime: file.modifiedTime,
          parentId: isShortcut ? null : (file.parents?.[0] ?? null),
        });
        if (pdfs.length >= maxResults) {
          break;
        }
      }
    }
  }

  while (queue.length && pdfs.length < maxResults && crawledFolders < MAX_CRAWL_FOLDERS) {
    const batch = queue.splice(0, Math.min(CRAWL_CONCURRENCY, MAX_CRAWL_FOLDERS - crawledFolders));
    crawledFolders += batch.length;
    await Promise.all(batch.map(processFolder));
  }

  folders.sort((a, b) => a.name.localeCompare(b.name));
  pdfs.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return { folders, pdfs };
}

export async function listPdfsRecursive(rootFolderId, maxResults = 500) {
  const { pdfs } = await listWorkspaceContents(rootFolderId, maxResults);
  return pdfs;
}

export async function getFileMeta(fileId, { interactive = false } = {}) {
  const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=id,name,parents,modifiedTime,md5Checksum,size,headRevisionId&supportsAllDrives=true`;
  const resp = await driveFetch(url, {}, { interactive });
  return resp.json();
}

function escapeDriveQuery(str) {
  return String(str).replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

async function findChildByName(parentId, name, mimeType = null, { interactive = false } = {}) {
  const mimeClause = mimeType ? ` and mimeType = '${escapeDriveQuery(mimeType)}'` : "";
  const q = `trashed = false and '${escapeDriveQuery(parentId)}' in parents and name = '${escapeDriveQuery(name)}'${mimeClause}`;
  const url = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name,modifiedTime)&orderBy=modifiedTime%20desc&pageSize=1&includeItemsFromAllDrives=true&supportsAllDrives=true`;
  const resp = await driveFetch(url, {}, { interactive, timeoutMs: META_TIMEOUT_MS });
  const json = await resp.json();
  return json.files?.[0] ?? null;
}

async function ensureSidecarFolder(parentId, { interactive = false } = {}) {
  const cached = sidecarFolderCache.get(parentId);
  if (cached) {
    return cached;
  }
  const inFlight = sidecarFolderInFlight.get(parentId);
  if (inFlight) {
    return inFlight;
  }
  const work = (async () => {
    const existing = await findChildByName(
      parentId,
      SIDECAR_DIR,
      "application/vnd.google-apps.folder",
      { interactive },
    );
    if (existing?.id) {
      sidecarFolderCache.set(parentId, existing.id);
      return existing.id;
    }
    const resp = await driveFetch(
      "https://www.googleapis.com/drive/v3/files?supportsAllDrives=true&fields=id",
      {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=UTF-8" },
        body: JSON.stringify({
          name: SIDECAR_DIR,
          mimeType: "application/vnd.google-apps.folder",
          parents: [parentId],
        }),
      },
      { interactive, timeoutMs: META_TIMEOUT_MS },
    );
    const created = await resp.json();
    if (!created?.id) {
      throw new Error("Could not create .pdfstudio sidecar folder in Google Drive.");
    }
    sidecarFolderCache.set(parentId, created.id);
    return created.id;
  })();
  sidecarFolderInFlight.set(parentId, work);
  try {
    return await work;
  } finally {
    sidecarFolderInFlight.delete(parentId);
  }
}

export async function findSidecarFile(parentId, pdfName, { interactive = false } = {}) {
  if (!parentId || !pdfName) {
    return null;
  }
  let folderId = sidecarFolderCache.get(parentId);
  if (!folderId) {
    const folder = await findChildByName(
      parentId,
      SIDECAR_DIR,
      "application/vnd.google-apps.folder",
      { interactive },
    );
    if (!folder?.id) {
      return null;
    }
    folderId = folder.id;
    sidecarFolderCache.set(parentId, folderId);
  }
  const file = await findChildByName(folderId, `${pdfName}.json`, null, { interactive });
  return file ? { id: file.id, name: file.name, modifiedTime: file.modifiedTime ?? null } : null;
}

export async function downloadSidecar(sidecarFileId, { interactive = false } = {}) {
  const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(sidecarFileId)}?alt=media&supportsAllDrives=true`;
  const resp = await driveFetch(url, {}, { interactive, timeoutMs: META_TIMEOUT_MS });
  return resp.json();
}

export async function uploadSidecar(parentId, pdfName, payload, { sidecarId = null, interactive = false } = {}) {
  const jsonText = JSON.stringify(payload);
  const patchById = async (id) => {
    const url = `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(id)}?uploadType=media&supportsAllDrives=true&fields=id,modifiedTime`;
    const resp = await driveFetch(
      url,
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json; charset=UTF-8" },
        body: jsonText,
      },
      { interactive, timeoutMs: META_TIMEOUT_MS },
    );
    return resp.json();
  };
  if (sidecarId) {
    try {
      return await patchById(sidecarId);
    } catch (err) {
      if (!String(err?.message || "").includes("(404)")) {
        throw err;
      }
    }
  }
  const folderId = await ensureSidecarFolder(parentId, { interactive });
  const sidecarName = `${pdfName}.json`;
  const existing = await findChildByName(folderId, sidecarName, null, { interactive });
  if (existing?.id) {
    return patchById(existing.id);
  }
  const boundary = `pdfstudio_${Date.now().toString(16)}`;
  const metadata = JSON.stringify({
    name: sidecarName,
    parents: [folderId],
    mimeType: "application/json",
  });
  const body =
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${metadata}\r\n` +
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${jsonText}\r\n` +
    `--${boundary}--`;
  const createUrl =
    "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,modifiedTime";
  const resp = await driveFetch(
    createUrl,
    {
      method: "POST",
      headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
      body,
    },
    { interactive, timeoutMs: META_TIMEOUT_MS },
  );
  return resp.json();
}

function dataUrlToBlob(dataUrl) {
  const m = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\s]+)$/u.exec(dataUrl);
  if (!m) {
    return null;
  }
  const binary = atob(m[2]);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: m[1] });
}

function bytesToDataUrl(bytes, mime) {
  const CHUNK = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return `data:${mime};base64,${btoa(binary)}`;
}

export async function uploadSidecarAsset(parentId, assetName, dataUrl, { interactive = false } = {}) {
  const blob = dataUrlToBlob(dataUrl);
  if (!parentId || !assetName || !blob) {
    return null;
  }
  const folderId = await ensureSidecarFolder(parentId, { interactive });
  const existing = await findChildByName(folderId, assetName, null, { interactive });
  if (existing?.id) {
    return { id: existing.id, name: assetName };
  }
  const boundary = `pdfstudio_asset_${Date.now().toString(16)}`;
  const metadata = JSON.stringify({
    name: assetName,
    parents: [folderId],
    mimeType: blob.type || "image/png",
  });
  const headerPart =
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${metadata}\r\n` +
    `--${boundary}\r\n` +
    `Content-Type: ${blob.type || "image/png"}\r\n\r\n`;
  const footerPart = `\r\n--${boundary}--`;
  const body = new Blob([headerPart, blob, footerPart]);
  const createUrl =
    "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,name";
  const resp = await driveFetch(
    createUrl,
    {
      method: "POST",
      headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
      body,
    },
    { interactive, timeoutMs: TRANSFER_TIMEOUT_MS },
  );
  return resp.json();
}

export async function downloadSidecarAsset(parentId, assetName, { interactive = false } = {}) {
  if (!parentId || !assetName) {
    return null;
  }
  let folderId = sidecarFolderCache.get(parentId);
  if (!folderId) {
    const folder = await findChildByName(
      parentId,
      SIDECAR_DIR,
      "application/vnd.google-apps.folder",
      { interactive },
    );
    if (!folder?.id) {
      return null;
    }
    folderId = folder.id;
    sidecarFolderCache.set(parentId, folderId);
  }
  const file = await findChildByName(folderId, assetName, null, { interactive });
  if (!file?.id) {
    return null;
  }
  const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(file.id)}?alt=media&supportsAllDrives=true`;
  const resp = await driveFetch(url, {}, { interactive, timeoutMs: TRANSFER_TIMEOUT_MS });
  const bytes = new Uint8Array(await resp.arrayBuffer());
  const mime = assetName.endsWith(".jpg") || assetName.endsWith(".jpeg") ? "image/jpeg" : "image/png";
  return bytesToDataUrl(bytes, mime);
}

export async function deleteSidecarAsset(parentId, assetName, { interactive = false } = {}) {
  if (!parentId || !assetName) {
    return false;
  }
  let folderId = sidecarFolderCache.get(parentId);
  if (!folderId) {
    const folder = await findChildByName(
      parentId,
      SIDECAR_DIR,
      "application/vnd.google-apps.folder",
      { interactive },
    );
    if (!folder?.id) {
      return false;
    }
    folderId = folder.id;
    sidecarFolderCache.set(parentId, folderId);
  }
  const file = await findChildByName(folderId, assetName, null, { interactive });
  if (!file?.id) {
    return false;
  }
  try {
    const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(file.id)}?supportsAllDrives=true`;
    await driveFetch(url, { method: "DELETE" }, { interactive, timeoutMs: META_TIMEOUT_MS });
    return true;
  } catch (err) {
    if (String(err?.message || "").includes("(404)")) {
      return false;
    }
    throw err;
  }
}

export async function downloadFile(fileId, { interactive = true } = {}) {
  const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`;
  return withOneRetry(async () => {
    const resp = await driveFetch(url, {}, { interactive, timeoutMs: TRANSFER_TIMEOUT_MS });
    return new Uint8Array(await resp.arrayBuffer());
  });
}

async function uploadResumable(fileId, blob, { interactive = false } = {}) {
  const initUrl = `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(fileId)}?uploadType=resumable&supportsAllDrives=true&fields=id,modifiedTime,md5Checksum,headRevisionId`;
  const initResp = await driveFetch(
    initUrl,
    {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json; charset=UTF-8",
        "X-Upload-Content-Type": "application/pdf",
        "X-Upload-Content-Length": String(blob.size),
      },
      body: "{}",
    },
    { interactive, timeoutMs: META_TIMEOUT_MS },
  );
  const sessionUri = initResp.headers.get("Location");
  if (!sessionUri) {
    return null;
  }
  const putResp = await fetchWithTimeout(
    sessionUri,
    {
      method: "PUT",
      headers: { "Content-Type": "application/pdf" },
      body: blob,
    },
    TRANSFER_TIMEOUT_MS,
  );
  if (!putResp.ok) {
    const detail = await putResp.text().catch(() => "");
    throw new Error(`Google Drive upload error (${putResp.status}): ${detail.slice(0, 120)}`);
  }
  return putResp.json().catch(() => null);
}

async function uploadMedia(fileId, blob, { interactive = false } = {}) {
  const url = `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(fileId)}?uploadType=media&supportsAllDrives=true&fields=id,modifiedTime,md5Checksum,headRevisionId`;
  const resp = await driveFetch(
    url,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/pdf" },
      body: blob,
    },
    { interactive, timeoutMs: TRANSFER_TIMEOUT_MS },
  );
  return resp.json().catch(() => null);
}

export async function uploadFile(fileId, bytes, { interactive = false } = {}) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const blob = new Blob([data], { type: "application/pdf" });
  return withOneRetry(async () => {
    if (blob.size > RESUMABLE_THRESHOLD_BYTES) {
      const result = await uploadResumable(fileId, blob, { interactive });
      if (result !== null) {
        return result;
      }
    }
    return uploadMedia(fileId, blob, { interactive });
  });
}

export async function createPdfFile(parentId, fileName, bytes, { interactive = true } = {}) {
  const baseName = /\.pdf$/i.test(fileName) ? fileName : `${fileName}.pdf`;
  const stem = baseName.slice(0, -4);
  let finalName = baseName;
  for (let attempt = 2; attempt <= 20; attempt++) {
    const existing = await findChildByName(parentId, finalName, "application/pdf", { interactive: false }).catch(() => null);
    if (!existing) break;
    finalName = `${stem} ${attempt}.pdf`;
  }
  const boundary = `pdfstudio_${Date.now().toString(16)}`;
  const metadata = JSON.stringify({
    name: finalName,
    parents: [parentId],
    mimeType: "application/pdf",
  });
  const preamble =
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${metadata}\r\n` +
    `--${boundary}\r\n` +
    `Content-Type: application/pdf\r\n\r\n`;
  const epilogue = `\r\n--${boundary}--`;
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const body = new Blob([preamble, data, epilogue]);
  const url =
    "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,name,parents,modifiedTime";
  const resp = await driveFetch(
    url,
    {
      method: "POST",
      headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
      body,
    },
    { interactive, timeoutMs: TRANSFER_TIMEOUT_MS },
  );
  return resp.json();
}
