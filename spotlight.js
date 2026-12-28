// spotlight.js — Cmd+K Spotlight search across open tabs, browsing history,
// recently closed tabs, and synced Chrome devices.
// Loaded in background.js via importScripts("api.js", "tab-organizer.js", "spotlight.js").
// Exposes globalThis.Spotlight.

(function () {
  const TAB_TITLES_KEY = "dia_tab_titles";

  function storageGetLocal(keys) {
    return new Promise((resolve) => {
      chrome.storage.local.get(keys, (res) => {
        resolve(chrome.runtime.lastError ? {} : (res || {}));
      });
    });
  }

  function formatDisplayUrl(url) {
    if (!url) return "";
    try {
      const u = new URL(url);
      const host = u.hostname.replace(/^www\./, "");
      let path = u.pathname === "/" ? "" : u.pathname;
      if (path.length > 48) path = path.slice(0, 48) + "…";
      return host + path;
    } catch (_) {
      return String(url).slice(0, 60);
    }
  }

  function normalizeUrlForDedup(url) {
    if (!url) return "";
    try {
      const u = new URL(url);
      u.hash = "";
      return u.toString().replace(/\/$/, "");
    } catch (_) {
      return String(url).split("#")[0].replace(/\/$/, "");
    }
  }

  // Multi-token relevance scoring across title, group name, original title, and URL.
  function scoreMatch(tokens, fields) {
    if (!tokens.length) return 1;
    const title = (fields.title || "").toLowerCase();
    const group = (fields.group || "").toLowerCase();
    const original = (fields.originalTitle || "").toLowerCase();
    const device = (fields.deviceName || "").toLowerCase();
    const url = (fields.url || "").toLowerCase();
    const combined = `${title} ${group} ${original} ${device} ${url}`;

    let score = 0;
    for (const tok of tokens) {
      if (!combined.includes(tok)) return 0; // All tokens must match somewhere
      if (title === tok) score += 120;
      else if (title.startsWith(tok)) score += 75;
      else if (title.includes(" " + tok) || title.includes("-" + tok) || title.includes("/" + tok)) score += 55;
      else if (title.includes(tok)) score += 40;
      else if (group.startsWith(tok)) score += 35;
      else if (group.includes(tok)) score += 25;
      else if (original.includes(tok)) score += 22;
      else if (device.includes(tok)) score += 18;
      else if (url.includes(tok)) score += 14;
    }
    return score;
  }

  function hasTabGroupsApi() {
    return !!(chrome.tabGroups && typeof chrome.tabGroups.query === "function");
  }

  function tabGroupIdNone() {
    return (chrome.tabGroups && typeof chrome.tabGroups.TAB_GROUP_ID_NONE === "number")
      ? chrome.tabGroups.TAB_GROUP_ID_NONE
      : -1;
  }

  function hasPermission(perm) {
    if (!chrome.permissions || !chrome.permissions.contains) return Promise.resolve(false);
    return new Promise((resolve) => {
      chrome.permissions.contains({ permissions: [perm] }, (granted) => {
        resolve(!chrome.runtime.lastError && !!granted);
      });
    });
  }

  async function querySpotlight({ query = "", scope = "all", currentWindowId = null, currentTabId = null } = {}) {
    const q = String(query || "").trim();
    const tokens = q.toLowerCase().split(/\s+/).filter(Boolean);

    const [permHistory, permSessions, permTabGroups] = await Promise.all([
      hasPermission("history"),
      hasPermission("sessions"),
      hasPermission("tabGroups"),
    ]);

    const [
      allTabs,
      allGroups,
      savedTitleRes,
      devices,
      recentlyClosed,
      historyItems,
    ] = await Promise.all([
      chrome.tabs.query({}).catch(() => []),
      permTabGroups && hasTabGroupsApi()
        ? chrome.tabGroups.query({}).catch(() => [])
        : Promise.resolve([]),
      storageGetLocal({ [TAB_TITLES_KEY]: {} }).catch(() => ({})),
      (scope === "all" || scope === "devices") && permSessions && chrome.sessions && chrome.sessions.getDevices
        ? chrome.sessions.getDevices({ maxResults: 25 }).catch(() => [])
        : Promise.resolve([]),
      (scope === "all" || scope === "history") && permSessions && chrome.sessions && chrome.sessions.getRecentlyClosed
        ? chrome.sessions.getRecentlyClosed({ maxResults: 12 }).catch(() => [])
        : Promise.resolve([]),
      (scope === "all" || scope === "history") && permHistory && chrome.history && chrome.history.search
        ? chrome.history.search({
            text: q,
            maxResults: q ? 40 : 15,
            startTime: Date.now() - 90 * 86400 * 1000,
          }).catch(() => [])
        : Promise.resolve([]),
    ]);

    const groupById = new Map(allGroups.map((g) => [g.id, g]));
    const savedTitles = (savedTitleRes && savedTitleRes[TAB_TITLES_KEY]) || {};
    const openUrlSet = new Set();
    const noneId = tabGroupIdNone();

    // 1. Open Tabs (across all windows)
    const openTabs = [];
    if (scope === "all" || scope === "tabs") {
      for (const t of allTabs) {
        if (!t || !t.id) continue;
        const url = t.url || t.pendingUrl || "";
        openUrlSet.add(normalizeUrlForDedup(url));
        if (
          url.startsWith(chrome.runtime.getURL("group-picker.html")) ||
          url.startsWith(chrome.runtime.getURL("spotlight.html"))
        ) continue;

        const grp = t.groupId !== undefined && t.groupId !== noneId
          ? groupById.get(t.groupId)
          : null;
        const saved = savedTitles[String(t.id)];
        const originalTitle = (saved && saved.originalTitle) || "";
        const title = t.title || formatDisplayUrl(url) || "Untitled";

        let s = scoreMatch(tokens, {
          title,
          group: grp ? grp.title : "",
          originalTitle,
          url,
        });
        if (s <= 0) continue;

        // Slight boosts: current window, recently accessed; deprioritize the already-active tab when query is empty.
        const isCurrentTab = t.id === currentTabId;
        if (t.windowId === currentWindowId) s += 8;
        if (isCurrentTab && !q) s -= 50;
        if (t.lastAccessed) s += Math.min(10, (t.lastAccessed / 1e13));

        openTabs.push({
          kind: "tab",
          tabId: t.id,
          windowId: t.windowId,
          otherWindow: currentWindowId !== null && t.windowId !== currentWindowId,
          isCurrentTab,
          title,
          subtitle: formatDisplayUrl(url),
          url,
          favIconUrl: t.favIconUrl || "",
          groupTitle: grp ? (grp.title || "Untitled") : "",
          groupColor: grp ? (grp.color || "grey") : "",
          lastAccessed: t.lastAccessed || 0,
          _score: s,
        });
      }
      openTabs.sort((a, b) => {
        if (!q) {
          if (a.isCurrentTab !== b.isCurrentTab) return a.isCurrentTab ? 1 : -1;
          return (b.lastAccessed || 0) - (a.lastAccessed || 0);
        }
        return b._score - a._score || (b.lastAccessed || 0) - (a.lastAccessed || 0);
      });
    } else {
      // Still track open URLs for history deduplication
      for (const t of allTabs) {
        if (t && (t.url || t.pendingUrl)) openUrlSet.add(normalizeUrlForDedup(t.url || t.pendingUrl));
      }
    }

    // 2. Other Devices (synced Chrome sessions)
    const otherDevices = [];
    if (scope === "all" || scope === "devices") {
      const seenDeviceUrls = new Set();
      for (const dev of devices || []) {
        const deviceName = dev.deviceName || "Other device";
        for (const sess of dev.sessions || []) {
          const sessTabs = (sess.window && sess.window.tabs) || (sess.tab ? [sess.tab] : []);
          for (const t of sessTabs) {
            const url = t.url || "";
            if (!url || /^chrome(-extension)?:/i.test(url)) continue;
            const dedupKey = deviceName + "::" + normalizeUrlForDedup(url);
            if (seenDeviceUrls.has(dedupKey)) continue;
            seenDeviceUrls.add(dedupKey);

            const title = t.title || formatDisplayUrl(url);
            const s = scoreMatch(tokens, { title, deviceName, url });
            if (s <= 0) continue;

            otherDevices.push({
              kind: "device",
              title,
              subtitle: formatDisplayUrl(url),
              url,
              favIconUrl: t.favIconUrl || "",
              deviceName,
              lastModified: (sess.lastModified || 0) * 1000,
              _score: s,
            });
          }
        }
      }
      otherDevices.sort((a, b) => b._score - a._score || b.lastModified - a.lastModified);
    }

    // 3. Recently Closed Tabs
    const closedTabs = [];
    if (scope === "all" || scope === "history") {
      const seenClosed = new Set();
      for (const sess of recentlyClosed || []) {
        const t = sess.tab;
        if (!t || !t.url || /^chrome(-extension)?:/i.test(t.url)) continue;
        const norm = normalizeUrlForDedup(t.url);
        if (openUrlSet.has(norm) || seenClosed.has(norm)) continue;
        const title = t.title || formatDisplayUrl(t.url);
        const s = scoreMatch(tokens, { title, url: t.url });
        if (s <= 0) continue;
        seenClosed.add(norm);

        closedTabs.push({
          kind: "closed",
          sessionId: t.sessionId,
          title,
          subtitle: formatDisplayUrl(t.url),
          url: t.url,
          favIconUrl: t.favIconUrl || "",
          lastModified: (sess.lastModified || 0) * 1000,
          _score: s,
        });
      }
      closedTabs.sort((a, b) => b._score - a._score || b.lastModified - a.lastModified);
    }

    const tabCap = scope === "tabs" ? 25 : (q ? 10 : 8);
    const devCap = scope === "devices" ? 25 : (q ? 6 : 5);
    const closedCap = scope === "history" ? 8 : (q ? 4 : 3);
    const histCap = scope === "history" ? 25 : (q ? 8 : 5);

    const shownClosed = closedTabs.slice(0, closedCap);
    const shownClosedUrlSet = new Set(shownClosed.map((c) => normalizeUrlForDedup(c.url)));

    // 4. Browsing History
    const history = [];
    if (scope === "all" || scope === "history") {
      const seenHistory = new Set();
      for (const h of historyItems || []) {
        const url = h.url || "";
        if (!url || /^chrome(-extension)?:/i.test(url)) continue;
        const norm = normalizeUrlForDedup(url);
        if (openUrlSet.has(norm) || shownClosedUrlSet.has(norm) || seenHistory.has(norm)) continue;
        seenHistory.add(norm);

        const title = h.title || formatDisplayUrl(url);
        const s = scoreMatch(tokens, { title, url });
        if (s <= 0) continue;

        history.push({
          kind: "history",
          title,
          subtitle: formatDisplayUrl(url),
          url,
          lastVisitTime: h.lastVisitTime || 0,
          visitCount: h.visitCount || 1,
          _score: s + Math.min(8, Math.log2((h.visitCount || 1) + 1) * 2),
        });
      }
      history.sort((a, b) => b._score - a._score || b.lastVisitTime - a.lastVisitTime);
    }

    return {
      ok: true,
      query: q,
      permissions: {
        history: permHistory,
        sessions: permSessions,
        tabGroups: permTabGroups,
      },
      openTabs: openTabs.slice(0, tabCap).map(({ _score, ...r }) => r),
      otherDevices: otherDevices.slice(0, devCap).map(({ _score, ...r }) => r),
      recentlyClosed: shownClosed.map(({ _score, ...r }) => r),
      history: history.slice(0, histCap).map(({ _score, ...r }) => r),
    };
  }

  function looksLikeUrl(text) {
    const s = String(text || "").trim();
    if (!s || /\s/.test(s)) return false;
    if (/^https?:\/\//i.test(s)) return true;
    return /^[a-z0-9-]+(\.[a-z0-9-]+)+(\/.*)?$/i.test(s) || /^localhost(:\d+)?(\/.*)?$/i.test(s);
  }

  function resolveItemDestination(item) {
    if (!item) return null;
    if (item.kind === "web" && item.query) {
      const raw = item.query.trim();
      const url = looksLikeUrl(raw)
        ? (/^https?:\/\//i.test(raw) ? raw : "https://" + raw)
        : `https://www.google.com/search?q=${encodeURIComponent(raw)}`;
      return { url, sessionId: null, title: item.title || raw };
    }
    if (item.kind === "closed") {
      return { url: item.url || null, sessionId: item.sessionId || null, title: item.title || item.subtitle || "Closed tab" };
    }
    if (item.url) {
      return { url: item.url, sessionId: null, title: item.title || item.subtitle || item.url };
    }
    return null;
  }

  async function openSpotlightResult(item, currentWindowId) {
    if (!item) return { ok: false };
    try {
      if (item.kind === "tab" && typeof item.tabId === "number") {
        if (typeof item.windowId === "number") {
          await chrome.windows.update(item.windowId, { focused: true }).catch(() => {});
        }
        await chrome.tabs.update(item.tabId, { active: true });
        return { ok: true };
      }

      const dest = resolveItemDestination(item);
      if (!dest) return { ok: false };

      const mode = (globalThis.TabOrganizer && TabOrganizer.getNewTabMode)
        ? await TabOrganizer.getNewTabMode()
        : "off";

      if (mode === "new-group" && globalThis.TabOrganizer && TabOrganizer.hasTabGroupsApi()) {
        return TabOrganizer.createTabInGroup({
          windowId: currentWindowId,
          mode: "new",
          url: dest.url,
          sessionId: dest.sessionId,
        });
      }

      if (dest.sessionId && chrome.sessions && chrome.sessions.restore) {
        await chrome.sessions.restore(dest.sessionId);
        return { ok: true };
      }

      if (dest.url) {
        await chrome.tabs.create({
          url: dest.url,
          windowId: typeof currentWindowId === "number" ? currentWindowId : undefined,
          active: true,
        });
        return { ok: true };
      }

      return { ok: false };
    } catch (err) {
      return { ok: false, error: (err && err.message) || "Failed to open result." };
    }
  }

  globalThis.Spotlight = {
    querySpotlight,
    openSpotlightResult,
    resolveItemDestination,
    scoreMatch,
  };
})();
