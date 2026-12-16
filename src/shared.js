export const THRESHOLDS = {
  // Tier 1 (Accelerated): engages when site feels slow
  slowTtfbMs: 2000,
  slowLoadMs: 3500,
  slowSubresourceMs: 2200,
  slowSubresourceCount: 2,

  // Tier 2 (Survival): engages on severe congestion or 429/5xx
  severeTtfbMs: 5000,
  severeLoadMs: 8000,

  // Auto-relax back to native after sustained fast loads
  fastTtfbMs: 1200,
  fastStreakToRelax: 5,

  // Self-debugger, hanging 3rd-party & memory relief limits
  maxJsErrorsBeforeHeal: 3,
  maxWaf403BeforeStepDown: 2,
  chunk404WindowMs: 10000,
  chunk404CountToHeal: 2,
  chunk404HealCooldownMs: 60000,
  postRecoveryCooldownMs: 60000,
  hangingThirdPartyMs: 6000,
  hangingThirdPartyStrikes: 2,
  maxHangingBlockedHosts: 20,
  redirectChainHopLimit: 3,
  redirectChainWindowMs: 8000,
  idleTabDiscardMs: 15 * 60 * 1000,
  maxPreconnectOrigins: 3,
  maxBytesPerResponse: 8 * 1024 * 1024,
  maxVaultBytes: 500 * 1024 * 1024
};

export const CONGESTION_CODES = [
  408, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524
];

// Payment, CAPTCHA, WAF, and Auth domains that must NEVER be blocked or mangled
export const SAFELIST_DOMAINS = [
  "challenges.cloudflare.com",
  "turnstile.cloudflare.com",
  "recaptcha.net",
  "hcaptcha.com",
  "awswaf.com",
  "stripe.com",
  "razorpay.com",
  "cashfree.com",
  "paypal.com",
  "payu.in",
  "paytm.in",
  "billdesk.com",
  "ccavenue.com",
  "accounts.google.com",
  "login.microsoftonline.com",
  "appleid.apple.com",
  "auth0.com",
  "okta.com"
];

export const TRACKER_BLOAT_DOMAINS = [
  "google-analytics.com",
  "googletagmanager.com",
  "analytics.google.com",
  "stats.g.doubleclick.net",
  "segment.io",
  "cdn.segment.com",
  "mixpanel.com",
  "amplitude.com",
  "heapanalytics.com",
  "quantserve.com",
  "scorecardresearch.com",
  "mc.yandex.ru",
  "bam.nr-data.net",
  "js-agent.newrelic.com",
  "nr-data.net",
  "hotjar.com",
  "hotjar.io",
  "fullstory.com",
  "clarity.ms",
  "logrocket.com",
  "lr-ingest.io",
  "mouseflow.com",
  "crazyegg.com",
  "inspectlet.com",
  "smartlook.com",
  "browser-intake-datadoghq.com",
  "doubleclick.net",
  "googlesyndication.com",
  "googleadservices.com",
  "taboola.com",
  "outbrain.com",
  "criteo.com",
  "pubmatic.com",
  "rubiconproject.com",
  "openx.net",
  "adnxs.com",
  "casalemedia.com",
  "amazon-adsystem.com",
  "adsrvr.org",
  "bidswitch.net",
  "analytics.tiktok.com",
  "px.ads.linkedin.com",
  "sc-static.net",
  "ct.pinterest.com",
  "static.ads-twitter.com"
];

export const STRIP_QUERY_PARAMS = [
  "_", "_t", "ts", "timestamp", "cb", "cachebust", "cachebuster",
  "nocache", "nonce", "rnd", "rand", "random",
  "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content", "utm_id",
  "fbclid", "gclid", "dclid", "msclkid", "mc_cid", "mc_eid", "yclid", "igshid"
];

export const STRIP_REPLAY_HEADERS = new Set([
  "content-encoding",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "te",
  "trailer",
  "upgrade"
]);


/**
 * Derive a conservative private-cache freshness window from HTTP response headers.
 * Returns null unless the response has a positive explicit freshness lifetime.
 */
export function cacheFreshnessBounds(headers = {}, now = Date.now()) {
  const normalized = Object.fromEntries(Object.entries(headers || {}).map(([k, v]) => [String(k).toLowerCase(), String(v ?? "")]));
  const directives = {};
  for (const part of String(normalized["cache-control"] || "").split(",")) {
    const token = part.trim();
    if (!token) continue;
    const i = token.indexOf("=");
    const name = (i < 0 ? token : token.slice(0, i)).trim().toLowerCase();
    const value = i < 0 ? true : token.slice(i + 1).trim().replace(/^"|"$/g, "");
    directives[name] = value;
  }
  if (directives["no-store"] !== undefined || directives["no-cache"] !== undefined || directives.private !== undefined) return null;

  let lifetimeSeconds = 0;
  if (directives["max-age"] !== undefined) {
    lifetimeSeconds = Number(directives["max-age"]);
  } else {
    const expires = Date.parse(normalized.expires || "");
    const date = Date.parse(normalized.date || "");
    if (Number.isFinite(expires)) lifetimeSeconds = Math.floor((expires - (Number.isFinite(date) ? date : now)) / 1000);
  }
  if (!Number.isFinite(lifetimeSeconds) || lifetimeSeconds <= 0) return null;

  const ageHeader = Math.max(0, Number(normalized.age) || 0);
  const dateMs = Date.parse(normalized.date || "");
  const apparentAge = Number.isFinite(dateMs) ? Math.max(0, (now - dateMs) / 1000) : 0;
  const remainingSeconds = Math.min(86400, Math.max(0, lifetimeSeconds - Math.max(ageHeader, apparentAge)));
  if (remainingSeconds < 1) return null;

  const mustRevalidate = directives["must-revalidate"] !== undefined || directives["proxy-revalidate"] !== undefined;
  const swrSeconds = mustRevalidate ? 0 : Math.min(3600, Math.max(0, Number(directives["stale-while-revalidate"]) || 0));
  const sieSeconds = mustRevalidate ? 0 : Math.min(3600, Math.max(0, Number(directives["stale-if-error"]) || 0));
  return { remainingSeconds, swrSeconds, sieSeconds };
}

export function isHttpUrl(value) {
  try {
    const u = new URL(value);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

export function safeHost(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

export function safeOrigin(url) {
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:" ? u.origin : "";
  } catch {
    return "";
  }
}

export function isValidMatchHost(host) {
  const h = String(host || "").trim().toLowerCase();
  if (!h || h.length > 253 || h.startsWith(".") || h.endsWith(".") || h.includes("..")) return false;
  // Match patterns and DNR domain conditions accept DNS-style hostnames, not
  // ports, URL syntax, wildcards, or bracketed IPv6 literals.
  if (!/^[a-z0-9.-]+$/.test(h)) return false;
  const labels = h.split(".");
  return labels.every((label) =>
    label.length >= 1 && label.length <= 63 &&
    /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)
  );
}

export function rootDomain(host) {
  const h = String(host || "").trim().toLowerCase();
  if (!h) return "";
  const parts = h.split(".").filter(Boolean);
  if (parts.length <= 2) return h;
  return parts.slice(-2).join(".");
}

export function isTrackerHost(host) {
  const h = String(host || "").toLowerCase();
  if (!h) return false;
  return TRACKER_BLOAT_DOMAINS.some((d) => h === d || h.endsWith("." + d));
}

export const POPUNDER_AD_DOMAINS = [
  "popads.net",
  "popcash.net",
  "popmyads.com",
  "propellerads.com",
  "propellerclick.com",
  "monetag.com",
  "alwingulla.com",
  "dolohen.com",
  "hilltopads.net",
  "hilltopads.com",
  "admaven.com",
  "ad-maven.com",
  "adcash.com",
  "acscdn.com",
  "richads.com",
  "richpush.co",
  "galaksion.com",
  "rollerads.com",
  "evadav.com",
  "bidvertiser.com",
  "clickadilla.com",
  "mondiad.com",
  "pushhouse.com",
  "push.house",
  "kadam.net",
  "mybid.io",
  "exoclick.com",
  "juicyads.com",
  "adsterra.com",
  "highperformanceformat.com",
  "topcreativeformat.com",
  "effectivegatecpm.com",
  "clickadu.com",
  "trafficstars.com",
  "trafficjunky.net",
  "trafficjunky.com",
  "trafficforce.com",
  "trafficfactory.biz",
  "eroadvertising.com",
  "plugrush.com",
  "adspyglass.com",
  "pushground.com",
  "onclicka.com",
  "onclickalgo.com",
  "onclickmax.com",
  "twinred.com",
  "realsrv.com",
  "magsrv.com",
  "tsyndicate.com",
  "pemsrv.com",
  "a-ads.com",
  "zeroredirect1.com"
];

export function isPopunderAdHost(host) {
  const h = String(host || "").toLowerCase();
  if (!h) return false;
  return POPUNDER_AD_DOMAINS.some((d) => h === d || h.endsWith("." + d));
}

export function isSafeListedHost(host) {
  const h = String(host || "").toLowerCase();
  if (!h) return false;
  return SAFELIST_DOMAINS.some((d) => h === d || h.endsWith("." + d));
}

export function isCongestionStatus(code) {
  return CONGESTION_CODES.includes(Number(code));
}

export function isCacheableStatus(code) {
  const s = Number(code);
  return s >= 200 && s < 300 && s !== 206;
}

export function isCompressibleMime(contentType = "") {
  const lower = String(contentType).toLowerCase();
  return (
    lower.includes("text/") ||
    lower.includes("json") ||
    lower.includes("javascript") ||
    lower.includes("ecmascript") ||
    lower.includes("xml") ||
    lower.includes("svg") ||
    lower.includes("wasm")
  );
}

export function htmlContainsInteractiveForm(html = "") {
  const sample = String(html || "").slice(0, 200000);
  if (!sample) return false;
  // A GET form can still be a login/search/account form. Avoid persisting any
  // interactive HTML form, password field, or common CSRF-bearing document.
  return /<form\b|<input\b[^>]*\btype\s*=\s*["']?password\b|\bname\s*=\s*["']?(?:_token|csrf_token|csrfmiddlewaretoken|authenticity_token|__viewstate|__requestverificationtoken)\b|<meta\b[^>]*\bname\s*=\s*["']?csrf-token\b/i.test(sample);
}

export function cspBlocksInlineSpeculation(cspHeader = "") {
  const raw = String(cspHeader || "").trim();
  if (!raw) return false;
  const directives = {};
  for (const part of raw.split(";")) {
    const tokens = part.trim().split(/\s+/).filter(Boolean);
    if (!tokens.length) continue;
    const name = tokens[0].toLowerCase();
    directives[name] = tokens.slice(1).map((t) => t.toLowerCase());
  }
  const effective = directives["script-src"] || directives["default-src"];
  if (!effective || !effective.length) return false;
  return !effective.includes("'inline-speculation-rules'") && !effective.includes("'unsafe-inline'");
}

export function updateEmaTtfb(prevEma, sampleMs, alpha = 0.3) {
  const s = Number(sampleMs) || 0;
  if (s <= 0) return Number(prevEma) || 0;
  const prev = Number(prevEma) || 0;
  if (prev <= 0) return Math.round(s);
  return Math.round(prev * (1 - alpha) + s * alpha);
}

export function computeAdaptiveTimeouts(emaTtfbMs, tier = 1, wafSafe = false) {
  const ema = Number(emaTtfbMs) || 0;
  if (ema <= 0) {
    return {
      staleTimeoutMs: tier >= 2 || wafSafe ? 1600 : 2200,
      coldTimeoutMs: 14000
    };
  }
  let stale = Math.round(Math.max(1200, Math.min(4500, ema * 1.4)));
  if (tier >= 2 || wafSafe) stale = Math.min(stale, 1800);
  const cold = Math.round(Math.max(10000, Math.min(28000, ema * 4.5)));
  return { staleTimeoutMs: stale, coldTimeoutMs: cold };
}

/**
 * LFU/LRU hybrid retention score: frequently hit entries stay in vault longer
 * than one-off zero-hit responses. Higher score = keep longer.
 */
export function computeVaultRetentionScore(entry) {
  const hits = Math.max(0, Number(entry?.hitCount) || 0);
  const last = Number(entry?.lastAccessed || entry?.createdAt || 0);
  return last + Math.min(hits, 50) * 12 * 60 * 60 * 1000;
}

/**
 * Parses an HTTP Retry-After header (delta-seconds or HTTP-date) with random jitter.
 * Falls back to jittered exponential backoff when absent or invalid.
 */
export function parseRetryAfterMs(retryAfterHeader, attempt = 0, maxMs = 6000) {
  const jitter = Math.floor(Math.random() * 250);
  if (retryAfterHeader !== null && retryAfterHeader !== undefined && String(retryAfterHeader).trim() !== "") {
    const raw = String(retryAfterHeader).trim();
    const secs = Number(raw);
    if (Number.isFinite(secs) && secs >= 0) {
      return Math.min(Math.round(secs * 1000) + jitter, maxMs);
    }
    const parsedDate = Date.parse(raw);
    if (Number.isFinite(parsedDate)) {
      const delta = parsedDate - Date.now();
      if (delta > 0) return Math.min(delta + jitter, maxMs);
    }
  }
  const base = 700 * Math.pow(2, Math.max(0, Number(attempt) || 0));
  return Math.min(base + jitter, maxMs);
}

export function computeRecoveryDelayMin(attempt = 1) {
  const step = Math.max(1, Number(attempt) || 1);
  if (step <= 1) return 0.5;
  if (step === 2) return 0.75;
  return 1.0;
}

export function shouldDiscardIdleTab(tab, lastActiveTs, now = Date.now(), idleThresholdMs = THRESHOLDS.idleTabDiscardMs) {
  if (!tab || !Number.isInteger(tab.id)) return false;
  if (tab.active || tab.pinned || tab.audible || tab.discarded) return false;
  if (!isHttpUrl(tab.url || "")) return false;
  const lastSeen = Number(lastActiveTs) || 0;
  if (lastSeen <= 0) return false;
  return now - lastSeen >= idleThresholdMs;
}

/**
 * Builds high-priority dynamic allowAllRequests DNR rules (main_frame & sub_frame only)
 * for user-bypassed or auto-bypassed domains so strict banking/gov/WAF portals run 100% natively.
 */
export function buildBypassAllowRules(hosts = [], startId = 8001) {
  const clean = [...new Set((hosts || []).map((h) => String(h || "").trim().toLowerCase()).filter(isValidMatchHost))];
  if (!clean.length) return [];
  return [
    {
      id: startId,
      priority: 1000,
      action: { type: "allowAllRequests" },
      condition: {
        requestDomains: clean,
        resourceTypes: ["main_frame", "sub_frame"]
      }
    }
  ];
}

/**
 * Builds conditional revalidation headers (If-None-Match / If-Modified-Since)
 * for same-origin SWR refreshes so origins can reply with 0-byte 304 Not Modified.
 */
export function buildConditionalHeaders(cachedHeaders = {}, existingHeaders = {}) {
  const out = {};
  const hasKey = (target) =>
    Object.keys(existingHeaders || {}).some((k) => k.toLowerCase() === target);

  const etag = cachedHeaders?.etag || cachedHeaders?.ETag;
  if (etag && !hasKey("if-none-match")) {
    out["If-None-Match"] = String(etag);
  }
  const lastMod = cachedHeaders?.["last-modified"] || cachedHeaders?.["Last-Modified"];
  if (lastMod && !hasKey("if-modified-since")) {
    out["If-Modified-Since"] = String(lastMod);
  }
  return out;
}


/**
 * Detects logout / session-termination URLs so authenticated cache entries are purged immediately.
 */
export function isLogoutUrl(rawUrl = "") {
  try {
    const u = new URL(String(rawUrl || ""));
    return /\/(logout|log-out|signout|sign-out|session\/end|auth\/logout)(\/|$|\?)/i.test(u.pathname);
  } catch {
    return false;
  }
}

/** Paths that commonly mark an authentication/session boundary. */
export function isAuthBoundaryUrl(rawUrl = "") {
  try {
    const u = new URL(String(rawUrl || ""));
    return /\/(login|log-in|signin|sign-in|logout|log-out|signout|sign-out|auth|account|session)(\/|$)/i.test(u.pathname);
  } catch {
    return false;
  }
}

/**
 * Network-aware thresholds using navigator.connection (effectiveType / saveData).
 * Engages acceleration & Tier-2 bandwidth shields earlier on 2g/3g or OS Save-Data.
 */
export function getNetworkAdaptiveThresholds(conn = null) {
  const effective = String(conn?.effectiveType || "").toLowerCase();
  const saveData = Boolean(conn?.saveData);
  if (saveData || effective === "slow-2g" || effective === "2g") {
    return {
      slowTtfbMs: 1100,
      slowLoadMs: 2200,
      severeTtfbMs: 2800,
      severeLoadMs: 5000
    };
  }
  if (effective === "3g") {
    return {
      slowTtfbMs: 1500,
      slowLoadMs: 2800,
      severeTtfbMs: 3800,
      severeLoadMs: 6500
    };
  }
  return {
    slowTtfbMs: THRESHOLDS.slowTtfbMs,
    slowLoadMs: THRESHOLDS.slowLoadMs,
    severeTtfbMs: THRESHOLDS.severeTtfbMs,
    severeLoadMs: THRESHOLDS.severeLoadMs
  };
}

/**
 * Cache-Hit-Ratio Self-Tuning:
 * If a slow domain has >= 20 tracked requests with < 5% cache hit rate and no recent 5xx congestion,
 * step down the page fetch wrapper while keeping Declarative Net Request shields active.
 */
export function shouldBypassLowHitWrapper(domainState, now = Date.now()) {
  if (!domainState) return false;
  const hits = Number(domainState.cacheHits || 0);
  const misses = Number(domainState.cacheMisses || 0);
  const total = hits + misses;
  if (total < 20) return false;
  const recentCongestion = domainState.lastCongestionAt && now - domainState.lastCongestionAt < 10 * 60 * 1000;
  if (recentCongestion || (domainState.tier || 0) >= 2) return false;
  return hits / total < 0.05;
}

export function evaluateDomainTier(currentState, sample, netThresholds = null) {
  const th = netThresholds || THRESHOLDS;
  const st = {
    tier: 0,
    fastStreak: 0,
    slowSubresources: 0,
    wafSafe: false,
    dejankDisabled: false,
    cspBlocksSpeculation: false,
    bypassUntil: 0,
    postRecoveryUntil: 0,
    emaTtfbMs: 0,
    lastTtfbMs: 0,
    lastLoadMs: 0,
    subOrigins: {},
    lastUpdated: Date.now(),
    ...(currentState || {})
  };

  const now = Date.now();
  if (st.bypassUntil > now) {
    return { ...st, tier: 0, lastUpdated: now };
  }

  const status = Number(sample?.status || 0);
  const ttfb = Number(sample?.ttfbMs || 0);
  const loadMs = Number(sample?.loadMs || 0);
  const isNetworkErr = Boolean(sample?.networkError);
  const isSubresource = Boolean(sample?.isSubresource);

  if (ttfb > 0 && !isSubresource) {
    st.lastTtfbMs = Math.round(ttfb);
    if (status >= 200 && status < 400) {
      st.emaTtfbMs = updateEmaTtfb(st.emaTtfbMs, ttfb);
    }
  }
  if (loadMs > 0 && !isSubresource) st.lastLoadMs = Math.round(loadMs);

  if (
    isCongestionStatus(status) ||
    isNetworkErr ||
    (!isSubresource && (ttfb >= th.severeTtfbMs || loadMs >= th.severeLoadMs))
  ) {
    st.tier = 2;
    st.fastStreak = 0;
    if (status === 429 || status === 503 || status === 504) st.wafSafe = true;
    st.lastUpdated = now;
    return st;
  }

  if (isSubresource) {
    if (ttfb >= THRESHOLDS.slowSubresourceMs) {
      st.slowSubresources = (st.slowSubresources || 0) + 1;
      if (st.slowSubresources >= THRESHOLDS.slowSubresourceCount && st.tier < 1) {
        st.tier = 1;
        st.fastStreak = 0;
      }
    }
    st.lastUpdated = now;
    return st;
  }

  if (ttfb >= th.slowTtfbMs || loadMs >= th.slowLoadMs) {
    st.tier = Math.max(st.tier, 1);
    st.fastStreak = 0;
    st.lastUpdated = now;
    return st;
  }

  if (status >= 200 && status < 400 && ttfb > 0 && ttfb <= THRESHOLDS.fastTtfbMs) {
    st.fastStreak = (st.fastStreak || 0) + 1;
    st.slowSubresources = 0;
    if (st.fastStreak >= THRESHOLDS.fastStreakToRelax && st.tier > 0) {
      st.tier = st.tier - 1;
      st.fastStreak = 0;
      if (st.tier === 0) st.wafSafe = false;
    }
  }

  st.lastUpdated = now;
  return st;
}

export function canonicalizeUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return rawUrl;
    parsed.hash = "";
    const stripSet = new Set(STRIP_QUERY_PARAMS);
    const kept = [];
    for (const [k, v] of parsed.searchParams.entries()) {
      if (!stripSet.has(k.toLowerCase())) kept.push([k, v]);
    }
    kept.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
    parsed.search = "";
    for (const [k, v] of kept) parsed.searchParams.append(k, v);
    return parsed.toString();
  } catch {
    return rawUrl;
  }
}

export function formatBytes(bytes = 0) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  const idx = Math.min(Math.floor(Math.log(n) / Math.log(1024)), units.length - 1);
  const val = n / Math.pow(1024, idx);
  return `${val >= 10 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

export function bytesToBase64(uint8Array) {
  const bytes = uint8Array instanceof Uint8Array ? uint8Array : new Uint8Array(uint8Array || 0);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export function base64ToBytes(b64) {
  if (!b64) return new Uint8Array(0);
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * Dual-mode binary payload decoder: supports zero-copy Structured Clone (ArrayBuffer/Uint8Array)
 * on Chrome 148+ and transparent Base64 fallback on Chrome 116-147.
 */
export function extractBinaryPayload(entry) {
  if (!entry) return new ArrayBuffer(0);
  if (entry.bodyBytes instanceof ArrayBuffer) return entry.bodyBytes;
  if (ArrayBuffer.isView(entry.bodyBytes)) {
    return entry.bodyBytes.buffer.slice(
      entry.bodyBytes.byteOffset,
      entry.bodyBytes.byteOffset + entry.bodyBytes.byteLength
    );
  }
  if (typeof entry.bodyB64 === "string" && entry.bodyB64.length > 0) {
    return base64ToBytes(entry.bodyB64).buffer;
  }
  return new ArrayBuffer(0);
}
