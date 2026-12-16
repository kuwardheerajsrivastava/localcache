import { isCompressibleMime, computeVaultRetentionScore } from "./shared.js";

const DB_NAME = "localcache-db";
const DB_VERSION = 6;
const STORE_RESPONSES = "responses";
const STORE_BODIES = "response_bodies";
const STORE_STATS = "stats";

let dbPromise = null;

export function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (event) => {
      const db = req.result;
      // v7.0 silently persisted arbitrary form text. Remove that object store
      // during the schema upgrade so old drafts are not left behind.
      if (db.objectStoreNames.contains("drafts")) db.deleteObjectStore("drafts");
      if (!db.objectStoreNames.contains("pages")) {
        const s = db.createObjectStore("pages", { keyPath: "id" });
        s.createIndex("savedAt", "savedAt");
        s.createIndex("host", "host");
      }
      if (!db.objectStoreNames.contains(STORE_RESPONSES)) {
        const r = db.createObjectStore(STORE_RESPONSES, { keyPath: "key" });
        r.createIndex("origin", "origin", { unique: false });
        r.createIndex("lastAccessed", "lastAccessed", { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_BODIES)) {
        db.createObjectStore(STORE_BODIES, { keyPath: "key" });
      }
      if (!db.objectStoreNames.contains(STORE_STATS)) {
        db.createObjectStore(STORE_STATS, { keyPath: "id" });
      }
      // Pre-7.0.2 entries predate independent service-worker freshness
      // validation. Clear them once so the stricter policy is applied cleanly.
      if (event.oldVersion > 0 && event.oldVersion < 6) {
        if (db.objectStoreNames.contains(STORE_RESPONSES)) req.transaction.objectStore(STORE_RESPONSES).clear();
        if (db.objectStoreNames.contains(STORE_BODIES)) req.transaction.objectStore(STORE_BODIES).clear();
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onclose = () => { dbPromise = null; };
      db.onversionchange = () => { db.close(); dbPromise = null; };
      resolve(db);
    };
    req.onerror = () => { dbPromise = null; reject(req.error); };
  });
  return dbPromise;
}

async function gzipBuffer(buf) {
  if (typeof CompressionStream === "undefined" || typeof DecompressionStream === "undefined") return { buffer: buf, compressed: false };
  const stream = new Blob([buf]).stream().pipeThrough(new CompressionStream("gzip"));
  const out = await new Response(stream).arrayBuffer();
  return out.byteLength < buf.byteLength * 0.92
    ? { buffer: out, compressed: true }
    : { buffer: buf, compressed: false };
}

async function gunzipBuffer(buf, compressed) {
  if (!compressed || typeof DecompressionStream === "undefined") return buf;
  const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Response(stream).arrayBuffer();
}

export async function putResponse({
  key, url, origin, method = "GET", status = 200, statusText = "OK",
  headers = {}, bodyBuffer, freshUntil = 0,
  staleWhileRevalidateUntil = 0, staleIfErrorUntil = 0
}) {
  const db = await openDB();
  const now = Date.now();
  const safeFreshUntil = Number(freshUntil);
  const safeSwrUntil = Number(staleWhileRevalidateUntil) || 0;
  const safeSieUntil = Number(staleIfErrorUntil) || 0;
  if (!Number.isFinite(safeFreshUntil) || safeFreshUntil <= now || safeFreshUntil > now + 86400000 ||
      ![safeSwrUntil, safeSieUntil].every((t) => t === 0 || (Number.isFinite(t) && t >= safeFreshUntil && t <= safeFreshUntil + 3600000))) {
    throw new Error("Invalid cache freshness metadata");
  }
  const contentType = headers["content-type"] || headers["Content-Type"] || "";
  const rawBytes = bodyBuffer ? bodyBuffer.byteLength : 0;
  let storedBuffer = bodyBuffer || new ArrayBuffer(0);
  let compressed = false;

  if (rawBytes > 1024 && isCompressibleMime(contentType)) {
    try {
      const res = await gzipBuffer(storedBuffer);
      storedBuffer = res.buffer;
      compressed = res.compressed;
    } catch {}
  }

  const meta = {
    key, url, origin, method, status, statusText, headers, contentType,
    rawBytes, storedBytes: storedBuffer.byteLength, compressed,
    hitCount: 0,
    createdAt: now, lastAccessed: now,
    freshUntil: safeFreshUntil,
    staleWhileRevalidateUntil: safeSwrUntil,
    staleIfErrorUntil: safeSieUntil,
    staleUntil: Math.max(
      safeFreshUntil,
      safeSwrUntil,
      safeSieUntil
    )
  };

  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_RESPONSES, STORE_BODIES], "readwrite");
    tx.objectStore(STORE_RESPONSES).put(meta);
    tx.objectStore(STORE_BODIES).put({ key, buffer: storedBuffer });
    tx.oncomplete = () => resolve(meta);
    tx.onerror = () => reject(tx.error);
  });
}

export async function getResponse(key) {
  const db = await openDB();
  const meta = await new Promise((resolve, reject) => {
    const req = db.transaction(STORE_RESPONSES, "readonly").objectStore(STORE_RESPONSES).get(key);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
  if (!meta) return null;

  const bodyRec = await new Promise((resolve, reject) => {
    const req = db.transaction(STORE_BODIES, "readonly").objectStore(STORE_BODIES).get(key);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
  if (!bodyRec) return null;

  const bodyBuffer = await gunzipBuffer(bodyRec.buffer, meta.compressed);
  try {
    const tx = db.transaction(STORE_RESPONSES, "readwrite");
    tx.onerror = () => {};
    meta.lastAccessed = Date.now();
    meta.hitCount = (meta.hitCount || 0) + 1;
    tx.objectStore(STORE_RESPONSES).put(meta);
  } catch {}
  return { meta, bodyBuffer };
}

export async function touchResponse(key, { freshUntil = 0, staleWhileRevalidateUntil = 0, staleIfErrorUntil = 0, headers = null } = {}) {
  const db = await openDB();
  const now = Date.now();
  const safeFreshUntil = Number(freshUntil);
  const safeSwrUntil = Number(staleWhileRevalidateUntil) || 0;
  const safeSieUntil = Number(staleIfErrorUntil) || 0;
  if (!Number.isFinite(safeFreshUntil) || safeFreshUntil <= now || safeFreshUntil > now + 86400000 ||
      ![safeSwrUntil, safeSieUntil].every((t) => t === 0 || (Number.isFinite(t) && t >= safeFreshUntil && t <= safeFreshUntil + 3600000))) {
    throw new Error("Invalid cache freshness metadata");
  }
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_RESPONSES, "readwrite");
    const store = tx.objectStore(STORE_RESPONSES);
    const req = store.get(key);
    req.onsuccess = () => {
      const meta = req.result;
      if (!meta) { resolve(false); return; }
      const now = Date.now();
      meta.lastAccessed = now;
      meta.freshUntil = safeFreshUntil;
      meta.staleWhileRevalidateUntil = safeSwrUntil;
      meta.staleIfErrorUntil = safeSieUntil;
      meta.staleUntil = Math.max(meta.freshUntil, meta.staleWhileRevalidateUntil, meta.staleIfErrorUntil);
      if (headers && typeof headers === "object") {
        meta.headers = { ...(meta.headers || {}), ...headers };
      }
      store.put(meta);
    };
    req.onerror = () => reject(req.error);
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error("Aborted"));
  });
}

export async function deleteResponse(key) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_RESPONSES, STORE_BODIES], "readwrite");
    tx.objectStore(STORE_RESPONSES).delete(key);
    tx.objectStore(STORE_BODIES).delete(key);
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error);
  });
}

export async function listResponsesByOrigin(origin) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_RESPONSES, "readonly");
    const store = tx.objectStore(STORE_RESPONSES);
    const req = origin ? store.index("origin").getAll(origin) : store.getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

export async function invalidateResponsesByPrefixes(origin, prefixes = []) {
  if (!prefixes.length) return 0;
  const items = await listResponsesByOrigin(origin);
  const hits = items.filter((e) => prefixes.some((p) => String(e.url || "").startsWith(p)));
  if (!hits.length) return 0;
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_RESPONSES, STORE_BODIES], "readwrite");
    const rStore = tx.objectStore(STORE_RESPONSES);
    const bStore = tx.objectStore(STORE_BODIES);
    for (const h of hits) { rStore.delete(h.key); bStore.delete(h.key); }
    tx.oncomplete = () => resolve(hits.length);
    tx.onerror = () => reject(tx.error);
  });
}

export async function purgeOriginCache(origin) {
  const items = await listResponsesByOrigin(origin);
  if (!items.length) return 0;
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_RESPONSES, STORE_BODIES], "readwrite");
    const rStore = tx.objectStore(STORE_RESPONSES);
    const bStore = tx.objectStore(STORE_BODIES);
    for (const item of items) { rStore.delete(item.key); bStore.delete(item.key); }
    tx.oncomplete = () => resolve(items.length);
    tx.onerror = () => reject(tx.error);
  });
}

/**
 * LFU/LRU Hybrid Auto-Compaction:
 * 1. Always drops expired entries (staleUntil < now).
 * 2. Drops zero-hit entries older than 7 days to keep IndexedDB lean.
 * 3. If still over maxBytes, evicts lowest computeVaultRetentionScore() first.
 */
export async function enforceQuotaAndExpiry(maxBytes) {
  const items = await listResponsesByOrigin("");
  const now = Date.now();
  const sevenDaysMs = 7 * 86400000;
  let total = 0;
  const keep = [];
  const toDrop = [];

  for (const it of items) {
    const expired = it.staleUntil && it.staleUntil < now;
    const coldZeroHit = (it.hitCount || 0) === 0 && now - (it.createdAt || 0) > sevenDaysMs;
    if (expired || coldZeroHit) {
      toDrop.push(it.key);
    } else {
      keep.push(it);
      total += it.storedBytes || 0;
    }
  }

  if (total > maxBytes) {
    keep.sort((a, b) => computeVaultRetentionScore(a) - computeVaultRetentionScore(b));
    for (const it of keep) {
      if (total <= maxBytes * 0.85) break;
      toDrop.push(it.key);
      total -= it.storedBytes || 0;
    }
  }

  if (!toDrop.length) return 0;
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_RESPONSES, STORE_BODIES], "readwrite");
    const rStore = tx.objectStore(STORE_RESPONSES);
    const bStore = tx.objectStore(STORE_BODIES);
    for (const k of toDrop) { rStore.delete(k); bStore.delete(k); }
    tx.oncomplete = () => resolve(toDrop.length);
    tx.onerror = () => reject(tx.error);
  });
}

// ---------- Local Usage Counters (never transmitted) ----------

const EMPTY_STATS = {
  id: "global",
  hits: 0,
  rescued: 0,
  selfHeals: 0,
  autoRecoveries: 0,
  savedBytes: 0,
  discardedTabs: 0,
  chunkHeals: 0,
  hangingBlocked: 0,
  popupsBlocked: 0,
  notModifiedSaves: 0
};

export async function recordStats(delta = {}) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_STATS, "readwrite");
    const store = tx.objectStore(STORE_STATS);
    const req = store.get("global");
    req.onsuccess = () => {
      const cur = req.result || { ...EMPTY_STATS };
      const next = {
        ...cur,
        hits: (cur.hits || 0) + (delta.hits || 0),
        rescued: (cur.rescued || 0) + (delta.rescued || 0),
        selfHeals: (cur.selfHeals || 0) + (delta.selfHeals || 0),
        autoRecoveries: (cur.autoRecoveries || 0) + (delta.autoRecoveries || 0),
        savedBytes: (cur.savedBytes || 0) + (delta.savedBytes || 0),
        discardedTabs: (cur.discardedTabs || 0) + (delta.discardedTabs || 0),
        chunkHeals: (cur.chunkHeals || 0) + (delta.chunkHeals || 0),
        hangingBlocked: (cur.hangingBlocked || 0) + (delta.hangingBlocked || 0),
        popupsBlocked: (cur.popupsBlocked || 0) + (delta.popupsBlocked || 0),
        notModifiedSaves: (cur.notModifiedSaves || 0) + (delta.notModifiedSaves || 0)
      };
      store.put(next);
      tx.oncomplete = () => resolve(next);
    };
    req.onerror = () => reject(req.error);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error("Aborted"));
  });
}

export async function getStats() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const req = db.transaction(STORE_STATS, "readonly").objectStore(STORE_STATS).get("global");
    req.onsuccess = () => resolve(req.result || { ...EMPTY_STATS });
    req.onerror = () => reject(req.error);
  });
}
