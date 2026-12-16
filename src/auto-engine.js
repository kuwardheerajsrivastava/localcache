(() => {
  if (window.__LC690_ENGINE__) return;
  window.__LC690_ENGINE__ = true;

  const CHANNEL = "__LC6_BRIDGE__";
  const nativeFetch = window.fetch.bind(window);
  const nativeSetTimeout = window.setTimeout.bind(window);
  const nativeSendBeacon = navigator.sendBeacon ? navigator.sendBeacon.bind(navigator) : null;

  const yieldMain = () =>
    typeof scheduler !== "undefined" && typeof scheduler.yield === "function"
      ? scheduler.yield().catch(() => {})
      : Promise.resolve();

  const CONGESTED = new Set([408, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524]);
  const STRIP_HDRS = new Set([
    "content-encoding", "content-length", "transfer-encoding",
    "connection", "keep-alive", "te", "trailer", "upgrade"
  ]);

  let profile = {
    enabled: true,
    tier: 1,
    wrapperBypass: false,
    wafSafe: false,
    dejankDisabled: false,
    postRecoveryUntil: 0,
    preconnectOrigins: [],
    maxConcurrent: 6,
    staleTimeoutMs: 2200,
    coldTimeoutMs: 14000,
    maxRetries: 1
  };

  const l1 = new Map();
  const MAX_L1 = 140;
  const inFlight = new Map();
  const bgRevalidating = new Set();
  let activeNet = 0;
  const queue = [];
  const circuit = { fails: 0, openUntil: 0 };

  let jsErrorCount = 0;
  let mediaObserverStarted = false;
  let seq = 0;
  const pending = new Map();
  let syncBus = null;

  // ---------- Cross-Tab Circuit Breaker & Cache-Invalidation Sync ----------

  try {
    if ("BroadcastChannel" in window) {
      syncBus = new BroadcastChannel("__lc6_origin_sync__");
      syncBus.onmessage = (ev) => {
        if (!profile.enabled || !ev.data) return;
        const msg = ev.data;
        if (msg.type === "CIRCUIT_OPEN" && Number(msg.openUntil) > circuit.openUntil) {
          circuit.openUntil = Number(msg.openUntil);
          circuit.fails = Math.max(circuit.fails, 3);
            } else if (msg.type === "CIRCUIT_CLOSE") {
          circuit.fails = 0;
          circuit.openUntil = 0;
        } else if (msg.type === "INVALIDATE_PREFIXES" && Array.isArray(msg.prefixes)) {
          for (const [k, v] of l1.entries()) {
            if (msg.prefixes.some((p) => String(v.url || k).includes(p))) l1.delete(k);
          }
        } else if (msg.type === "PURGE_LOCAL") {
          l1.clear();
        }
      };
    }
  } catch {}

  function broadcastOrigin(msg) {
    if (!syncBus) return;
    try { syncBus.postMessage(msg); } catch {}
  }


  // ---------- Scoped Pop-under Protection ----------

  const POPUNDER_HOSTS = [
    "popads.net", "popcash.net", "popmyads.com", "propellerads.com", "propellerclick.com",
    "monetag.com", "alwingulla.com", "dolohen.com", "hilltopads.net", "hilltopads.com",
    "admaven.com", "ad-maven.com", "adcash.com", "acscdn.com", "richads.com", "richpush.co",
    "galaksion.com", "rollerads.com", "evadav.com", "bidvertiser.com", "clickadilla.com",
    "mondiad.com", "pushhouse.com", "push.house", "kadam.net", "mybid.io", "exoclick.com",
    "juicyads.com", "adsterra.com", "highperformanceformat.com", "topcreativeformat.com",
    "effectivegatecpm.com", "clickadu.com", "trafficstars.com", "trafficjunky.net",
    "trafficforce.com", "eroadvertising.com", "plugrush.com", "adspyglass.com",
    "onclicka.com", "onclickalgo.com", "onclickmax.com", "twinred.com", "realsrv.com",
    "magsrv.com", "tsyndicate.com", "pemsrv.com", "zeroredirect1.com"
  ];
  function isBadPopupUrl(rawUrl) {
    try {
      const u = new URL(String(rawUrl || ""), location.href);
      const h = u.hostname.toLowerCase();
      if (POPUNDER_HOSTS.some((d) => h === d || h.endsWith("." + d))) return true;
      return false;
    } catch { return false; }
  }

  // ---------- Behavioral On-Click, Pop-Under & Clickjacking Guard ----------

  const nativeWindowOpen = window.open ? window.open.bind(window) : null;
  if (nativeWindowOpen) {
    window.open = function (url, target, features) {
      if (profile.enabled && url) {
        const bad = isBadPopupUrl(url);
        // Do not block every script-opened cross-origin window. OAuth, payment
        // providers, and other legitimate flows commonly open asynchronously.
        if (bad) {
          sendBridge("STATS", { popupsBlocked: 1 }, 200);
          return null;
        }
      }
      return nativeWindowOpen(url, target, features);
    };
  }



  // ---------- Bridge to ISOLATED auto-bridge.js ----------

  window.addEventListener("message", (ev) => {
    if (ev.source !== window || !ev.data || ev.data.ch !== CHANNEL) return;
    const m = ev.data;
    if (m.type === "PROFILE") {
      profile = { ...profile, ...m.profile };
      applyPreconnectLinks();
      applyMediaPriorityDemotion();
      return;
    }
    if (m.type === "PURGE") {
      l1.clear();
      broadcastOrigin({ type: "PURGE_LOCAL" });
      return;
    }
    if (m.type === "RES" && pending.has(m.id)) {
      const fn = pending.get(m.id);
      pending.delete(m.id);
      fn(m.payload || null);
    }
  });

  window.postMessage({ ch: CHANNEL, type: "ENGINE_READY" }, "*");

  function sendBridge(action, payload, timeoutMs = 1000, transfer = []) {
    return new Promise((resolve) => {
      const id = ++seq;
      const t = nativeSetTimeout(() => { pending.delete(id); resolve(null); }, timeoutMs);
      pending.set(id, (data) => { clearTimeout(t); resolve(data); });
      window.postMessage({ ch: CHANNEL, type: "REQ", id, action, payload }, "*", transfer);
    });
  }

  // ---------- Automatic Critical Sub-Origin <link rel="preconnect"> ----------

  function applyPreconnectLinks() {
    if (!profile.enabled || !Array.isArray(profile.preconnectOrigins) || !profile.preconnectOrigins.length) return;
    const mount = () => {
      const head = document.head || document.documentElement;
      if (!head) return;
      for (const origin of profile.preconnectOrigins.slice(0, 3)) {
        if (!origin || origin === location.origin) continue;
        if (head.querySelector(`link[data-lc6-preconnect="${origin}"]`)) continue;
        try {
          const link = document.createElement("link");
          link.rel = "preconnect";
          link.href = origin;
          link.crossOrigin = "anonymous";
          link.setAttribute("data-lc6-preconnect", origin);
          head.appendChild(link);
        } catch {}
      }
    };
    if (document.head) mount();
    else document.addEventListener("DOMContentLoaded", mount, { once: true });
  }

  // ---------- Conservative Below-the-Fold Image Hints ----------

  function demoteMediaNode(node) {
    if (!node || node.nodeType !== 1) return;
    const tag = node.tagName;
    if (tag !== "IMG") return;
    if (node.getAttribute("fetchpriority") === "high" || node.getAttribute("loading") === "eager") return;
    try {
      const rect = node.getBoundingClientRect ? node.getBoundingClientRect() : null;
      const belowFold = !rect || rect.top === 0 ? false : rect.top > (window.innerHeight || 800) * 1.2;
      if (belowFold || (!rect && !node.getAttribute("loading"))) {
        if (!node.getAttribute("loading")) node.setAttribute("loading", "lazy");
        if (!node.getAttribute("fetchpriority")) node.setAttribute("fetchpriority", "low");
        if (tag === "IMG" && !node.getAttribute("decoding")) node.setAttribute("decoding", "async");
      }
    } catch {}
  }

  function applyMediaPriorityDemotion() {
    const active = profile.enabled && profile.tier >= 2;
    if (!active) return;

    const scan = () => {
      if (!document.body) return;
      document.body.querySelectorAll("img").forEach(demoteMediaNode);
    };

    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", scan, { once: true });
    } else {
      scan();
    }

    if (!mediaObserverStarted && document.documentElement) {
      mediaObserverStarted = true;
      const obs = new MutationObserver((muts) => {
        if (!profile.enabled || profile.tier < 2) return;
        for (const m of muts) {
          for (const n of m.addedNodes) {
            demoteMediaNode(n);
            if (n.querySelectorAll) n.querySelectorAll("img").forEach(demoteMediaNode);
          }
        }
      });
      obs.observe(document.documentElement, { childList: true, subtree: true });
    }
  }



  // CacheStorage is deliberately not used for extension cache entries: it is
  // shared with page scripts and would allow same-origin cache poisoning.

  // ---------- Silent Self-Debugger ----------

  function reportAnomaly(kind, detail) {
    sendBridge("SELF_DEBUG_EVENT", { kind, detail, url: location.href }, 600);
  }

  window.addEventListener("error", (ev) => {
    if (!profile.enabled) return;
    jsErrorCount += 1;
    if (jsErrorCount === 3) {
      l1.clear();
      profile.dejankDisabled = true;
      reportAnomaly("js_error_burst", String(ev?.message || "Uncaught error").slice(0, 120));
    }
  });

  // ---------- URL Canonicalization, Vary & Bulkhead ----------

  function canonUrl(raw) {
    try {
      const u = new URL(raw, location.href);
      if (u.protocol !== "http:" && u.protocol !== "https:") return raw;
      u.hash = "";
      return u.toString();
    } catch { return raw; }
  }

  const SAFE_VARY_HEADERS = new Set(["accept", "x-requested-with", "rsc", "x-inertia", "hx-request"]);

  function varyKey(headersInput, credentials = "same-origin") {
    const map = {};
    if (headersInput) {
      if (typeof headersInput.forEach === "function") {
        headersInput.forEach((v, k) => { map[k.toLowerCase()] = String(v); });
      } else if (typeof headersInput === "object") {
        for (const [k, v] of Object.entries(headersInput)) if (v != null) map[k.toLowerCase()] = String(v);
      }
    }
    const selected = {};
    for (const name of SAFE_VARY_HEADERS) {
      const value = String(map[name] || "");
      if (value.length > 512) return null;
      if (value) selected[name] = value;
    }
    selected._credentials = String(credentials || "same-origin");
    const serialized = JSON.stringify(selected);
    if (serialized.length > 1800) return null;
    return "|" + encodeURIComponent(serialized);
  }

  function getHeaderValue(headers, name) {
    if (!headers) return "";
    if (typeof headers.get === "function") return headers.get(name) || "";
    const key = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
    return key ? String(headers[key] || "") : "";
  }

  function parseCacheControl(value) {
    const out = {};
    for (const part of String(value || "").split(",")) {
      const token = part.trim();
      if (!token) continue;
      const at = token.indexOf("=");
      const key = (at < 0 ? token : token.slice(0, at)).trim().toLowerCase();
      const val = at < 0 ? true : token.slice(at + 1).trim().replace(/^\"|\"$/g, "");
      out[key] = val;
    }
    return out;
  }

  // The extension cache is deliberately conservative. It stores only same-origin
  // GET responses whose server supplied a positive explicit freshness lifetime.
  function cachePolicy(request, responseHeaders, status, contentType, bodyBuffer, responseUrl) {
    try {
      const requestUrl = new URL(request.url, location.href);
      const finalUrl = new URL(responseUrl || requestUrl.href, location.href);
      if (requestUrl.origin !== location.origin || finalUrl.origin !== requestUrl.origin) return null;
      if (request.method.toUpperCase() !== "GET" || status !== 200) return null;
      if (request.headers?.has?.("authorization")) return null;
      if (!bodyBuffer || bodyBuffer.byteLength < 1 || bodyBuffer.byteLength > 8 * 1024 * 1024) return null;
      const headerEntries = Object.entries(responseHeaders || {});
      const headerBytes = headerEntries.reduce((n, [k, v]) => n + String(k).length + String(v).length, 0);
      if (headerEntries.length > 40 || headerBytes > 8192) return null;
      if (/\/(?:api|login|log-in|signin|sign-in|logout|signout|auth|account|profile|avatar|user|checkout|cart|orders?|payments?|billing|settings|admin|session)(?:\/|$)/i.test(requestUrl.pathname)) return null;
      const cc = parseCacheControl(getHeaderValue(responseHeaders, "cache-control"));
      if (cc["no-store"] !== undefined || cc["no-cache"] !== undefined || cc.private !== undefined) return null;
      if (/attachment/i.test(getHeaderValue(responseHeaders, "content-disposition"))) return null;
      const vary = getHeaderValue(responseHeaders, "vary").split(",").map((v) => v.trim().toLowerCase()).filter(Boolean);
      if (vary.includes("*") || vary.some((v) => !SAFE_VARY_HEADERS.has(v))) return null;

      let maxAge;
      if (cc["max-age"] !== undefined) {
        maxAge = Number(cc["max-age"]);
        if (!Number.isFinite(maxAge) || maxAge <= 0) return null;
      } else {
        const expires = Date.parse(getHeaderValue(responseHeaders, "expires"));
        const date = Date.parse(getHeaderValue(responseHeaders, "date")) || Date.now();
        maxAge = Number.isFinite(expires) ? Math.floor((expires - date) / 1000) : 0;
      }
      const ageHeader = Math.max(0, Number(getHeaderValue(responseHeaders, "age")) || 0);
      const dateValue = Date.parse(getHeaderValue(responseHeaders, "date"));
      const apparentAge = Number.isFinite(dateValue) ? Math.max(0, (Date.now() - dateValue) / 1000) : 0;
      const currentAge = Math.max(ageHeader, apparentAge);
      maxAge = Math.min(86400, Math.max(0, maxAge - currentAge));
      if (maxAge < 1) return null;

      const mime = String(contentType || getHeaderValue(responseHeaders, "content-type")).toLowerCase();
      const staticAsset = /^(?:text\/css|text\/javascript|application\/javascript|application\/x-javascript|image\/|font\/|application\/font-)/i.test(mime);
      if (!staticAsset && cc.public === undefined) return null;
      if (mime.includes("text/html") || mime.includes("application/xhtml")) {
        let sample = "";
        try { sample = new TextDecoder().decode(bodyBuffer.slice(0, Math.min(bodyBuffer.byteLength, 200000))); } catch {}
        if (/<form\b|<input\b[^>]*\btype\s*=\s*[\"']?password\b|\bname\s*=\s*[\"']?(?:_token|csrf_token|csrfmiddlewaretoken|authenticity_token|__viewstate|__requestverificationtoken)\b|<meta\b[^>]*\bname\s*=\s*[\"']?csrf-token\b/i.test(sample)) return null;
      }
      const mustRevalidate = cc["must-revalidate"] !== undefined || cc["proxy-revalidate"] !== undefined;
      const swr = mustRevalidate ? 0 : Math.min(3600, Math.max(0, Number(cc["stale-while-revalidate"]) || 0));
      const sie = mustRevalidate ? 0 : Math.min(3600, Math.max(0, Number(cc["stale-if-error"]) || 0));
      const freshUntil = Date.now() + maxAge * 1000;
      return {
        freshUntil,
        staleWhileRevalidateUntil: freshUntil + swr * 1000,
        staleIfErrorUntil: freshUntil + sie * 1000
      };
    } catch { return null; }
  }


  function runBulkhead(fn) {
    const inRecoveryCooldown = Number(profile.postRecoveryUntil || 0) > Date.now();
    const cap = profile.wafSafe || profile.tier >= 2 || inRecoveryCooldown ? 2 : (profile.maxConcurrent || 6);
    return new Promise((resolve, reject) => {
      const go = () => {
        activeNet += 1;
        Promise.resolve().then(fn).then(resolve, reject).finally(() => {
          activeNet = Math.max(0, activeNet - 1);
          if (queue.length) queue.shift()();
        });
      };
      if (activeNet < cap) go();
      else queue.push(go);
    });
  }

  function putL1(k, entry) {
    if (l1.has(k)) l1.delete(k);
    l1.set(k, entry);
    if (l1.size > MAX_L1) l1.delete(l1.keys().next().value);
  }

  async function getAnyTier(k) {
    if (l1.has(k)) return l1.get(k);
    const hit2 = await sendBridge("GET_CACHE", { key: k }, 300);
    if (hit2 && hit2.buffer) { putL1(k, hit2); return hit2; }
    return null;
  }

  function toResponse(cached) {
    const h = new Headers();
    for (const [k, v] of Object.entries(cached.headers || {})) {
      if (!STRIP_HDRS.has(k.toLowerCase()) && !k.startsWith(":")) {
        try { h.set(k, String(v)); } catch {}
      }
    }
    const st = cached.status || 200;
    return new Response(st === 204 || st === 205 || st === 304 ? null : cached.buffer.slice(0), {
      status: st,
      headers: h
    });
  }

  async function saveAllTiers(k, url, method, res, request) {
    try {
      if (!request) return;
      if (res.type === "opaque" || res.type === "opaqueredirect" || res.redirected) {
        deleteCacheKey(k);
        return;
      }
      const clone = res.clone();
      const buffer = await clone.arrayBuffer();
      if (buffer.byteLength > 8 * 1024 * 1024) {
        deleteCacheKey(k);
        return;
      }
      const headers = {};
      clone.headers.forEach((v, hk) => {
        if (!STRIP_HDRS.has(hk.toLowerCase())) headers[hk.toLowerCase()] = v;
      });
      const policy = cachePolicy(request, headers, clone.status, headers["content-type"], buffer, clone.url || url);
      if (!policy) {
        deleteCacheKey(k);
        return;
      }
      await yieldMain();
      const entry = {
        key: k, url, origin: new URL(url).origin, method,
        status: clone.status, headers, buffer, ...policy
      };
      putL1(k, entry);
      const copy = buffer.slice(0);
      sendBridge("PUT_CACHE", { ...entry, buffer: copy }, 2000, [copy]);
    } catch {}
  }

  function parseRetryAfterMs(res, attempt) {
    const jitter = Math.floor(Math.random() * 250);
    const raw = res && res.headers ? res.headers.get("retry-after") : null;
    if (raw) {
      const secs = Number(raw.trim());
      if (Number.isFinite(secs) && secs >= 0) return Math.min(Math.round(secs * 1000) + jitter, 6000);
      const dt = Date.parse(raw);
      if (Number.isFinite(dt) && dt > Date.now()) return Math.min(dt - Date.now() + jitter, 6000);
    }
    return Math.min(700 * Math.pow(2, attempt) + jitter, 6000);
  }

  function buildConditionalRequest(baseReq, cached) {
    try {
      const targetOrigin = new URL(baseReq.url, location.href).origin;
      // Only attach conditional validators on same-origin requests to avoid CORS preflights
      if (targetOrigin !== location.origin || !cached || !cached.headers || baseReq.cache === "no-store" || baseReq.cache === "reload") {
        return baseReq.clone();
      }
      const etag = cached.headers["etag"];
      const lastMod = cached.headers["last-modified"];
      if (!etag && !lastMod) return baseReq.clone();
      const hdrs = new Headers(baseReq.headers);
      let modified = false;
      if (etag && !hdrs.has("if-none-match")) {
        hdrs.set("if-none-match", etag);
        modified = true;
      }
      if (lastMod && !hdrs.has("if-modified-since")) {
        hdrs.set("if-modified-since", lastMod);
        modified = true;
      }
      return modified ? new Request(baseReq.clone(), { headers: hdrs }) : baseReq.clone();
    } catch {
      return baseReq.clone();
    }
  }

  function fetchTimed(req, timeoutMs) {
    const ctrl = new AbortController();
    if (req.signal) {
      if (req.signal.aborted) ctrl.abort();
      else req.signal.addEventListener("abort", () => ctrl.abort(), { once: true });
    }
    const t = nativeSetTimeout(() => ctrl.abort(new DOMException("Timeout", "TimeoutError")), timeoutMs);
    return nativeFetch(new Request(req, { signal: ctrl.signal })).finally(() => clearTimeout(t));
  }

  function invalidateByUrl(rawUrl) {
    try {
      const u = new URL(rawUrl, location.href);
      const base = `${u.origin}${u.pathname}`.replace(/\/+$/, "") || u.origin;
      const segs = u.pathname.split("/").filter(Boolean);
      const prefixes = [base];
      if (segs.length >= 2) prefixes.push(`${u.origin}/${segs.slice(0, -1).join("/")}`);
      for (const [k, v] of l1.entries()) {
        if (prefixes.some((p) => String(v.url || k).includes(p))) l1.delete(k);
      }
      broadcastOrigin({ type: "INVALIDATE_PREFIXES", prefixes });
      sendBridge("INVALIDATE", { origin: u.origin, prefixes }, 600);
    } catch {}
  }

  function deleteCacheKey(key) {
    l1.delete(key);
    sendBridge("DELETE_CACHE", { key }, 600);
  }

  // ---------- Patch window.fetch ----------

  const LOGOUT_PATH_RE = /\/(logout|log-out|signout|sign-out|session\/end|auth\/logout)(\/|$|\?)/i;

  if (nativeSendBeacon) {
    navigator.sendBeacon = (url, data) => {
      try {
        const beaconUrl = new URL(String(url || ""), location.href);
        if (beaconUrl.origin === location.origin && LOGOUT_PATH_RE.test(beaconUrl.pathname)) triggerLogoutPurge();
      } catch {}
      return nativeSendBeacon(url, data);
    };
  }

  function triggerLogoutPurge() {
    l1.clear();
    broadcastOrigin({ type: "PURGE_LOCAL" });
    sendBridge("LOGOUT_PURGE", { origin: location.origin }, 600);
  }

  window.fetch = function (input, init) {
    if (!profile.enabled || !input) return nativeFetch(input, init);
    const method = ((init && init.method) || (input instanceof Request ? input.method : "GET")).toUpperCase();
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (!urlStr || !/^https?:|^\/|^\./i.test(urlStr)) return nativeFetch(input, init);

    try {
      const parsed = new URL(urlStr, location.href);
      if (parsed.origin === location.origin && LOGOUT_PATH_RE.test(parsed.pathname)) {
        triggerLogoutPurge();
        return nativeFetch(input, init);
      }
    } catch {}

    if (profile.wrapperBypass) return nativeFetch(input, init);

    if (method !== "GET") {
      return nativeFetch(input, init).then((res) => {
        if (res && res.ok) invalidateByUrl(urlStr);
        else if (res && res.status === 405) reportAnomaly("http_405", urlStr);
        else if (res && res.status === 403) reportAnomaly("http_403", urlStr);
        return res;
      });
    }

    return (async () => {
      let baseReq;
      try {
        baseReq = init ? new Request(input, init) : (input instanceof Request ? input : new Request(input));
      } catch {
        return nativeFetch(input, init);
      }
      if (baseReq.mode === "navigate" || baseReq.cache !== "default") return nativeFetch(input, init);
      let target;
      try { target = new URL(baseReq.url); } catch { return nativeFetch(input, init); }
      if (target.origin !== location.origin || baseReq.headers.has("authorization")) return nativeFetch(input, init);
      if (/\b(?:no-store|no-cache|max-age\s*=\s*0)\b/i.test(baseReq.headers.get("cache-control") || "") ||
          /\bno-cache\b/i.test(baseReq.headers.get("pragma") || "") ||
          baseReq.headers.has("if-none-match") || baseReq.headers.has("if-modified-since") ||
          baseReq.headers.has("range") || baseReq.headers.has("if-range")) return nativeFetch(input, init);
      const cUrl = canonUrl(baseReq.url);
      const requestVaryKey = varyKey(baseReq.headers, baseReq.credentials);
      if (requestVaryKey === null || cUrl.length > 2048) return nativeFetch(input, init);
      const key = `${method}:${cUrl}${requestVaryKey}`;
      if (key.length > 4096) return nativeFetch(input, init);
      let cached = await getAnyTier(key);
      const now = Date.now();
      const cachedFresh = Boolean(cached && Number(cached.freshUntil) > now);
      const staleFallback = Boolean(cached && !cachedFresh && Number(cached.staleIfErrorUntil) > now) ? cached : null;
      const cachedSWR = Boolean(cached && Number(cached.staleWhileRevalidateUntil) > now);

      if (cached && !cachedFresh && !cachedSWR && !staleFallback) {
        deleteCacheKey(key);
        cached = null;
      }

      if (cached && circuit.openUntil > now && Number(cached.staleIfErrorUntil) > now) {
        sendBridge("STATS", { hits: 1, rescued: 1, savedBytes: cached.buffer.byteLength }, 200);
        return toResponse(cached);
      }

      if (cached && (cachedFresh || cachedSWR)) {
        sendBridge("STATS", { hits: 1, savedBytes: cached.buffer.byteLength }, 200);
        sendBridge("HIT_RATIO", { hit: true }, 200);
        if (!cachedFresh && !bgRevalidating.has(key) && !inFlight.has(key)) {
          bgRevalidating.add(key);
          runBulkhead(() => fetchTimed(buildConditionalRequest(baseReq, cached), profile.staleTimeoutMs || 2200))
            .then(async (r) => {
              if (r.status === 304) {
                if (circuit.openUntil > 0) broadcastOrigin({ type: "CIRCUIT_CLOSE" });
                circuit.fails = 0;
                circuit.openUntil = 0;
                const updatedHdrs = {};
                for (const hk of ["etag", "last-modified", "cache-control", "date", "age", "expires", "vary", "content-disposition"]) {
                  const val = r.headers.get(hk);
                  if (val !== null) updatedHdrs[hk] = val;
                }
              const mergedHeaders = { ...(cached.headers || {}), ...updatedHdrs };
              const policy = cachePolicy(baseReq, mergedHeaders, 200, mergedHeaders["content-type"], cached.buffer, cached.url);
              if (!policy) {
                deleteCacheKey(key);
                return;
              }
              const refreshed = { ...cached, headers: mergedHeaders, ...policy };
                putL1(key, refreshed);
              sendBridge("TOUCH_CACHE", { key, headers: updatedHdrs, ...policy }, 600);
                sendBridge("STATS", { notModifiedSaves: 1 }, 200);
              } else if (r.ok && r.status !== 206) {
                if (circuit.openUntil > 0) broadcastOrigin({ type: "CIRCUIT_CLOSE" });
                circuit.fails = 0;
                circuit.openUntil = 0;
                await saveAllTiers(key, cUrl, method, r, baseReq);
              } else if (CONGESTED.has(r.status)) {
                if (Number(cached.staleIfErrorUntil || 0) <= Date.now()) deleteCacheKey(key);
                circuit.fails += 1;
                if (circuit.fails >= 3) {
                  circuit.openUntil = Date.now() + 30000;
                  broadcastOrigin({ type: "CIRCUIT_OPEN", openUntil: circuit.openUntil });
                            }
              } else {
                deleteCacheKey(key);
                if (r.status === 405 || r.status === 403) reportAnomaly(`http_${r.status}`, cUrl);
              }
            })
            .catch(() => {
              circuit.fails += 1;
              if (circuit.fails >= 3) {
                circuit.openUntil = Date.now() + 30000;
                broadcastOrigin({ type: "CIRCUIT_OPEN", openUntil: circuit.openUntil });
                        }
            })
            .finally(() => bgRevalidating.delete(key));
        }
        return toResponse(cached);
      }

      if (inFlight.has(key)) {
        try {
          const shared = await inFlight.get(key);
          if (staleFallback && shared && CONGESTED.has(shared.status)) {
            sendBridge("STATS", { hits: 1, rescued: 1, savedBytes: staleFallback.buffer.byteLength }, 200);
            return toResponse(staleFallback);
          }
          if (shared && typeof shared.clone === "function") return shared.clone();
        } catch (err) {
          if (staleFallback) {
            sendBridge("STATS", { hits: 1, rescued: 1, savedBytes: staleFallback.buffer.byteLength }, 200);
            return toResponse(staleFallback);
          }
          throw err;
        }
      }

      sendBridge("HIT_RATIO", { hit: false }, 200);
      const task = (async () => {
        const maxRetries = profile.wafSafe ? 0 : (profile.maxRetries || 1);
        let lastRes = null;
        let lastErr = null;
        for (let i = 0; i <= maxRetries; i++) {
          try {
            const res = await runBulkhead(() =>
              fetchTimed(baseReq.clone(), profile.coldTimeoutMs || 14000)
            );
            if (res.ok && res.status !== 206) {
              if (circuit.openUntil > 0) broadcastOrigin({ type: "CIRCUIT_CLOSE" });
              circuit.fails = 0;
              circuit.openUntil = 0;
              await saveAllTiers(key, cUrl, method, res, baseReq);
              return res;
            }
            if (res.status === 206 || !CONGESTED.has(res.status)) deleteCacheKey(key);
            if (res.status === 405 || res.status === 403) reportAnomaly(`http_${res.status}`, cUrl);
            if (!CONGESTED.has(res.status)) return res;
            lastRes = res;
            if (i < maxRetries) await new Promise((r) => nativeSetTimeout(r, parseRetryAfterMs(lastRes, i)));
          } catch (err) {
            lastErr = err;
            if (i < maxRetries) await new Promise((r) => nativeSetTimeout(r, parseRetryAfterMs(null, i)));
          }
        }
        circuit.fails += 1;
        if (circuit.fails >= 3) {
          circuit.openUntil = Date.now() + 30000;
          broadcastOrigin({ type: "CIRCUIT_OPEN", openUntil: circuit.openUntil });
            }
        if (lastRes) return lastRes;
        throw lastErr;
      })().finally(() => inFlight.delete(key));

      inFlight.set(key, task);
      try {
        const out = await task;
        if (staleFallback && out && CONGESTED.has(out.status)) {
          sendBridge("STATS", { hits: 1, rescued: 1, savedBytes: staleFallback.buffer.byteLength }, 200);
          return toResponse(staleFallback);
        }
        return typeof out.clone === "function" ? out.clone() : out;
      } catch (err) {
        if (staleFallback) {
          sendBridge("STATS", { hits: 1, rescued: 1, savedBytes: staleFallback.buffer.byteLength }, 200);
          return toResponse(staleFallback);
        }
        throw err;
      }
    })();
  };

  // XMLHttpRequest is intentionally left native for full browser event semantics.
})();
