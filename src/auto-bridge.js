(() => {
  if (window.__LC6_BRIDGE__ || window.top !== window || !/^https?:$/.test(location.protocol)) return;
  window.__LC6_BRIDGE__ = true;

  const CHANNEL = "__LC6_BRIDGE__";
  let supportsStructuredClone = null;

  function safeSend(msg, cb) {
    try {
      chrome.runtime.sendMessage(msg, (res) => {
        const err = chrome.runtime.lastError;
        if (typeof cb === "function") cb(err ? null : res, err || null);
      });
    } catch (err) {
      if (typeof cb === "function") cb(null, err);
    }
  }

  function toB64(buf) {
    const b = new Uint8Array(buf || 0);
    let s = "";
    for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
    return btoa(s);
  }

  function fromB64(b64) {
    if (!b64) return new ArrayBuffer(0);
    const s = atob(b64);
    const b = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i);
    return b.buffer;
  }

  function extractBuffer(entry) {
    if (!entry) return new ArrayBuffer(0);
    if (entry.bodyBytes instanceof ArrayBuffer) return entry.bodyBytes;
    if (ArrayBuffer.isView(entry.bodyBytes)) {
      return entry.bodyBytes.buffer.slice(
        entry.bodyBytes.byteOffset,
        entry.bodyBytes.byteOffset + entry.bodyBytes.byteLength
      );
    }
    if (typeof entry.bodyB64 === "string" && entry.bodyB64.length > 0) {
      return fromB64(entry.bodyB64);
    }
    return new ArrayBuffer(0);
  }

  function keyBelongsToThisOrigin(rawKey) {
    const key = String(rawKey || "");
    const split = key.indexOf(":");
    if (split <= 0 || key.slice(0, split).toUpperCase() !== "GET") return false;
    const urlPart = key.slice(split + 1).split("|", 1)[0];
    try {
      const u = new URL(urlPart);
      return (u.protocol === "http:" || u.protocol === "https:") && u.origin === location.origin;
    } catch { return false; }
  }

  function entryBelongsToThisOrigin(entry) {
    if (!entry || typeof entry !== "object") return false;
    const method = String(entry.method || "GET").toUpperCase();
    if (method !== "GET") return false;
    try {
      const u = new URL(String(entry.url || ""));
      const key = String(entry.key || "");
      const prefix = `${method}:${u.href}`;
      return u.origin === location.origin && entry.origin === location.origin &&
        key.startsWith(prefix) && (key.length === prefix.length || key[prefix.length] === "|") &&
        entry.buffer instanceof ArrayBuffer && entry.buffer.byteLength <= 8 * 1024 * 1024;
    } catch { return false; }
  }

  function isAllowedPageRequest(action, payload) {
    if (!payload || typeof payload !== "object") return false;
    switch (action) {
      case "GET_CACHE":
      case "TOUCH_CACHE":
      case "DELETE_CACHE":
        return keyBelongsToThisOrigin(payload.key);
      case "PUT_CACHE":
        return entryBelongsToThisOrigin(payload);
      case "INVALIDATE":
        return payload.origin === location.origin && Array.isArray(payload.prefixes) &&
          payload.prefixes.length <= 10 && payload.prefixes.every((p) =>
            typeof p === "string" && p.length <= 2048 && p.startsWith(location.origin)
          );
      case "LOGOUT_PURGE":
        return payload.origin === location.origin;
      case "STATS": {
        const allowed = new Set(["hits", "rescued", "savedBytes", "selfHeals", "autoRecoveries", "chunkHeals", "hangingBlocked", "popupsBlocked", "notModifiedSaves"]);
        return Object.entries(payload).every(([k, v]) => allowed.has(k) && Number.isFinite(Number(v)) && Number(v) >= 0 && Number(v) <= 8 * 1024 * 1024);
      }
      case "HIT_RATIO":
        return typeof payload.hit === "boolean";
      case "SELF_DEBUG_EVENT":
        return ["js_error_burst", "http_403", "http_405"].includes(payload.kind) &&
          typeof payload.detail === "string" && payload.detail.length <= 160 &&
          (!payload.url || (() => { try { return new URL(payload.url).origin === location.origin; } catch { return false; } })());
      default:
        return false;
    }
  }

  function pushProfile() {
    safeSend({ type: "LC6_GET_DOMAIN_PROFILE", hostname: location.hostname }, (p) => {
      if (!p) return;
      if (typeof p.structuredClone === "boolean") supportsStructuredClone = p.structuredClone;
      window.postMessage({ ch: CHANNEL, type: "PROFILE", profile: p }, "*");
    });
  }

  pushProfile();

  window.addEventListener("message", (ev) => {
    if (ev.source !== window || !ev.data || ev.data.ch !== CHANNEL) return;

    if (ev.data.type === "ENGINE_READY") {
      pushProfile();
      return;
    }

    if (ev.data.type !== "REQ") return;
    const { id, action, payload } = ev.data;
    // Window.postMessage is visible to the page itself. Treat every message as
    // untrusted and only bridge a small, same-origin, validated request surface.
    if (!Number.isSafeInteger(id) || !isAllowedPageRequest(action, payload)) return;

    if (action === "GET_CACHE") {
      safeSend({ type: "LC6_CACHE_GET", key: payload.key }, (res) => {
        if (!res || !res.entry) {
          window.postMessage({ ch: CHANNEL, type: "RES", id, payload: null }, "*");
          return;
        }
        const buf = extractBuffer(res.entry);
        window.postMessage(
          {
            ch: CHANNEL,
            type: "RES",
            id,
            payload: { ...res.entry, bodyB64: undefined, bodyBytes: undefined, buffer: buf }
          },
          "*",
          [buf]
        );
      });
      return;
    }

    if (action === "PUT_CACHE") {
      const entryMsg = supportsStructuredClone
        ? { ...payload, buffer: undefined, bodyBytes: new Uint8Array(payload.buffer || 0) }
        : { ...payload, buffer: undefined, bodyB64: toB64(payload.buffer) };
      safeSend({ type: "LC6_CACHE_PUT", entry: entryMsg }, () =>
        window.postMessage({ ch: CHANNEL, type: "RES", id, payload: { ok: true } }, "*")
      );
      return;
    }

    if (action === "TOUCH_CACHE") {
      safeSend({ type: "LC6_CACHE_TOUCH", key: payload.key, headers: payload.headers || null,
        freshUntil: payload.freshUntil, staleWhileRevalidateUntil: payload.staleWhileRevalidateUntil,
        staleIfErrorUntil: payload.staleIfErrorUntil }, () =>
        window.postMessage({ ch: CHANNEL, type: "RES", id, payload: { ok: true } }, "*")
      );
      return;
    }

    if (action === "DELETE_CACHE") {
      safeSend({ type: "LC6_CACHE_DELETE", key: payload.key }, () =>
        window.postMessage({ ch: CHANNEL, type: "RES", id, payload: { ok: true } }, "*")
      );
      return;
    }

    if (action === "INVALIDATE") {
      safeSend({ type: "LC6_CACHE_INVALIDATE", origin: payload.origin, prefixes: payload.prefixes }, () =>
        window.postMessage({ ch: CHANNEL, type: "RES", id, payload: { ok: true } }, "*")
      );
      return;
    }

    if (action === "STATS") {
      safeSend({ type: "LC6_STATS_ADD", delta: payload }, () =>
        window.postMessage({ ch: CHANNEL, type: "RES", id, payload: { ok: true } }, "*")
      );
      return;
    }

    if (action === "LOGOUT_PURGE") {
      safeSend({ type: "LC6_LOGOUT_PURGE", origin: payload.origin, hostname: location.hostname }, () =>
        window.postMessage({ ch: CHANNEL, type: "RES", id, payload: { ok: true } }, "*")
      );
      return;
    }

    if (action === "HIT_RATIO") {
      safeSend({ type: "LC6_HIT_RATIO", hostname: location.hostname, hit: Boolean(payload.hit) }, () =>
        window.postMessage({ ch: CHANNEL, type: "RES", id, payload: { ok: true } }, "*")
      );
      return;
    }

    if (action === "SELF_DEBUG_EVENT") {
      safeSend({ type: "LC6_SELF_DEBUG", hostname: location.hostname, ...payload }, () =>
        window.postMessage({ ch: CHANNEL, type: "RES", id, payload: { ok: true } }, "*")
      );
    }
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === "LC6_PROFILE_SYNC") {
      pushProfile();
      sendResponse({ ok: true });
    } else if (msg?.type === "LC6_PURGE_LOCAL") {
      window.postMessage({ ch: CHANNEL, type: "PURGE" }, "*");
      sendResponse({ ok: true });
    }
  });

})();
