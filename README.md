# LocalCache 7.0.2 — Chromium extension

LocalCache is a free, local-first Chromium Manifest V3 extension. It combines a bundled ad/tracker block list, per-site controls, passive performance observations, and a conservative same-origin response cache.

It does **not** intercept every browser navigation or replace Chromium's built-in HTTP cache. Its additional cache applies only to eligible same-origin `fetch()` GET responses whose server headers explicitly permit caching. It cannot guarantee that every page loads faster or consumes less data.

## Changes in 7.0.2

- Validate cache freshness against `Cache-Control`, `Expires`, `Date`, and `Age` both in the page engine and again in the extension service worker.
- Require explicit public caching for non-static response types; skip private/no-store/no-cache responses, authenticated requests, cookie-varying responses, attachments, sensitive routes, interactive HTML, redirects, non-200 responses, and unsupported `Vary` values.
- Include the request credential mode and complete supported `Vary` values in the cache key; retain exact query strings rather than making distinct URLs collide.
- Honour server-declared stale windows only, cap them conservatively, and invalidate old entries when a successful response is no longer eligible.
- Keep `XMLHttpRequest`, `sendBeacon` payloads, page timers, animation frames, WebSockets, and programmatic anchor clicks on their native browser behavior.
- Remove speculative prefetch/prerender, global scroll unlocking, transparent-overlay removal, page animation suppression, and timer throttling that could interfere with real sites or consume extra data.
- Stop rewriting server cache headers, DPR/Save-Data, or font/media requests. Repeatedly hanging third-party blocking is limited to non-executable asset types and the specific site where the delay was observed.
- Leave the page's CacheStorage API unmodified; do not use origin-shared CacheStorage for extension entries. Delete legacy draft data and invalidate older cached responses on database upgrade.

## Main features

- Bundled Declarative Net Request ad/tracker rules and top-level/frame marketing-query cleanup.
- Per-domain performance tiers and passive request timing observations.
- RAM and extension-owned IndexedDB layers for eligible same-origin `fetch()` GET responses.
- Conditional ETag / Last-Modified revalidation when the server permits stale-while-revalidate.
- Bounded congestion recovery helpers and limited, site-specific resource shedding.
- User-controlled site bypass using the popup or `Alt+Shift+B`.
- Optional Chrome Sync of the user-selected bypass-domain list only. Cached content and local performance counters are not synced.

## Install (unpacked)

1. Extract the ZIP.
2. Open `chrome://extensions` (or the corresponding page in Edge/Brave).
3. Enable **Developer mode**.
4. Choose **Load unpacked** and select the extracted `localcache-chromium` folder.
5. Reload open tabs after upgrading an existing install so old page-world wrappers are replaced by the new version.

## Test

Requires Node.js 20 or later:

```bash
npm test
```

The tests validate shared cache-policy helpers, manifest/ruleset structure, message routing, and popup element references. They do not replace real-world browser compatibility and site regression testing.

## Important limitations

- The extra cache applies only to same-origin `fetch()` GET responses with server-defined freshness. XHR, cross-origin requests, navigation documents, and explicit fetch cache modes are left to Chromium's native behavior.
- Most scripts, stylesheets, images, and document navigations remain under Chromium's native cache unless a page fetches them through an eligible same-origin `fetch()` call.
- The static ad/tracker list and limited site-specific hanging-asset rules can affect some sites. Use **Bypass Site** on a site that misbehaves.
- No extension can guarantee reduced data use or faster loads for every website.
- This project does not upload browsing data to a developer-operated server and has no account or subscription service.

## Support 
- https://buymeacoffee.com/kuwardheerajsrivastava
- https://aaspaas.website
