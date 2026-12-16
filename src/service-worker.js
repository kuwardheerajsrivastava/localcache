import {
  THRESHOLDS,
  cacheFreshnessBounds,
  parseRetryAfterMs,
  isHttpUrl,
  safeHost,
  safeOrigin,
  isValidMatchHost,
  rootDomain,
  isTrackerHost,
  isSafeListedHost,
  isPopunderAdHost,
  isLogoutUrl,
  isAuthBoundaryUrl,
  getNetworkAdaptiveThresholds,
  shouldBypassLowHitWrapper,
  isCongestionStatus,
  htmlContainsInteractiveForm,
  computeAdaptiveTimeouts,
  computeRecoveryDelayMin,
  buildBypassAllowRules,
  evaluateDomainTier,
  bytesToBase64,
  extractBinaryPayload
} from "./shared.js";
import {
  putResponse,
  getResponse,
  deleteResponse,
  touchResponse,
  invalidateResponsesByPrefixes,
  purgeOriginCache,
  enforceQuotaAndExpiry,
  recordStats,
  getStats
} from "./db.js";

const requestStarts = new Map();
const mainMethods = new Map();
const tabMainHosts = new Map();
const chunk404Tracker = new Map();

// Serialized queues prevent concurrent read-modify-write & DNR race conditions
let stateChain = Promise.resolve();
let syncChain = Promise.resolve();

// In-memory hot state mirror (backed by chrome.storage.session + debounced flush to chrome.storage.local)
let hotState = null;
let flushTimer = null;
let dirtyLocal = false;

const CHROME_MAJOR = (() => {
  const m = navigator.userAgent.match(/Chrome\/(\d+)/);
  return m ? Number(m[1]) : 0;
})();
const USE_STRUCTURED_CLONE = CHROME_MAJOR >= 148;

const STATIC_RULESET_IDS = [
  "ruleset_ads_trackers",
  "ruleset_query_clean"
];

// ---------- Session Storage Helpers ----------

async function getSessionMap(key) {
  try {
    const data = await chrome.storage.session.get(key);
    return data[key] || {};
  } catch {
    return {};
  }
}

async function setSessionMap(key, val) {
  try {
    await chrome.storage.session.set({ [key]: val });
  } catch {}
}

async function touchTabActivity(tabId) {
  if (!Number.isInteger(tabId) || tabId < 0) return;
  const map = await getSessionMap("lc6_tab_active");
  map[String(tabId)] = Date.now();
  await setSessionMap("lc6_tab_active", map);
}

// ---------- In-Memory + chrome.storage.session Hot State Manager ----------

function normalizeState(raw) {
  return {
    enabled: raw?.enabled !== false,
    domains: raw?.domains && typeof raw.domains === "object" ? raw.domains : {},
    userBypassedHosts: Array.isArray(raw?.userBypassedHosts) ? raw.userBypassedHosts : [],
    debugLog: Array.isArray(raw?.debugLog) ? raw.debugLog : []
  };
}

async function loadState() {
  if (hotState) return hotState;
  try {
    const sess = await chrome.storage.session.get(["lc6_state_hot", "lc6_state_dirty"]);
    if (sess && sess.lc6_state_hot) {
      hotState = normalizeState(sess.lc6_state_hot);
      if (sess.lc6_state_dirty) scheduleDiskFlush();
      return hotState;
    }
  } catch {}
  const local = await chrome.storage.local.get(["enabled", "domains", "userBypassedHosts", "debugLog"]);
  hotState = normalizeState(local);
  try {
    await chrome.storage.session.set({ lc6_state_hot: hotState, lc6_state_dirty: false });
  } catch {}
  return hotState;
}

async function flushStateToDisk() {
  clearTimeout(flushTimer);
  flushTimer = null;
  if (!hotState || !dirtyLocal) return;
  dirtyLocal = false;
  await chrome.storage.local.set({
    enabled: hotState.enabled,
    domains: hotState.domains,
    userBypassedHosts: hotState.userBypassedHosts,
    debugLog: hotState.debugLog
  });
  try {
    await chrome.storage.session.set({ lc6_state_dirty: false });
  } catch {}
}

function scheduleDiskFlush() {
  dirtyLocal = true;
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushStateToDisk().catch(() => {});
  }, 3000);
}

function mutateState(mutator, { flushNow = false } = {}) {
  const job = stateChain.then(async () => {
    const st = await loadState();
    const result = await mutator(st);
    hotState = st;
    try {
      await chrome.storage.session.set({ lc6_state_hot: st, lc6_state_dirty: !flushNow });
    } catch {}
    if (flushNow) {
      dirtyLocal = true;
      await flushStateToDisk();
    } else {
      scheduleDiskFlush();
    }
    return { st, result };
  });
  stateChain = job.catch(() => {});
  return job;
}

function logSelfDebug(host, action, detail) {
  return mutateState((st) => {
    st.debugLog = [
      { at: Date.now(), host, action, detail: String(detail || "").slice(0, 140) },
      ...st.debugLog
    ].slice(0, 60);
  });
}

function pruneRequestStarts(now = Date.now()) {
  if (requestStarts.size <= 400) return;
  for (const [id, rec] of requestStarts.entries()) {
    if (now - rec.ts > 60000) requestStarts.delete(id);
  }
}

function isHostBypassed(st, host) {
  if (!host) return false;
  const h = host.toLowerCase();
  if ((st.userBypassedHosts || []).includes(h)) return true;
  const d = st.domains?.[h];
  return Boolean(d && d.bypassUntil > Date.now());
}

function senderPageOrigin(sender) {
  if (!sender?.tab || !isHttpUrl(sender.url || "")) return "";
  return safeOrigin(sender.url);
}

function cacheKeyBelongsToOrigin(key, origin) {
  const raw = String(key || "");
  const sep = raw.indexOf(":");
  if (!origin || sep <= 0 || raw.length > 4096 || raw.slice(0, sep).toUpperCase() !== "GET") return false;
  try {
    const urlPart = raw.slice(sep + 1).split("|", 1)[0];
    return new URL(urlPart).origin === origin;
  } catch { return false; }
}

function validPageCacheEntry(entry, pageOrigin) {
  if (!entry || typeof entry !== "object" || !pageOrigin) return false;
  const method = String(entry.method || "GET").toUpperCase();
  if (method !== "GET" || Number(entry.status) !== 200) return false;
  try {
    const url = new URL(String(entry.url || ""));
    const prefix = `${method}:${url.href}`;
    const key = String(entry.key || "");
    const body = extractBinaryPayload(entry);
    const bytes = body.byteLength;
    const now = Date.now();
    const freshUntil = Number(entry.freshUntil);
    const swrUntil = Number(entry.staleWhileRevalidateUntil || 0);
    const sieUntil = Number(entry.staleIfErrorUntil || 0);
    const headerEntries = Object.entries(entry.headers || {});
    const headerBytes = headerEntries.reduce((n, [k, v]) => n + String(k).length + String(v).length, 0);
    const headers = Object.fromEntries(headerEntries.map(([k, v]) => [String(k).toLowerCase(), String(v)]));
    const policy = cacheFreshnessBounds(headers, now);
    if (!policy) return false;
    const isHtml = /(?:text\/html|application\/xhtml)/i.test(headers["content-type"] || "");
    const mime = String(headers["content-type"] || "").toLowerCase();
    // Keep both extension-managed cache tiers aligned: never persist responses
    // from authentication, account, commerce, session, or API paths.
    if (/\/(?:api|login|log-in|signin|sign-in|logout|signout|auth|account|profile|avatar|user|checkout|cart|orders?|payments?|billing|settings|admin|session)(?:\/|$)/i.test(url.pathname)) return false;
    const staticAsset = /^(?:text\/css|text\/javascript|application\/javascript|application\/x-javascript|image\/|font\/|application\/font-)/i.test(mime);
    if (!staticAsset && !/\bpublic\b/i.test(headers["cache-control"] || "")) return false;
    const htmlSample = isHtml ? new TextDecoder().decode(body.slice(0, 200000)) : "";
    const vary = (headers.vary || "").split(",").map((v) => v.trim().toLowerCase()).filter(Boolean);
    const safeVary = new Set(["accept", "x-requested-with", "rsc", "x-inertia", "hx-request"]);
    const expectedFreshUntil = now + policy.remainingSeconds * 1000;
    return url.origin === pageOrigin && entry.origin === pageOrigin &&
      url.href.length <= 2048 && key.length <= 4096 &&
      key.startsWith(prefix) && (key.length === prefix.length || key[prefix.length] === "|") &&
      Number.isFinite(freshUntil) && freshUntil > now && freshUntil <= expectedFreshUntil + 5000 &&
      [swrUntil, sieUntil].every((t) => t === 0 || Number.isFinite(t)) &&
      swrUntil <= freshUntil + policy.swrSeconds * 1000 + 2000 &&
      sieUntil <= freshUntil + policy.sieSeconds * 1000 + 2000 &&
      headerEntries.length <= 40 && headerBytes <= 8192 &&
      !vary.includes("*") && vary.every((v) => safeVary.has(v)) &&
      !/attachment/i.test(headers["content-disposition"] || "") &&
      !(isHtml && htmlContainsInteractiveForm(htmlSample)) &&
      bytes > 0 && bytes <= THRESHOLDS.maxBytesPerResponse;
  } catch { return false; }
}

async function resolveTabMainHost(tabId) {
  if (!Number.isInteger(tabId) || tabId < 0) return null;
  const cached = tabMainHosts.get(tabId);
  if (cached) return cached;
  try {
    const tab = await chrome.tabs.get(tabId);
    const url = tab?.url || tab?.pendingUrl || "";
    if (!isHttpUrl(url)) return null;
    const host = safeHost(url);
    const origin = safeOrigin(url);
    if (!host) return null;
    if (tabMainHosts.size > 300) tabMainHosts.clear();
    const info = { host, origin };
    tabMainHosts.set(tabId, info);
    return info;
  } catch {
    return null;
  }
}

// ---------- Serialized Dynamic Script + Static/Dynamic/Session DNR Sync ----------

function syncAutonomousRules(enabled, domains, userBypassedHosts = []) {
  const job = syncChain.then(() => _runSyncAutonomousRules(enabled, domains, userBypassedHosts));
  syncChain = job.catch(() => {});
  return job;
}

async function _runSyncAutonomousRules(enabled, domains, userBypassedHosts = []) {
  const now = Date.now();
  const bypassSet = new Set((userBypassedHosts || []).map((h) => String(h).toLowerCase()).filter(isValidMatchHost));
  for (const [h, d] of Object.entries(domains || {})) {
    if (d && d.bypassUntil > now && isValidMatchHost(h)) bypassSet.add(h.toLowerCase());
  }

  const activeHosts = enabled
    ? Object.entries(domains || {})
        .filter(([h, d]) => d && d.tier >= 1 && !bypassSet.has(h.toLowerCase()) && isValidMatchHost(h))
        .map(([h]) => h.toLowerCase())
    : [];

  // 1. Toggle global static DNR rulesets + verify activation (with single retry pass)
  try {
    await chrome.declarativeNetRequest.updateEnabledRulesets({
      enableRulesetIds: enabled ? STATIC_RULESET_IDS : [],
      disableRulesetIds: enabled ? [] : STATIC_RULESET_IDS
    });
    if (enabled && typeof chrome.declarativeNetRequest.getEnabledRulesets === "function") {
      const activeIds = await chrome.declarativeNetRequest.getEnabledRulesets();
      const missing = STATIC_RULESET_IDS.filter((id) => !activeIds.includes(id));
      if (missing.length > 0) {
        await chrome.declarativeNetRequest.updateEnabledRulesets({
          enableRulesetIds: missing,
          disableRulesetIds: []
        });
      }
    }
  } catch (err) {
    console.warn("LC6 static ruleset toggle:", err);
  }

  // 2. Register lean top-frame-only scripts + pre-paint ad-collapse CSS ONLY on active slow/congested non-bypassed domains
  try {
    const existing = await chrome.scripting.getRegisteredContentScripts({
      ids: ["lc6-main", "lc6-bridge", "lc6-css"]
    });
    if (existing.length > 0) {
      await chrome.scripting.unregisterContentScripts({ ids: existing.map((s) => s.id) });
    }
    if (activeHosts.length > 0) {
      const matches = activeHosts.map((h) => `*://${h}/*`);
      const toRegister = [
        {
          id: "lc6-main",
          matches,
          js: ["src/auto-engine.js"],
          runAt: "document_start",
          world: "MAIN",
          allFrames: false,
          persistAcrossSessions: true
        },
        {
          id: "lc6-bridge",
          matches,
          js: ["src/auto-bridge.js"],
          runAt: "document_start",
          world: "ISOLATED",
          allFrames: false,
          persistAcrossSessions: true
        }
      ];
      const cssHosts = activeHosts.filter((h) => !domains?.[h]?.dejankDisabled);
      if (cssHosts.length > 0) {
        toRegister.push({
          id: "lc6-css",
          matches: cssHosts.map((h) => `*://${h}/*`),
          css: ["src/ad-collapse.css"],
          runAt: "document_start",
          allFrames: false,
          persistAcrossSessions: true
        });
      }
      await chrome.scripting.registerContentScripts(toRegister);
    }
  } catch (err) {
    console.warn("LC6 script sync:", err);
  }

  // 3. Dynamic DNR allowAllRequests Bypass Rules (id: 8001, priority: 1000, main_frame & sub_frame)
  try {
    const existingDynamic = await chrome.declarativeNetRequest.getDynamicRules();
    const removeRuleIds = existingDynamic.map((r) => r.id);
    const addRules = enabled ? buildBypassAllowRules([...bypassSet], 8001) : [];
    await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds, addRules });
  } catch (err) {
    console.warn("LC6 dynamic bypass sync:", err);
  }

  // 4. Ephemeral DNR Session Rules (cleared on browser restart).
  // Only a site-specific repeated-hang rule is used here. LocalCache does not
  // rewrite server cache headers, change DPR/Save-Data, or block fonts/media.
  try {
    const existingSession = await chrome.declarativeNetRequest.getSessionRules();
    const removeRuleIds = existingSession.map((r) => r.id);
    const addRules = [];
    const hangingMap = await getSessionMap("lc6_hanging_hosts");
    const blockedPairs = enabled
      ? Object.entries(hangingMap)
          .map(([key, at]) => ({ parts: key.split("|"), at: Number(at) || 0 }))
          .filter((x) => x.parts.length === 2 && isValidMatchHost(x.parts[0]) && isValidMatchHost(x.parts[1]) && now - x.at < 30 * 60 * 1000)
          .slice(0, THRESHOLDS.maxHangingBlockedHosts)
      : [];
    blockedPairs.forEach(({ parts: [pageHost, subHost] }, index) => {
      addRules.push({
        id: 7100 + index,
        priority: 26,
        action: { type: "block" },
        condition: {
          requestDomains: [subHost],
          initiatorDomains: [pageHost],
          domainType: "thirdParty",
          resourceTypes: ["image", "media", "font", "ping"]
        }
      });
    });
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds, addRules });
  } catch (err) {
    console.warn("LC6 DNR session sync:", err);
  }

}

async function updateTabBadge(tabId, domainState, bypassed = false) {
  if (!Number.isInteger(tabId) || tabId < 0) return;
  try {
    if (bypassed) {
      await chrome.action.setBadgeText({ tabId, text: "OFF" });
      await chrome.action.setBadgeBackgroundColor({ tabId, color: "#64748b" });
      return;
    }
    const tier = domainState?.tier || 0;
    if (tier >= 2) {
      await chrome.action.setBadgeText({ tabId, text: "S2" });
      await chrome.action.setBadgeBackgroundColor({ tabId, color: "#d97706" });
    } else if (tier === 1) {
      await chrome.action.setBadgeText({ tabId, text: "S1" });
      await chrome.action.setBadgeBackgroundColor({ tabId, color: "#0284c7" });
    } else {
      await chrome.action.setBadgeText({ tabId, text: "" });
    }
  } catch {}
}

async function refreshOpenTabProfiles(state, targetHost = "", { ensureScripts = false, purge = false } = {}) {
  try {
    const tabs = await chrome.tabs.query({});
    for (const tab of tabs) {
      if (!Number.isInteger(tab.id) || !isHttpUrl(tab.url || "")) continue;
      const host = safeHost(tab.url);
      if (!host || (targetHost && host !== targetHost)) continue;
      const domain = state.domains[host] || { tier: 0 };
      const active = state.enabled && domain.tier >= 1 && !isHostBypassed(state, host);

      if (ensureScripts && active) {
        await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["src/auto-engine.js"], world: "MAIN" }).catch(() => {});
        await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["src/auto-bridge.js"], world: "ISOLATED" }).catch(() => {});
        if (!domain.dejankDisabled) {
          await chrome.scripting.insertCSS({ target: { tabId: tab.id }, files: ["src/ad-collapse.css"] }).catch(() => {});
        }
      } else if (!active || isHostBypassed(state, host)) {
        await chrome.scripting.removeCSS({ target: { tabId: tab.id }, files: ["src/ad-collapse.css"] }).catch(() => {});
      }

      if (purge) chrome.tabs.sendMessage(tab.id, { type: "LC6_PURGE_LOCAL" }).catch(() => {});
      chrome.tabs.sendMessage(tab.id, { type: "LC6_PROFILE_SYNC" }).catch(() => {});
      updateTabBadge(tab.id, domain, isHostBypassed(state, host));
    }
  } catch {}
}

function recordCriticalSubOrigin(pageHost, subOrigin, subHost) {
  if (!pageHost || !subOrigin || !subHost || subHost === pageHost || isTrackerHost(subHost)) return Promise.resolve();
  return mutateState((st) => {
    const d = st.domains[pageHost];
    if (!d || (d.tier || 0) < 1) return;
    const map = d.subOrigins || {};
    map[subOrigin] = (map[subOrigin] || 0) + 1;
    d.subOrigins = Object.fromEntries(Object.entries(map).sort((a, b) => b[1] - a[1]).slice(0, 8));
    st.domains[pageHost] = d;
  });
}

function getTopPreconnectOrigins(domainState) {
  const map = domainState?.subOrigins || {};
  return Object.entries(map)
    .filter(([, count]) => count >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, THRESHOLDS.maxPreconnectOrigins)
    .map(([origin]) => origin);
}

// Session-backed hanging 3rd-party strike tracker (survives SW sleep)
async function recordHangingThirdParty(pageHost, subHost, reason) {
  if (!pageHost || !subHost || subHost === pageHost || isSafeListedHost(subHost)) return;
  const pRoot = rootDomain(pageHost);
  const sRoot = rootDomain(subHost);
  if (pRoot === sRoot) return;

  const strikesMap = await getSessionMap("lc6_hanging_strikes");
  if (Object.keys(strikesMap).length > 200) {
    for (const k of Object.keys(strikesMap)) delete strikesMap[k];
  }
  const pairKey = `${pageHost}|${subHost}`;
  const strikes = (Number(strikesMap[pairKey]) || 0) + 1;
  strikesMap[pairKey] = strikes;
  await setSessionMap("lc6_hanging_strikes", strikesMap);
  if (strikes < THRESHOLDS.hangingThirdPartyStrikes) return;

  const hangingMap = await getSessionMap("lc6_hanging_hosts");
  if (hangingMap[pairKey]) return;
  hangingMap[pairKey] = Date.now();
  await setSessionMap("lc6_hanging_hosts", hangingMap);

  const st = await loadState();
  await syncAutonomousRules(st.enabled, st.domains, st.userBypassedHosts);
  await recordStats({ hangingBlocked: 1, selfHeals: 1 });
  await logSelfDebug(pageHost, "SHED HANGING 3P", `Blocked ${subHost} for this site only (${reason})`);
}

async function updateDomainSample(host, tabId, sample) {
  if (!host) return;
  const { st, result } = await mutateState((state) => {
    if (!state.enabled || isHostBypassed(state, host)) return null;
    const prev = state.domains[host] || { tier: 0 };
    const netTh = getNetworkAdaptiveThresholds(typeof navigator !== "undefined" ? navigator.connection : null);
    const next = evaluateDomainTier(prev, sample, netTh);
    if (sample.isCongestion) next.lastCongestionAt = Date.now();
    state.domains[host] = next;
    return { prevTier: prev.tier || 0, next };
  });

  if (!result) return;
  const { prevTier, next } = result;

  const mainInfo = sample.isSubresource ? await resolveTabMainHost(tabId) : null;
  const isMainTab = !sample.isSubresource || mainInfo?.host === host;

  if (next.tier !== prevTier) {
    await syncAutonomousRules(st.enabled, st.domains, st.userBypassedHosts);
    await logSelfDebug(
      host,
      next.tier > prevTier ? `ESCALATE -> Tier ${next.tier}` : `RELAX -> Tier ${next.tier}`,
      `TTFB ${next.lastTtfbMs}ms (EMA ${next.emaTtfbMs}ms) · Status ${sample.status || "NET"}`
    );

    if (isMainTab && prevTier === 0 && next.tier >= 1 && Number.isInteger(tabId) && tabId >= 0) {
      chrome.scripting.executeScript({ target: { tabId }, files: ["src/auto-engine.js"], world: "MAIN" }).catch(() => {});
      chrome.scripting.executeScript({ target: { tabId }, files: ["src/auto-bridge.js"], world: "ISOLATED" }).catch(() => {});
      if (!next.dejankDisabled) {
        chrome.scripting.insertCSS({ target: { tabId }, files: ["src/ad-collapse.css"] }).catch(() => {});
      }
    }
  }
  if (isMainTab && Number.isInteger(tabId) && tabId >= 0) {
    updateTabBadge(tabId, next, false);
    chrome.tabs.sendMessage(tabId, { type: "LC6_PROFILE_SYNC" }).catch(() => {});
  }
}

// ---------- Sleep-Proof 504 Auto-Recovery ----------

async function cancelBgRecovery(tabId) {
  const key = String(tabId);
  const map = await getSessionMap("lc6_recoveries");
  if (map[key]) {
    delete map[key];
    await setSessionMap("lc6_recoveries", map);
  }
  await chrome.alarms.clear(`lc6-recover-${tabId}`).catch(() => {});
}

async function scheduleBgRecovery(tabId, url, host, statusCode, attempt = 1, customDelayMin = null) {
  if (!Number.isInteger(tabId) || tabId < 0 || !isHttpUrl(url)) return;
  if (attempt > 10) {
    await cancelBgRecovery(tabId);
    return;
  }
  const map = await getSessionMap("lc6_recoveries");
  map[String(tabId)] = { tabId, url, host, statusCode, attempt, scheduledAt: Date.now() };
  await setSessionMap("lc6_recoveries", map);

  const baseMin = computeRecoveryDelayMin(attempt);
  const delayInMinutes = customDelayMin && customDelayMin >= 0.5 ? Math.min(customDelayMin, 3.0) : baseMin;
  await chrome.alarms.create(`lc6-recover-${tabId}`, { delayInMinutes });
  if (attempt === 1) {
    await logSelfDebug(host, "BG-RECOVERY-ARMED", `Sleep-proof probe for HTTP ${statusCode} (every 30–60s)`);
  }
}

async function preWarmRecoveredUrl(url) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(url, {
      method: "GET",
      cache: "no-store",
      credentials: "include",
      redirect: "follow",
      headers: { Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" },
      signal: ctrl.signal
    });
    if (!res.ok) { try { await res.body?.cancel(); } catch {} return false; }
    const finalUrl = res.url || url;
    if (new URL(finalUrl).origin !== new URL(url).origin) { try { await res.body?.cancel(); } catch {} return false; }
    // This is only a recovery health probe. Do not persist authenticated page
    // bodies here; persistent writes must pass the same explicit cache policy
    // and request-key construction as the page fetch engine.
    try { await res.body?.cancel(); } catch {}
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(t);
  }
}

async function handleRecoveryAlarm(tabId) {
  const stateNow = await loadState();
  if (!stateNow.enabled) {
    await cancelBgRecovery(tabId);
    return;
  }
  const map = await getSessionMap("lc6_recoveries");
  const job = map[String(tabId)];
  if (!job) return;

  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || (tab.url !== job.url && tab.pendingUrl !== job.url)) {
    await cancelBgRecovery(tabId);
    return;
  }

  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(job.url, {
      method: "HEAD",
      cache: "no-store",
      credentials: "include",
      redirect: "manual",
      signal: ctrl.signal
    });
    const xCache = (res.headers.get("x-cache") || "").toLowerCase();
    if ((res.type === "opaqueredirect" || (res.status >= 200 && res.status < 400)) && !xCache.includes("error from cloudfront")) {
      await cancelBgRecovery(tabId);
      await preWarmRecoveredUrl(job.url);
      await mutateState((st) => {
        if (st.domains[job.host]) {
          st.domains[job.host].postRecoveryUntil = Date.now() + THRESHOLDS.postRecoveryCooldownMs;
        }
      });
      await recordStats({ autoRecoveries: 1 });
      await logSelfDebug(job.host, "AUTO-RECOVERED", `HTTP ${job.statusCode} -> ${res.status || "3xx"} (pre-warmed & reloaded)`);
      await chrome.tabs.reload(tabId).catch(() => {});
      return;
    }
    const retryAfter = res.headers.get("retry-after");
    if (retryAfter) {
      const raMs = parseRetryAfterMs(retryAfter, job.attempt || 1, 180000);
      await scheduleBgRecovery(tabId, job.url, job.host, res.status, (job.attempt || 1) + 1, Math.max(0.5, raMs / 60000));
      return;
    }
  } catch {
  } finally {
    clearTimeout(t);
  }

  await scheduleBgRecovery(tabId, job.url, job.host, job.statusCode, (job.attempt || 1) + 1);
}

// ---------- Stale-Chunk 404 Self-Healing ----------

async function handlePotentialChunk404(tabId, host, url) {
  if (!host || tabId < 0) return;
  const st = await loadState();
  const dom = st.domains[host];
  if (!st.enabled || isHostBypassed(st, host) || !dom || (dom.tier || 0) < 1) return;

  const now = Date.now();
  const key = `${tabId}:${host}`;
  let rec = chunk404Tracker.get(key);
  if (!rec) {
    rec = { urls: new Set(), firstAt: now, lastHealedAt: 0 };
    chunk404Tracker.set(key, rec);
  }
  if (now - rec.lastHealedAt < THRESHOLDS.chunk404HealCooldownMs) return;
  if (now - rec.firstAt > THRESHOLDS.chunk404WindowMs) {
    rec.urls.clear();
    rec.firstAt = now;
  }
  rec.urls.add(url);

  if (rec.urls.size >= THRESHOLDS.chunk404CountToHeal) {
    rec.urls.clear();
    rec.lastHealedAt = now;
    await purgeOriginCache(`https://${host}`);
    await purgeOriginCache(`http://${host}`);
    chrome.tabs.sendMessage(tabId, { type: "LC6_PURGE_LOCAL" }).catch(() => {});
    await recordStats({ selfHeals: 1, chunkHeals: 1 });
    await logSelfDebug(host, "SELF-HEAL (CHUNK 404)", "Purged extension cache after repeated asset 404s; page left untouched");
    // A forced tab reload can discard unsaved form state. Purge extension-owned
    // cache only; let the user decide whether to reload the affected page.
  }
}

// ---------- Passive Sensors ----------

chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (details.tabId < 0 || !isHttpUrl(details.url)) return;
    pruneRequestStarts();
    const method = String(details.method || "GET").toUpperCase();
    const isMain = details.type === "main_frame";
    const host = safeHost(details.url);
    const origin = safeOrigin(details.url);
    const authBoundary = isAuthBoundaryUrl(details.url);
    const isWrite = method !== "GET" && method !== "HEAD";
    const knownMain = tabMainHosts.get(details.tabId);
    // Do not let a third-party payment/API POST purge an unrelated origin's
    // cache. Writes purge only their known page origin; auth transitions also
    // purge the destination and the page the tab is leaving.
    const samePageWrite = isWrite && (knownMain ? knownMain.origin === origin : isMain);
    if (authBoundary || samePageWrite) {
      const originsToPurge = new Set();
      if (knownMain?.origin) originsToPurge.add(knownMain.origin);
      else if (origin) originsToPurge.add(origin);
      if (authBoundary && origin) originsToPurge.add(origin);
      for (const targetOrigin of originsToPurge) purgeOriginCache(targetOrigin).catch(() => {});
      chrome.tabs.sendMessage(details.tabId, { type: "LC6_PURGE_LOCAL" }).catch(() => {});
      if (authBoundary) logSelfDebug(host, "AUTH-PURGE", "Cleared cached session data at an auth boundary").catch(() => {});
    }
    if (isMain) {
      mainMethods.set(details.tabId, method);
      tabMainHosts.set(details.tabId, { host, origin });
      cancelBgRecovery(details.tabId).catch(() => {});
    }
    if (isMain || details.type === "xmlhttprequest" || details.type === "script" || details.type === "stylesheet" || details.type === "font" || details.type === "sub_frame") {
      requestStarts.set(details.requestId, {
        ts: details.timeStamp || Date.now(),
        tabId: details.tabId,
        host,
        origin,
        isMain,
        type: details.type,
        method
      });
    }
  },
  { urls: ["http://*/*", "https://*/*"] }
);

chrome.webRequest.onResponseStarted.addListener(
  (details) => {
    const start = requestStarts.get(details.requestId);
    if (!start) return;
    const ttfbMs = Math.max(0, (details.timeStamp || Date.now()) - start.ts);
    start.ttfbMs = ttfbMs;

    if (start.isMain) {
      const congested = isCongestionStatus(details.statusCode);
      updateDomainSample(start.host, start.tabId, {
        status: details.statusCode,
        ttfbMs,
        isSubresource: false,
        isCongestion: congested
      }).catch(() => {});

      if (congested && start.method === "GET") {
        scheduleBgRecovery(start.tabId, details.url, start.host, details.statusCode, 1).catch(() => {});
      }
    } else {
      resolveTabMainHost(start.tabId).then((mainInfo) => {
        if (mainInfo && start.origin && start.origin !== mainInfo.origin) {
          recordCriticalSubOrigin(mainInfo.host, start.origin, start.host).catch(() => {});
          if (ttfbMs >= THRESHOLDS.hangingThirdPartyMs) {
            recordHangingThirdParty(mainInfo.host, start.host, `${Math.round(ttfbMs)}ms stall`).catch(() => {});
          }
        }
      }).catch(() => {});
      if (ttfbMs >= THRESHOLDS.slowSubresourceMs || isCongestionStatus(details.statusCode)) {
        updateDomainSample(start.host, start.tabId, {
          status: details.statusCode,
          ttfbMs,
          isSubresource: true,
          isCongestion: isCongestionStatus(details.statusCode)
        }).catch(() => {});
      }
    }
  },
  { urls: ["http://*/*", "https://*/*"] }
);

chrome.webRequest.onCompleted.addListener(
  (details) => {
    const start = requestStarts.get(details.requestId);
    if (!start) return;
    requestStarts.delete(details.requestId);

    if (!start.isMain && details.statusCode === 404 && (start.type === "script" || start.type === "stylesheet")) {
      handlePotentialChunk404(start.tabId, start.host, details.url).catch(() => {});
      return;
    }

    if (start.isMain) {
      const loadMs = Math.max(0, (details.timeStamp || Date.now()) - start.ts);
      if (loadMs >= THRESHOLDS.slowLoadMs) {
        updateDomainSample(start.host, start.tabId, {
          status: details.statusCode,
          ttfbMs: start.ttfbMs || loadMs,
          loadMs,
          isSubresource: false
        }).catch(() => {});
      }
    }
  },
  { urls: ["http://*/*", "https://*/*"] }
);

chrome.webRequest.onErrorOccurred.addListener(
  (details) => {
    const start = requestStarts.get(details.requestId);
    requestStarts.delete(details.requestId);
    if (!start) return;
    if (details.error === "net::ERR_ABORTED" || details.error === "net::ERR_BLOCKED_BY_CLIENT") return;

    if (!start.isMain) {
      if (/TIMED_OUT|CONNECTION_REFUSED|NAME_NOT_RESOLVED/i.test(details.error || "")) {
        resolveTabMainHost(start.tabId).then((mainInfo) => {
          if (mainInfo && start.host !== mainInfo.host) {
            recordHangingThirdParty(mainInfo.host, start.host, details.error).catch(() => {});
          }
        }).catch(() => {});
      }
      return;
    }

    updateDomainSample(start.host, start.tabId, {
      status: 0,
      networkError: true,
      isSubresource: false,
      isCongestion: true
    }).catch(() => {});
    if (start.method === "GET") {
      scheduleBgRecovery(start.tabId, details.url, start.host, details.error, 1).catch(() => {});
    }
  },
  { urls: ["http://*/*", "https://*/*"] }
);

// ---------- Session-Backed Pop-Under Tab Killer & Redirect-Chain Breaker ----------

if (chrome.webNavigation?.onCreatedNavigationTarget) {
  chrome.webNavigation.onCreatedNavigationTarget.addListener(async (details) => {
    const tabId = details.tabId;
    if (!Number.isInteger(tabId) || tabId < 0) return;
    const st = await loadState();
    if (!st.enabled) return;

    const srcInfo = await resolveTabMainHost(details.sourceTabId);
    if (srcInfo && isHostBypassed(st, srcInfo.host)) return;

    const destHost = safeHost(details.url || "");
    if (destHost && !isSafeListedHost(destHost) && isPopunderAdHost(destHost)) {
      await chrome.tabs.remove(tabId).catch(() => {});
      await recordStats({ popupsBlocked: 1 });
      await logSelfDebug(destHost, "POP-UNDER KILLED", "Closed ad/pop-under tab instantly");
    }
  });
}

chrome.tabs.onRemoved.addListener(async (tabId) => {
  cancelBgRecovery(tabId).catch(() => {});
  mainMethods.delete(tabId);
  tabMainHosts.delete(tabId);
  for (const k of chunk404Tracker.keys()) {
    if (k.startsWith(`${tabId}:`)) chunk404Tracker.delete(k);
  }
  const activeMap = await getSessionMap("lc6_tab_active");
  delete activeMap[String(tabId)];
  await setSessionMap("lc6_tab_active", activeMap);
});

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  touchTabActivity(tabId).catch(() => {});
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!tab?.url || !isHttpUrl(tab.url)) return;
    const st = await loadState();
    const host = safeHost(tab.url);
    const origin = safeOrigin(tab.url);
    if (host && origin) tabMainHosts.set(tabId, { host, origin });
    updateTabBadge(tabId, st.domains[host], isHostBypassed(st, host));
  } catch {}
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url && isHttpUrl(changeInfo.url)) {
    const host = safeHost(changeInfo.url);
    const origin = safeOrigin(changeInfo.url);
    if (host && origin) tabMainHosts.set(tabId, { host, origin });
  }
  if (changeInfo.status === "complete") touchTabActivity(tabId).catch(() => {});
});

// ---------- Cross-Profile Bypass Sync (chrome.storage.sync) & Keyboard Shortcut ----------

async function pullSyncedBypasses() {
  try {
    if (!chrome.storage?.sync) return;
    const data = await chrome.storage.sync.get("lc6_synced_bypasses");
    if (!Array.isArray(data.lc6_synced_bypasses)) return;
    const syncedHosts = data.lc6_synced_bypasses
      .map((h) => String(h || "").trim().toLowerCase())
      .filter(isValidMatchHost)
      .slice(-80);
    const { st, result: changed } = await mutateState((state) => {
      const merged = [...new Set([...(state.userBypassedHosts || []), ...syncedHosts])];
      while (merged.length > 80 || JSON.stringify(merged).length > 7000) merged.shift();
      if (merged.length === (state.userBypassedHosts || []).length) return false;
      state.userBypassedHosts = merged;
      return true;
    });
    if (changed) {
      await syncAutonomousRules(st.enabled, st.domains, st.userBypassedHosts);
    }
  } catch {}
}

async function pushSyncedBypasses(hosts = []) {
  try {
    if (!chrome.storage?.sync) return;
    const clean = [...new Set((hosts || []).map((h) => String(h || "").trim().toLowerCase()).filter(isValidMatchHost))];
    // chrome.storage.sync limits one item to 8 KiB. Keep a safety margin and
    // cap the number of domains so a long bypass list does not silently fail.
    while (clean.length > 80 || JSON.stringify(clean).length > 7000) clean.shift();
    await chrome.storage.sync.set({ lc6_synced_bypasses: clean });
  } catch {}
}

if (chrome.storage?.onChanged) {
  chrome.storage.onChanged.addListener(async (changes, areaName) => {
    if (areaName !== "sync" || !changes.lc6_synced_bypasses) return;
    const nextArr = Array.isArray(changes.lc6_synced_bypasses.newValue) ? changes.lc6_synced_bypasses.newValue : [];
    const clean = nextArr.map((h) => String(h || "").trim().toLowerCase()).filter(isValidMatchHost);
    while (clean.length > 80 || JSON.stringify(clean).length > 7000) clean.shift();
    const { st } = await mutateState((state) => {
      state.userBypassedHosts = clean;
    });
    await syncAutonomousRules(st.enabled, st.domains, st.userBypassedHosts);
  });
}

if (chrome.commands?.onCommand) {
  chrome.commands.onCommand.addListener(async (command) => {
    if (command !== "toggle-bypass") return;
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab?.id || !tab?.url || !isHttpUrl(tab.url)) return;
      const host = safeHost(tab.url);
      if (!host) return;
      const { st, result: bypassed } = await mutateState((state) => {
        const set = new Set(state.userBypassedHosts || []);
        if (set.has(host)) {
          set.delete(host);
          if (state.domains[host]) state.domains[host].bypassUntil = 0;
          state.userBypassedHosts = [...set];
          return false;
        }
        set.add(host);
        state.userBypassedHosts = [...set];
        return true;
      }, { flushNow: true });
      await pushSyncedBypasses(st.userBypassedHosts);
      await syncAutonomousRules(st.enabled, st.domains, st.userBypassedHosts);
      updateTabBadge(tab.id, st.domains[host], bypassed);
      if (bypassed) {
        chrome.scripting.removeCSS({ target: { tabId: tab.id }, files: ["src/ad-collapse.css"] }).catch(() => {});
      }
      chrome.tabs.sendMessage(tab.id, { type: "LC6_PROFILE_SYNC" }).catch(() => {});
      await logSelfDebug(host, bypassed ? "SITE BYPASSED" : "BYPASS REMOVED", "Toggled via Alt+Shift+B");
    } catch {}
  });
}

// ---------- Automatic Self-Debugger ----------

async function handleSelfDebugEvent(host, kind, detail, tabId) {
  if (!host) return;
  let logAction = "";
  let logDetail = "";

  const { st, result: d } = await mutateState(async (state) => {
    const dom = state.domains[host] || { tier: 1 };
    if (kind === "js_error_burst") {
      dom.dejankDisabled = true;
      dom.tier = Math.min(dom.tier || 1, 1);
      logAction = "SELF-HEAL (JS)";
      logDetail = `Cleared cache & disabled De-Jank: ${detail}`;
    } else if (kind === "http_403") {
      dom.waf403Count = (dom.waf403Count || 0) + 1;
      dom.wafSafe = true;
      if (dom.waf403Count >= THRESHOLDS.maxWaf403BeforeStepDown) {
        dom.tier = 0;
        dom.bypassUntil = Date.now() + 15 * 60 * 1000;
        dom.waf403Count = 0;
        logAction = "SELF-HEAL (WAF 403)";
        logDetail = "Added 15m allowAllRequests bypass to avoid WAF block";
      } else {
        logAction = "SELF-HEAL (WAF)";
        logDetail = "Engaged WAF-Safe low-concurrency mode";
      }
    } else if (kind === "http_405") {
      dom.wafSafe = true;
      logAction = "SELF-HEAL (405)";
      logDetail = `Evicted conflicting cache entry: ${detail}`;
    }
    state.domains[host] = dom;
    return dom;
  }, { flushNow: true });

  if (kind === "js_error_burst") {
    await purgeOriginCache(`https://${host}`);
    await purgeOriginCache(`http://${host}`);
    if (Number.isInteger(tabId) && tabId >= 0) {
      chrome.scripting.removeCSS({ target: { tabId }, files: ["src/ad-collapse.css"] }).catch(() => {});
    }
  }
  await recordStats({ selfHeals: 1 });
  if (logAction) await logSelfDebug(host, logAction, logDetail);
  await syncAutonomousRules(st.enabled, st.domains, st.userBypassedHosts);
  if (Number.isInteger(tabId) && tabId >= 0) {
    updateTabBadge(tabId, d, isHostBypassed(st, host));
    chrome.tabs.sendMessage(tabId, { type: "LC6_PROFILE_SYNC" }).catch(() => {});
  }
  await refreshOpenTabProfiles(st, host, { ensureScripts: st.enabled && d.tier >= 1 && !isHostBypassed(st, host) });
}

// ---------- Message Router ----------

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      switch (msg?.type) {
        case "LC6_GET_DOMAIN_PROFILE": {
          const st = await loadState();
          const host = senderPageOrigin(sender) ? safeHost(sender.url) : String(msg.hostname || "").toLowerCase();
          const d = st.domains[host] || { tier: 0 };
          const timeouts = computeAdaptiveTimeouts(d.emaTtfbMs, d.tier || 0, Boolean(d.wafSafe));
          sendResponse({
            enabled: st.enabled && d.tier >= 1 && !isHostBypassed(st, host),
            wrapperBypass: shouldBypassLowHitWrapper(d),
            tier: d.tier || 0,
            wafSafe: Boolean(d.wafSafe),
            dejankDisabled: Boolean(d.dejankDisabled),
            postRecoveryUntil: Number(d.postRecoveryUntil || 0),
            preconnectOrigins: getTopPreconnectOrigins(d),
            structuredClone: USE_STRUCTURED_CLONE,
            maxConcurrent: d.tier >= 2 || d.wafSafe ? 2 : 6,
            staleTimeoutMs: timeouts.staleTimeoutMs,
            coldTimeoutMs: timeouts.coldTimeoutMs,
            maxRetries: d.wafSafe ? 0 : 1
          });
          return;
        }
        case "LC6_CACHE_GET": {
          const pageOrigin = senderPageOrigin(sender);
          if (!cacheKeyBelongsToOrigin(msg.key, pageOrigin)) { sendResponse({ entry: null }); return; }
          const rec = await getResponse(msg.key);
          if (!rec) { sendResponse({ entry: null }); return; }
          const entryPayload = USE_STRUCTURED_CLONE
            ? { ...rec.meta, bodyBytes: new Uint8Array(rec.bodyBuffer) }
            : { ...rec.meta, bodyB64: bytesToBase64(new Uint8Array(rec.bodyBuffer)) };
          sendResponse({ entry: entryPayload });
          return;
        }
        case "LC6_CACHE_PUT": {
          const pageOrigin = senderPageOrigin(sender);
          if (!validPageCacheEntry(msg.entry, pageOrigin)) { sendResponse({ ok: false }); return; }
          const buf = extractBinaryPayload(msg.entry);
          await putResponse({ ...msg.entry, bodyBytes: undefined, bodyB64: undefined, bodyBuffer: buf });
          sendResponse({ ok: true });
          return;
        }
        case "LC6_CACHE_TOUCH": {
          const pageOrigin = senderPageOrigin(sender);
          const now = Date.now();
          const freshUntil = Number(msg.freshUntil);
          const swrUntil = Number(msg.staleWhileRevalidateUntil || 0);
          const sieUntil = Number(msg.staleIfErrorUntil || 0);
          if (!cacheKeyBelongsToOrigin(msg.key, pageOrigin) || !Number.isFinite(freshUntil) ||
              freshUntil <= now || freshUntil > now + 86400000) {
            sendResponse({ ok: false }); return;
          }
          const allowedHeaderNames = new Set(["etag", "last-modified", "cache-control", "date", "age", "expires", "vary", "content-disposition"]);
          const safeHeaders = {};
          if (msg.headers && typeof msg.headers === "object" && Object.keys(msg.headers).length <= 8) {
            for (const [k, v] of Object.entries(msg.headers)) {
              if (allowedHeaderNames.has(k.toLowerCase()) && String(v).length <= 1024) safeHeaders[k.toLowerCase()] = String(v);
            }
          }
          const current = await getResponse(msg.key);
          if (!current) { sendResponse({ ok: false }); return; }
          const mergedHeaders = { ...(current.meta.headers || {}), ...safeHeaders };
          const policy = cacheFreshnessBounds(Object.fromEntries(Object.entries(mergedHeaders).map(([k, v]) => [k.toLowerCase(), String(v)])), now);
          if (!policy || freshUntil > now + policy.remainingSeconds * 1000 + 5000 ||
              swrUntil > freshUntil + policy.swrSeconds * 1000 + 2000 ||
              sieUntil > freshUntil + policy.sieSeconds * 1000 + 2000) {
            sendResponse({ ok: false }); return;
          }
          await touchResponse(msg.key, { freshUntil, staleWhileRevalidateUntil: swrUntil, staleIfErrorUntil: sieUntil, headers: safeHeaders });
          sendResponse({ ok: true });
          return;
        }
        case "LC6_CACHE_DELETE": {
          const pageOrigin = senderPageOrigin(sender);
          if (!cacheKeyBelongsToOrigin(msg.key, pageOrigin)) { sendResponse({ ok: false }); return; }
          await deleteResponse(msg.key);
          sendResponse({ ok: true });
          return;
        }
        case "LC6_CACHE_INVALIDATE": {
          const pageOrigin = senderPageOrigin(sender);
          if (!pageOrigin || msg.origin !== pageOrigin || !Array.isArray(msg.prefixes) ||
              msg.prefixes.length > 10 || !msg.prefixes.every((p) => typeof p === "string" && p.startsWith(pageOrigin) && p.length <= 2048)) {
            sendResponse({ ok: false }); return;
          }
          await invalidateResponsesByPrefixes(msg.origin, msg.prefixes || []);
          sendResponse({ ok: true });
          return;
        }
        case "LC6_STATS_ADD": {
          const allowed = new Set(["hits", "rescued", "autoRecoveries", "savedBytes", "selfHeals", "chunkHeals", "hangingBlocked", "popupsBlocked", "notModifiedSaves"]);
          const delta = {};
          for (const [key, value] of Object.entries(msg.delta || {})) {
            const n = Number(value);
            if (allowed.has(key) && Number.isFinite(n) && n >= 0 && n <= 8 * 1024 * 1024) delta[key] = n;
          }
          sendResponse(await recordStats(delta));
          return;
        }
        case "LC6_SELF_DEBUG": {
          const pageOrigin = senderPageOrigin(sender);
          const host = pageOrigin ? safeHost(sender.url) : "";
          if (!host || !["js_error_burst", "http_403", "http_405"].includes(msg.kind)) {
            sendResponse({ ok: false }); return;
          }
          await handleSelfDebugEvent(host, msg.kind, String(msg.detail || "").slice(0, 160), sender.tab?.id);
          sendResponse({ ok: true });
          return;
        }
        case "LC6_LOGOUT_PURGE": {
          const pageOrigin = senderPageOrigin(sender);
          if (!pageOrigin || msg.origin !== pageOrigin) { sendResponse({ ok: false }); return; }
          await purgeOriginCache(pageOrigin);
          await logSelfDebug(safeHost(sender.url), "AUTH-PURGE", "Cleared origin cache on logout");
          sendResponse({ ok: true });
          return;
        }
        case "LC6_HIT_RATIO": {
          const pageOrigin = senderPageOrigin(sender);
          const host = pageOrigin ? safeHost(sender.url) : "";
          if (host) {
            await mutateState((state) => {
              const d = state.domains[host];
              if (!d) return;
              if (msg.hit) d.cacheHits = (d.cacheHits || 0) + 1;
              else d.cacheMisses = (d.cacheMisses || 0) + 1;
            });
          }
          sendResponse({ ok: true });
          return;
        }
        case "LC6_POPUP_STATUS": {
          const [st, stats] = await Promise.all([loadState(), getStats()]);
          const host = String(msg.hostname || "").toLowerCase();
          sendResponse({
            enabled: st.enabled,
            bypassed: isHostBypassed(st, host),
            domain: st.domains[host] || { tier: 0, lastTtfbMs: 0, emaTtfbMs: 0 },
            activeDomainsCount: Object.values(st.domains).filter((d) => d && d.tier >= 1).length,
            stats,
            debugLog: st.debugLog.slice(0, 8)
          });
          return;
        }
        case "LC6_TOGGLE_ENABLED": {
          const { st } = await mutateState((state) => {
            state.enabled = Boolean(msg.enabled);
          }, { flushNow: true });
          await pushSyncedBypasses(st.userBypassedHosts);
          await syncAutonomousRules(st.enabled, st.domains, st.userBypassedHosts);
          await refreshOpenTabProfiles(st, "", { ensureScripts: st.enabled });
          sendResponse({ ok: true, enabled: st.enabled });
          return;
        }
        case "LC6_TOGGLE_BYPASS": {
          const host = String(msg.hostname || "").toLowerCase();
          if (!isValidMatchHost(host)) { sendResponse({ ok: false }); return; }
          const { st, result: bypassed } = await mutateState((state) => {
            const set = new Set(state.userBypassedHosts || []);
            if (set.has(host)) {
              set.delete(host);
              if (state.domains[host]) state.domains[host].bypassUntil = 0;
              state.userBypassedHosts = [...set];
              return false;
            }
            set.add(host);
            state.userBypassedHosts = [...set];
            return true;
          }, { flushNow: true });
          await pushSyncedBypasses(st.userBypassedHosts);
          await syncAutonomousRules(st.enabled, st.domains, st.userBypassedHosts);
          await refreshOpenTabProfiles(st, host, { ensureScripts: !bypassed });
          await logSelfDebug(host, bypassed ? "SITE BYPASSED" : "BYPASS REMOVED", bypassed ? "allowAllRequests active" : "Autonomous shield restored");
          sendResponse({ ok: true, bypassed });
          return;
        }
        case "LC6_RESET_DOMAIN": {
          const host = String(msg.hostname || "").toLowerCase();
          if (isValidMatchHost(host)) {
            const { st } = await mutateState((state) => {
              delete state.domains[host];
              state.userBypassedHosts = (state.userBypassedHosts || []).filter((h) => h !== host);
            }, { flushNow: true });
            const hangingMap = await getSessionMap("lc6_hanging_hosts");
            for (const key of Object.keys(hangingMap)) {
              if (key.split("|").includes(host) || key === host) delete hangingMap[key];
            }
            await setSessionMap("lc6_hanging_hosts", hangingMap);
            const strikesMap = await getSessionMap("lc6_hanging_strikes");
            for (const key of Object.keys(strikesMap)) {
              if (key.split("|").includes(host) || key === host) delete strikesMap[key];
            }
            await setSessionMap("lc6_hanging_strikes", strikesMap);
            await purgeOriginCache(`https://${host}`);
            await purgeOriginCache(`http://${host}`);
            await pushSyncedBypasses(st.userBypassedHosts);
            await syncAutonomousRules(st.enabled, st.domains, st.userBypassedHosts);
            await refreshOpenTabProfiles(st, host, { purge: true });
          }
          sendResponse({ ok: true });
          return;
        }
        default:
          sendResponse({ error: "Unknown" });
      }
    } catch (err) {
      sendResponse({ error: String(err?.message || err) });
    }
  })();
  return true;
});

// ---------- Lifecycle & Alarms ----------

async function boot() {
  const st = await loadState();
  await pullSyncedBypasses();
  await syncAutonomousRules(st.enabled, st.domains, st.userBypassedHosts);
  await refreshOpenTabProfiles(st, "", { ensureScripts: st.enabled });
  const tabs = await chrome.tabs.query({});
  const now = Date.now();
  const activeMap = await getSessionMap("lc6_tab_active");
  for (const t of tabs) {
    if (Number.isInteger(t.id) && !activeMap[String(t.id)]) activeMap[String(t.id)] = now;
  }
  await setSessionMap("lc6_tab_active", activeMap);
  chrome.alarms.create("lc6-maint", { periodInMinutes: 60 });
}

chrome.runtime.onInstalled.addListener(() => { boot().catch(() => {}); });
chrome.runtime.onStartup.addListener(() => { boot().catch(() => {}); });

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name.startsWith("lc6-recover-")) {
    const tabId = Number(alarm.name.slice("lc6-recover-".length));
    if (Number.isInteger(tabId)) await handleRecoveryAlarm(tabId);
    return;
  }
  if (alarm.name !== "lc6-maint") return;
  await flushStateToDisk();
  await enforceQuotaAndExpiry(THRESHOLDS.maxVaultBytes);
  const { st, result: changed } = await mutateState((state) => {
    const cutoff = Date.now() - 7 * 86400000;
    let dirty = false;
    for (const [h, d] of Object.entries(state.domains)) {
      if ((d.lastUpdated || 0) < cutoff) { delete state.domains[h]; dirty = true; }
    }
    return dirty;
  }, { flushNow: true });
  if (changed) {
    await syncAutonomousRules(st.enabled, st.domains, st.userBypassedHosts);
  }
});
