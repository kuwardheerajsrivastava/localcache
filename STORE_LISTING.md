# Chrome Web Store Listing Draft — LocalCache 7.0.2

## Short Description
Free local-first Chromium extension with ad/tracker blocking, per-site controls, conservative same-origin fetch caching, and recovery helpers.

## Detailed Description
LocalCache combines a static ad/tracker block list with local performance monitoring and carefully constrained site-level optimizations.

- **Ad and tracker blocking:** Uses Chromium's Declarative Net Request engine and a bundled rule list. Some sites may need to be bypassed.
- **Conservative response caching:** Caches eligible same-origin `fetch()` GET responses only when server headers explicitly permit storage and provide a positive freshness lifetime. It respects no-store/private/no-cache directives, supported `Vary` headers, authentication-sensitive routes, and server-declared stale windows.
- **Performance-aware controls:** Observes request timing and adjusts optimization tiers for slow or congested sites.
- **Site bypass:** Use the popup or `Alt+Shift+B` to restore native browser behavior for a site.
- **Local-first operation:** Cache data, performance counters, and diagnostic logs stay in browser storage. The user-selected bypass-domain list may sync through Chrome Sync if enabled.

LocalCache does not replace Chromium's HTTP cache, does not transparently cache every navigation or resource, and cannot guarantee faster loading or lower data use on every website.

## Permission Justifications

- `declarativeNetRequest` and `declarativeNetRequestWithHostAccess`: Apply bundled ad/tracker and query-cleaning rules, plus dynamic site-specific bypass and limited congestion rules.
- `scripting`: Register/inject the page optimization engine and cosmetic stylesheet only for domains that enter an enabled performance tier.
- `webRequest` and `webNavigation`: Observe request timing, status, and navigation events to update performance tiers and recovery state.
- `alarms`: Schedule bounded recovery probes and periodic maintenance.
- `storage`: Store local settings and diagnostics, and optionally sync only the user's selected bypass-domain list.
- `unlimitedStorage`: Allow the extension's IndexedDB response cache to use browser-managed storage quota.
- `tabs`: Read the active tab for popup controls and apply user-requested per-site bypass behavior.

The final listing and permission justifications should be checked against the current Chrome Web Store policies before submission.
