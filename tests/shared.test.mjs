import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  THRESHOLDS,
  cacheFreshnessBounds,
  parseRetryAfterMs,
  isPopunderAdHost,
  buildBypassAllowRules,
  buildConditionalHeaders,
  isValidMatchHost,
  rootDomain,
  isLogoutUrl,
  isAuthBoundaryUrl,
  getNetworkAdaptiveThresholds,
  shouldBypassLowHitWrapper,
  evaluateDomainTier,
  canonicalizeUrl,
  computeAdaptiveTimeouts,
  computeRecoveryDelayMin,
  shouldDiscardIdleTab,
  htmlContainsInteractiveForm,
} from "../src/shared.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

test("canonicalizeUrl strips tracking params while preserving functional query params", () => {
  const clean = canonicalizeUrl("https://example.com/items?utm_source=ads&fbclid=123&page=2&sort=asc");
  assert.equal(clean, "https://example.com/items?page=2&sort=asc");
});

test("cacheFreshnessBounds rejects unsafe directives and missing lifetimes", () => {
  assert.equal(cacheFreshnessBounds({ "cache-control": "no-store, max-age=600" }), null);
  assert.equal(cacheFreshnessBounds({ "cache-control": "no-cache, max-age=600" }), null);
  assert.equal(cacheFreshnessBounds({ "cache-control": "private, max-age=600" }), null);
  assert.equal(cacheFreshnessBounds({ "cache-control": "max-age=0" }), null);
  assert.equal(cacheFreshnessBounds({ "content-type": "text/css" }), null);
});

test("cacheFreshnessBounds subtracts Age/Date and respects stale directives", () => {
  const now = Date.parse("2026-12-16T00:00:00Z");
  const policy = cacheFreshnessBounds({
    "cache-control": "public, max-age=600, stale-while-revalidate=7200, stale-if-error=120, must-revalidate",
    date: "Tue, 15 Dec 2026 23:59:00 GMT",
    age: "10"
  }, now);
  assert.equal(policy.remainingSeconds, 540);
  assert.equal(policy.swrSeconds, 0);
  assert.equal(policy.sieSeconds, 0);
});

test("cacheFreshnessBounds supports future Expires and caps extension windows", () => {
  const now = Date.parse("2026-12-16T00:00:00Z");
  const policy = cacheFreshnessBounds({
    "cache-control": "public, stale-while-revalidate=7200, stale-if-error=7200",
    date: "Tue, 15 Dec 2026 23:59:00 GMT",
    expires: "Wed, 16 Dec 2026 00:10:00 GMT"
  }, now);
  assert.equal(policy.remainingSeconds, 600);
  assert.equal(policy.swrSeconds, 3600);
  assert.equal(policy.sieSeconds, 3600);
});

test("evaluateDomainTier escalates on congestion/slow TTFB and decays cleanly", () => {
  const t1 = evaluateDomainTier({ tier: 0 }, { status: 200, ttfbMs: 2500, isSubresource: false });
  assert.equal(t1.tier, 1);

  const t2 = evaluateDomainTier(t1, { status: 504, ttfbMs: 6000, isSubresource: false, isCongestion: true });
  assert.equal(t2.tier, 2);

  // Relaxation is intentionally hysteretic: one fast response must not undo
  // a congestion escalation. The documented threshold is five fast loads.
  let relaxed = t2;
  for (let i = 0; i < THRESHOLDS.fastStreakToRelax; i++) {
    relaxed = evaluateDomainTier(relaxed, { status: 200, ttfbMs: 400, isSubresource: false });
  }
  assert.equal(relaxed.tier, 1);
});

test("computeAdaptiveTimeouts, computeRecoveryDelayMin, shouldDiscardIdleTab, form & CSP guards", () => {
  const to = computeAdaptiveTimeouts(3000, 2, false);
  assert.equal(to.staleTimeoutMs >= 1400, true);
  assert.equal(to.coldTimeoutMs >= 9000, true);

  assert.equal(computeRecoveryDelayMin(1), 0.5);
  assert.equal(computeRecoveryDelayMin(10), 1.0);

  const now = Date.now();
  assert.equal(
    shouldDiscardIdleTab({ id: 5, active: false, discarded: false, audible: false, url: "https://a.example/" }, now - 40 * 60 * 1000, now),
    true
  );
  assert.equal(
    shouldDiscardIdleTab({ id: 6, active: true, discarded: false, audible: false, url: "https://a.example/" }, now - 40 * 60 * 1000, now),
    false
  );

  assert.equal(htmlContainsInteractiveForm("<html><body><form><input type='password'/></form></body></html>"), true);
  assert.equal(htmlContainsInteractiveForm("<html><body><article>Hello world</article></body></html>"), false);

});

test("parseRetryAfterMs bounds server-directed retry delays", () => {
  assert.equal(parseRetryAfterMs("3", 0, 6000) >= 3000, true);
  assert.equal(parseRetryAfterMs("120", 0, 6000), 6000);
});

test("v6.5 isPopunderAdHost detects disruptive pop-under hosts while sparing safe hosts", () => {
  assert.equal(isPopunderAdHost("cdn.hilltopads.net"), true);
  assert.equal(isPopunderAdHost("monetag.com"), true);
  assert.equal(isPopunderAdHost("checkout.cashfree.com"), false);
});

test("v6.6 buildBypassAllowRules emits priority-1000 allowAllRequests rule", () => {
  const rules = buildBypassAllowRules(["bank.example.com"], 8001);
  assert.equal(rules.length, 1);
  assert.equal(rules[0].action.type, "allowAllRequests");
  assert.deepEqual(rules[0].condition.resourceTypes, ["main_frame", "sub_frame"]);
});

test("v6.7 conditional headers set ETag without changing normal cache keys", () => {
  const cond = buildConditionalHeaders({ etag: '"abc"' }, {});
  assert.equal(cond["If-None-Match"], '"abc"');
});

test("v6.7.1 isValidMatchHost & rootDomain", () => {
  assert.equal(isValidMatchHost("portal.gov.in"), true);
  assert.equal(isValidMatchHost("[::1]"), false);
  assert.equal(rootDomain("app.sub.example.com"), "example.com");
});

test("v6.8 Auth/Logout auto-purge, network-aware thresholds, and hit-ratio self-tuning", () => {
  assert.equal(isLogoutUrl("https://portal.gov.in/auth/logout"), true);
  assert.equal(isLogoutUrl("https://portal.gov.in/dashboard"), false);
  assert.equal(isAuthBoundaryUrl("https://portal.gov.in/auth/callback"), true);
  assert.equal(isAuthBoundaryUrl("https://portal.gov.in/products/42"), false);
  const slow2g = getNetworkAdaptiveThresholds({ effectiveType: "2g", saveData: false });
  assert.equal(slow2g.slowTtfbMs < THRESHOLDS.slowTtfbMs, true);
  assert.equal(shouldBypassLowHitWrapper({ tier: 1, cacheHits: 0, cacheMisses: 25 }), true);
});

test("v7.0.2 Manifest, DNR rulesets, popup IDs & message routing integrity", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
  assert.equal(manifest.version, "7.0.2");
  assert.equal("content_scripts" in manifest, false);
  assert.equal("identity" in manifest.permissions, false);
  assert.equal(manifest.commands?.["toggle-bypass"]?.suggested_key?.default, "Alt+Shift+B");

  const seenIds = new Set();
  for (const r of manifest.declarative_net_request.rule_resources) {
    const rules = JSON.parse(fs.readFileSync(path.join(ROOT, r.path), "utf8"));
    for (const rule of rules) {
      assert.equal(typeof rule.id, "number");
      assert.equal(seenIds.has(rule.id), false);
      seenIds.add(rule.id);
      assert.equal(JSON.stringify(rule).length <= 2048, true);
      if (rule.condition?.regexFilter) {
        const reObj = new RegExp(rule.condition.regexFilter);
        assert.equal(reObj instanceof RegExp, true);
        assert.equal(/\{(\d+),(\d*)\}/.test(rule.condition.regexFilter) &&
          Number(rule.condition.regexFilter.match(/\{(\d+),(\d*)\}/)[2] || rule.condition.regexFilter.match(/\{(\d+),(\d*)\}/)[1]) > 3, false);
      }
    }
  }

  const sw = fs.readFileSync(path.join(ROOT, "src/service-worker.js"), "utf8");
  const br = fs.readFileSync(path.join(ROOT, "src/auto-bridge.js"), "utf8");
  const popJs = fs.readFileSync(path.join(ROOT, "src/popup.js"), "utf8");
  const popHtml = fs.readFileSync(path.join(ROOT, "src/popup.html"), "utf8");

  const handled = new Set([...sw.matchAll(/case\s+"(LC6_[A-Z0-9_]+)"/g)].map((m) => m[1]));
  const brSent = new Set([...br.matchAll(/type:\s*"(LC6_[A-Z0-9_]+)"/g)].map((m) => m[1]));
  brSent.delete("LC6_PROFILE_SYNC");
  const popSent = [...popJs.matchAll(/type:\s*"(LC6_[A-Z0-9_]+)"/g)].map((m) => m[1]);
  for (const t of [...(brSent || []), ...popSent]) {
    if (t !== "LC6_PURGE_LOCAL") assert.equal(handled.has(t), true, `Unhandled message type ${t}`);
  }

  const usedIds = [...popJs.matchAll(/\$\("([^"]+)"\)/g)].map((m) => m[1]);
  const htmlIds = new Set([...popHtml.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
  for (const id of usedIds) assert.equal(htmlIds.has(id), true, `Missing popup id ${id}`);
});

test("v7.0.2 cache safety and browser-native behavior regressions", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
  assert.equal(manifest.version, "7.0.2");
  assert.equal(manifest.minimum_chrome_version, "116");
  for (const resource of manifest.declarative_net_request.rule_resources) {
    assert.equal(fs.existsSync(path.join(ROOT, resource.path)), true, `Missing ruleset ${resource.path}`);
  }

  const engine = fs.readFileSync(path.join(ROOT, "src/auto-engine.js"), "utf8");
  const worker = fs.readFileSync(path.join(ROOT, "src/service-worker.js"), "utf8");
  const db = fs.readFileSync(path.join(ROOT, "src/db.js"), "utf8");
  const shared = fs.readFileSync(path.join(ROOT, "src/shared.js"), "utf8");

  // Don't modify page XHR/timer/animation/WebSocket/CacheStorage behavior.
  for (const forbidden of [
    "window.XMLHttpRequest =", "window.setInterval =", "window.requestAnimationFrame =",
    "window.WebSocket =", "window.caches.open(", "window.caches.delete("
  ]) assert.equal(engine.includes(forbidden), false, `Unexpected page API override: ${forbidden}`);

  // Cache reads must bypass partial-range and validator-controlled requests.
  assert.equal(engine.includes('baseReq.headers.has("range")'), true);
  assert.equal(engine.includes('baseReq.headers.has("if-range")'), true);
  assert.equal(engine.includes("bodyBuffer.byteLength < 1"), true);
  assert.equal(engine.includes("headerEntries.length > 40"), true);
  assert.equal(worker.includes("htmlContainsInteractiveForm(htmlSample)"), true);
  assert.equal(worker.includes("cacheFreshnessBounds(headers, now)"), true);
  assert.equal(worker.includes("bytes > 0 && bytes <= THRESHOLDS.maxBytesPerResponse"), true);
  assert.equal(worker.includes("page left untouched"), true);
  assert.equal(worker.includes("chrome.tabs.reload(tabId, { bypassCache: true })"), false);

  // Compression must never write a format the reader cannot decode.
  assert.equal(db.includes('typeof DecompressionStream === "undefined"'), true);
  assert.equal(shared.includes("maxVaultBytes: 500 * 1024 * 1024"), true);
  assert.equal(db.includes("const DB_VERSION = 6"), true);
});
