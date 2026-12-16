# Privacy Policy — LocalCache 7.0.2

LocalCache is a local-first Chromium browser extension.

- **No developer-operated telemetry:** The extension does not send browsing history, cached response bodies, performance counters, or self-debug logs to a server operated by the developer.
- **Local processing and storage:** Performance observations, domain configuration, diagnostic entries, and eligible response cache entries are stored in the browser using extension storage and extension-owned IndexedDB.
- **Form contents are not saved:** LocalCache does not save or restore typed form drafts. During the v7.0.2 database upgrade, the legacy `drafts` object store and older cached response entries are deleted.
- **Limited Chrome Sync:** If Chrome Sync is enabled, only the user's selected bypass-domain list may be stored using `chrome.storage.sync`. Cache contents, performance counters, and diagnostic logs are not synced.
- **No accounts or subscriptions:** LocalCache has no developer account system or paid subscription mechanism.

The extension requests broad host access because its blocking rules and page optimization features are intended to operate across websites. Additional cache writes are restricted to eligible same-origin `fetch()` GET responses and are checked against explicit server freshness metadata in both the page engine and extension service worker. Users can pause LocalCache globally or bypass an individual site from the popup.

This policy describes the code in this release. Browser vendors may independently sync extension settings according to the browser user's account and sync configuration.
