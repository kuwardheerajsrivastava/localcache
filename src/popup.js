const $ = (id) => document.getElementById(id);
let activeTab = null;
let activeHost = "";
let isEnabled = true;
let isBypassed = false;

async function refresh() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  activeTab = tab || null;
  try {
    activeHost = tab?.url && /^https?:/i.test(tab.url) ? new URL(tab.url).hostname.toLowerCase() : "";
  } catch { activeHost = ""; }

  let data = null;
  try { data = await chrome.runtime.sendMessage({ type: "LC6_POPUP_STATUS", hostname: activeHost }); } catch { return; }
  if (!data) return;

  isEnabled = Boolean(data.enabled);
  isBypassed = Boolean(data.bypassed);

  $("masterBadge").textContent = isEnabled ? "RUNNING" : "PAUSED";
  $("masterBadge").className = isEnabled ? "pill ok" : "pill warn";
  $("toggleBtn").textContent = isEnabled ? "Pause" : "Resume";
  $("bypassBtn").textContent = isBypassed ? "Unbypass" : "Bypass Site";
  $("bypassBtn").disabled = !activeHost;

  $("hostName").textContent = activeHost || "Browser Page";
  const d = data.domain || { tier: 0 };
  const tier = d.tier || 0;
  if (isBypassed) {
    $("tierBadge").textContent = "BYPASSED";
    $("tierBadge").className = "pill warn";
  } else if (tier >= 2) {
    $("tierBadge").textContent = "TIER 2 SURVIVAL";
    $("tierBadge").className = "pill warn";
  } else if (tier >= 1) {
    $("tierBadge").textContent = "TIER 1 CACHED";
    $("tierBadge").className = "pill";
  } else {
    $("tierBadge").textContent = "NATIVE (0ms)";
    $("tierBadge").className = "pill ok";
  }

  const ttfbText = d.emaTtfbMs ? `EMA TTFB: ${d.emaTtfbMs}ms` : d.lastTtfbMs ? `Last TTFB: ${d.lastTtfbMs}ms` : "Monitoring latency passively";
  $("hostDetail").textContent = isBypassed
    ? "allowAllRequests active — site runs 100% natively"
    : `${ttfbText} · Ad Shield ${isEnabled ? "ON" : "OFF"} · ${data.activeDomainsCount || 0} slow site(s)`;

  const s = data.stats || {};
  $("sHits").textContent = s.hits || 0;
  $("sRescued").textContent = (s.rescued || 0) + (s.autoRecoveries || 0);
  $("sHeals").textContent = (s.selfHeals || 0) + (s.popupsBlocked || 0);

  const list = $("debugList");
  list.replaceChildren();
  const logs = data.debugLog || [];
  if (!logs.length) {
    list.textContent = "All sites running cleanly. No auto-healing needed yet.";
  } else {
    for (const item of logs) {
      const div = document.createElement("div");
      div.className = "log-item";
      const time = new Date(item.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      div.textContent = `[${time}] ${item.host} · ${item.action} (${item.detail})`;
      list.append(div);
    }
  }
}

$("toggleBtn").addEventListener("click", async () => {
  try { await chrome.runtime.sendMessage({ type: "LC6_TOGGLE_ENABLED", enabled: !isEnabled }); } catch {}
  await refresh();
});

$("bypassBtn").addEventListener("click", async () => {
  if (!activeHost) return;
  try { await chrome.runtime.sendMessage({ type: "LC6_TOGGLE_BYPASS", hostname: activeHost, tabId: activeTab?.id }); } catch {}
  await refresh();
});

$("resetBtn").addEventListener("click", async () => {
  if (!activeHost) return;
  try { await chrome.runtime.sendMessage({ type: "LC6_RESET_DOMAIN", hostname: activeHost, tabId: activeTab?.id }); } catch {}
  await refresh();
});

refresh();
