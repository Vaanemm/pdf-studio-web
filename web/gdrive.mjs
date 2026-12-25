/**
 * Google Drive REST API v3 + Google Identity Services (OAuth 2.0 implicit token client).
 * Zero backend required — works straight from a static GitHub Pages / Cloudflare Pages / Vercel app.
 */

const CLIENT_ID_KEY = "ps_gdrive_client_id";
const TOKEN_KEY = "ps_gdrive_token";
const SCOPE = "https://www.googleapis.com/auth/drive";
const GIS_SRC = "https://accounts.google.com/gsi/client";

let gisLoading = null;

export function getClientId() {
  try {
    return localStorage.getItem(CLIENT_ID_KEY)?.trim() || "";
  } catch {
    return "";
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
    const raw = sessionStorage.getItem(TOKEN_KEY);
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
    sessionStorage.setItem(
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
    sessionStorage.removeItem(TOKEN_KEY);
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
    const client = globalThis.google.accounts.oauth2.initTokenClient({
      client_id: clientId,
      scope: SCOPE,
      callback: (resp) => {
        if (resp?.error) {
          reject(new Error(resp.error_description || resp.error));
          return;
        }
        storeToken(resp.access_token, Number(resp.expires_in) || 3500);
        resolve(resp.access_token);
      },
      error_callback: (err) => {
        reject(new Error(err?.message || "Google sign-in cancelled."));
      },
    });
    client.requestAccessToken({ prompt: interactive ? "" : "none" });
  });
}

export async function ensureToken({ interactive = false } = {}) {
  return readToken() || signIn({ interactive });
}

async function driveFetch(url, options = {}, { interactive = false } = {}) {
  const token = await ensureToken({ interactive });
  const headers = new Headers(options.headers || {});
  headers.set("Authorization", `Bearer ${token}`);
  const resp = await fetch(url, { ...options, headers });
  if (resp.status === 401) {
    signOut();
    if (!interactive) {
      throw new Error("Google Drive session expired. Tap Save or Workspaces to sign in again.");
    }
    const fresh = await signIn({ interactive: true });
    headers.set("Authorization", `Bearer ${fresh}`);
    const retry = await fetch(url, { ...options, headers });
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

export async function listPdfsRecursive(rootFolderId, maxResults = 500) {
  const results = [];
  const queue = [{ id: rootFolderId, prefix: "" }];
  while (queue.length && results.length < maxResults) {
    const { id, prefix } = queue.shift();
    const q = `trashed = false and '${id}' in parents and (mimeType = 'application/pdf' or mimeType = 'application/vnd.google-apps.folder')`;
    const url = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name,mimeType,modifiedTime)&orderBy=name&pageSize=200&includeItemsFromAllDrives=true&supportsAllDrives=true`;
    const resp = await driveFetch(url, {}, { interactive: false });
    const json = await resp.json();
    for (const file of json.files ?? []) {
      const relPath = prefix ? `${prefix}/${file.name}` : file.name;
      if (file.mimeType === "application/vnd.google-apps.folder") {
        queue.push({ id: file.id, prefix: relPath });
      } else {
        results.push({
          id: file.id,
          path: `gdrive:${file.id}`,
          name: file.name,
          relPath,
          modifiedTime: file.modifiedTime,
        });
        if (results.length >= maxResults) {
          break;
        }
      }
    }
  }
  results.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return results;
}

export async function downloadFile(fileId) {
  const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`;
  const resp = await driveFetch(url, {}, { interactive: true });
  return new Uint8Array(await resp.arrayBuffer());
}

export async function uploadFile(fileId, bytes) {
  const url = `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(fileId)}?uploadType=media&supportsAllDrives=true`;
  await driveFetch(
    url,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/pdf" },
      body: bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes),
    },
    { interactive: false },
  );
}
