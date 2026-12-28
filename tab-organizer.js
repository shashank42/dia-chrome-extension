// tab-organizer.js — Rex-style Chrome tab grouping and Gemini AI reorganization.
// Loaded in background.js via importScripts("api.js", "tab-organizer.js").
// Exposes globalThis.TabOrganizer.

(function () {
  const VALID_COLORS = ["blue", "purple", "cyan", "green", "orange", "pink", "yellow", "red", "grey"];
  const DEFAULT_NEW_GROUP_TITLE = "New";
  const INJECTABLE = /^(https?|file):/i;
  const TAB_TITLES_KEY = "dia_tab_titles";
  const UNDO_KEY = "dia_reorganize_undo";
  const AUTO_GROUPS_KEY = "dia_pending_auto_groups";
  const LAST_ACTIVE_KEY = "dia_last_active_tabs";

  function hasTabGroupsApi() {
    return !!(chrome.tabGroups && typeof chrome.tabGroups.query === "function");
  }

  function tabGroupIdNone() {
    return (chrome.tabGroups && typeof chrome.tabGroups.TAB_GROUP_ID_NONE === "number")
      ? chrome.tabGroups.TAB_GROUP_ID_NONE
      : -1;
  }

  function isOverlayInjectableUrl(url) {
    if (!url || !INJECTABLE.test(url)) return false;
    if (/^https:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore)(\/|$)/i.test(url)) return false;
    if (/\.pdf([?#]|$)/i.test(url)) return false;
    return true;
  }

  let colorCursor = 0;
  let isReorganizing = false;
  let internalCreateDepth = 0;
  const namingInFlight = new Set();
  const recentNewTabTimes = [];
  const lastActiveTabByWindow = new Map(); // windowId -> { id, groupId, url }

  function sessionStorageGet(keys) {
    if (!chrome.storage || !chrome.storage.session) return Promise.resolve({});
    return new Promise((resolve) => {
      chrome.storage.session.get(keys, (res) => {
        resolve(chrome.runtime.lastError ? {} : (res || {}));
      });
    });
  }

  function sessionStorageSet(obj) {
    if (!chrome.storage || !chrome.storage.session) return Promise.resolve();
    return new Promise((resolve) => {
      chrome.storage.session.set(obj, () => {
        void chrome.runtime.lastError;
        resolve();
      });
    });
  }

  function persistLastActiveTabs() {
    const obj = {};
    for (const [winId, info] of lastActiveTabByWindow.entries()) {
      obj[String(winId)] = info;
    }
    sessionStorageSet({ [LAST_ACTIVE_KEY]: obj }).catch(() => {});
  }

  // Restore persisted active-tab map from session storage (survives SW idle) and
  // merge currently active non-newtab tabs.
  const activeTabsReady = (async () => {
    try {
      const saved = await sessionStorageGet({ [LAST_ACTIVE_KEY]: {} });
      const map = saved[LAST_ACTIVE_KEY] || {};
      for (const [k, v] of Object.entries(map)) {
        const winId = Number(k);
        if (Number.isInteger(winId) && v && typeof v.id === "number") {
          lastActiveTabByWindow.set(winId, v);
        }
      }
    } catch (_) {}

    try {
      const activeTabs = await chrome.tabs.query({ active: true });
      if (Array.isArray(activeTabs)) {
        let changed = false;
        for (const t of activeTabs) {
          if (
            t && t.id && !isNewTab(t) &&
            !(t.url || "").startsWith(chrome.runtime.getURL("group-picker.html")) &&
            !(t.url || "").startsWith(chrome.runtime.getURL("spotlight.html"))
          ) {
            lastActiveTabByWindow.set(t.windowId, {
              id: t.id,
              groupId: t.groupId ?? tabGroupIdNone(),
              url: t.url || "",
            });
            changed = true;
          }
        }
        if (changed) persistLastActiveTabs();
      }
    } catch (_) {}
  })();

  let settings = {
    newTabMode: "picker", // "picker" | "new-group" | "off"
    autoNameNewGroup: false,
    renameTabsOnReorganize: true,
  };

  function resolveNewTabMode(items) {
    if (items.newTabMode && ["picker", "new-group", "off"].includes(items.newTabMode)) {
      return items.newTabMode;
    }
    if (items.autoGroupNewTab === false) return "off";
    return "picker";
  }

  function syncSettings() {
    return new Promise((resolve) => {
      chrome.storage.sync.get(
        {
          newTabMode: null,
          autoGroupNewTab: true,
          autoNameNewGroup: false,
          renameTabsOnReorganize: true,
        },
        (items) => {
          if (!chrome.runtime.lastError && items) {
            settings = {
              newTabMode: resolveNewTabMode(items),
              autoNameNewGroup: items.autoNameNewGroup === true,
              renameTabsOnReorganize: items.renameTabsOnReorganize !== false,
            };
          }
          resolve(settings);
        }
      );
    });
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "sync") return;
    if (changes.newTabMode) {
      const val = changes.newTabMode.newValue;
      if (["picker", "new-group", "off"].includes(val)) settings.newTabMode = val;
    } else if (changes.autoGroupNewTab) {
      settings.newTabMode = changes.autoGroupNewTab.newValue === false ? "off" : "picker";
    }
    if (changes.autoNameNewGroup) settings.autoNameNewGroup = changes.autoNameNewGroup.newValue === true;
    if (changes.renameTabsOnReorganize) settings.renameTabsOnReorganize = changes.renameTabsOnReorganize.newValue !== false;
  });

  const settingsReady = syncSettings();

  function storageGet(keys) {
    return new Promise((resolve) => {
      chrome.storage.local.get(keys, (res) => {
        resolve(chrome.runtime.lastError ? {} : (res || {}));
      });
    });
  }
  function storageSet(obj) {
    return new Promise((resolve) => {
      chrome.storage.local.set(obj, () => {
        void chrome.runtime.lastError;
        resolve();
      });
    });
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  // Chrome can temporarily reject chrome.tabs.* calls while the user is dragging a tab.
  async function retryTabOp(fn, attempts = 5) {
    let lastErr;
    for (let i = 0; i < attempts; i++) {
      try {
        return await fn();
      } catch (err) {
        lastErr = err;
        const msg = String((err && err.message) || err || "");
        if (!/cannot be edited right now|dragging/i.test(msg)) throw err;
        await sleep(160 * (i + 1));
      }
    }
    throw lastErr;
  }

  function normalizeUrl(url) {
    if (!url) return "";
    try {
      const u = new URL(url);
      u.hash = "";
      return u.toString();
    } catch (_) {
      return url.split("#")[0];
    }
  }

  // Send ONLY host + path (never query string or hash) for privacy.
  function shortenUrl(url) {
    if (!url) return "";
    try {
      const u = new URL(url);
      if (!/^https?:$/i.test(u.protocol)) {
        return `${u.protocol}//${u.hostname || ""}`.slice(0, 90);
      }
      let path = u.pathname || "";
      if (path.length > 90) path = path.slice(0, 90) + "…";
      return `${u.hostname}${path}`;
    } catch (_) {
      return String(url).split(/[?#]/)[0].slice(0, 120);
    }
  }

  function isNewTab(tab) {
    if (!tab) return false;
    const raw = (tab.pendingUrl || tab.url || "").toLowerCase();
    return (
      raw === "" ||
      raw === "chrome://newtab/" ||
      raw === "about:blank" ||
      raw.startsWith("chrome://newtab") ||
      raw.startsWith("chrome-search://local-ntp") ||
      raw.startsWith("edge://newtab")
    );
  }

  // Strict check for a user-initiated Chrome New Tab (Cmd+T / "+" button).
  // Excludes "about:blank" and empty URLs commonly created by CDP/Puppeteer/
  // Playwright/chrome-devtools-mcp and window.open() flows.
  function isUserNewTab(tab) {
    if (!tab) return false;
    const raw = (tab.pendingUrl || tab.url || "").toLowerCase();
    return (
      raw === "chrome://newtab/" ||
      raw.startsWith("chrome://newtab") ||
      raw.startsWith("chrome-search://local-ntp") ||
      raw.startsWith("edge://newtab")
    );
  }

  function pickNextColor() {
    const c = VALID_COLORS[colorCursor % VALID_COLORS.length];
    colorCursor++;
    return c;
  }

  function normalizeColor(c, fallbackIndex) {
    const lower = String(c || "").toLowerCase().trim();
    if (VALID_COLORS.includes(lower)) return lower;
    return VALID_COLORS[(fallbackIndex || 0) % VALID_COLORS.length];
  }

  function extractJsonObject(rawText) {
    if (!rawText) throw new Error("Empty response from AI.");
    let text = String(rawText).trim();
    const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced) text = fenced[1].trim();

    try {
      return JSON.parse(text);
    } catch (_) {
      const start = text.indexOf("{");
      const end = text.lastIndexOf("}");
      if (start !== -1 && end > start) {
        return JSON.parse(text.slice(start, end + 1));
      }
      throw new Error("Could not parse AI tab plan as JSON.");
    }
  }

  // --- Auth & entitlement gate ---
  // Only allow AI tab calls when signed in AND within free quota or Pro plan.

  async function checkSignedIn() {
    const token = await DiaAPI.getToken();
    if (!token) {
      return {
        allowed: false,
        authRequired: true,
        error: "Sign in to Dia to use tab organization.",
      };
    }

    let me = null;
    try {
      me = await DiaAPI.getMe();
    } catch (_) {
      me = null;
    }

    if (!me || !me.id || !me.email) {
      return {
        allowed: false,
        authRequired: true,
        error: "Sign in to Dia to use tab organization.",
      };
    }

    return { allowed: true, user: me };
  }

  async function checkAuthAndEntitlement() {
    const auth = await checkSignedIn();
    if (!auth.allowed) return auth;
    const me = auth.user;

    if (me.plan !== "pro" && typeof me.free_remaining === "number" && me.free_remaining <= 0) {
      return {
        allowed: false,
        paywall: true,
        info: me,
        error: "Free queries used up. Upgrade to Dia Pro to keep reorganizing tabs.",
      };
    }

    return { allowed: true, user: me };
  }

  // --- Pending auto-groups persistence (survives MV3 service worker sleep) ---

  let autoGroupsLock = Promise.resolve();
  function withAutoGroupsLock(fn) {
    const next = autoGroupsLock.then(fn, fn);
    autoGroupsLock = next.catch(() => {});
    return next;
  }

  async function getPendingAutoGroups() {
    const res = await storageGet({ [AUTO_GROUPS_KEY]: {} });
    return res[AUTO_GROUPS_KEY] || {};
  }

  function markAutoGroup(groupId, tabId) {
    return withAutoGroupsLock(async () => {
      const map = await getPendingAutoGroups();
      map[String(groupId)] = { tabId, createdAt: Date.now() };
      const cutoff = Date.now() - 86400000;
      for (const k of Object.keys(map)) {
        if ((map[k].createdAt || 0) < cutoff) delete map[k];
      }
      await storageSet({ [AUTO_GROUPS_KEY]: map });
    });
  }

  function unmarkAutoGroup(groupId) {
    return withAutoGroupsLock(async () => {
      const map = await getPendingAutoGroups();
      if (map[String(groupId)]) {
        delete map[String(groupId)];
        await storageSet({ [AUTO_GROUPS_KEY]: map });
      }
    });
  }

  // --- Custom tab titles persistence & application (serialized to avoid RMW races) ---

  let tabTitlesLock = Promise.resolve();
  function withTabTitlesLock(fn) {
    const next = tabTitlesLock.then(fn, fn);
    tabTitlesLock = next.catch(() => {});
    return next;
  }

  async function getSavedTabTitles() {
    const res = await storageGet({ [TAB_TITLES_KEY]: {} });
    return res[TAB_TITLES_KEY] || {};
  }

  function saveTabTitleEntry(tabId, buildEntry) {
    return withTabTitlesLock(async () => {
      const map = await getSavedTabTitles();
      const prev = map[String(tabId)] || null;
      map[String(tabId)] = typeof buildEntry === "function" ? buildEntry(prev) : buildEntry;
      await storageSet({ [TAB_TITLES_KEY]: map });
      return map[String(tabId)];
    });
  }

  function removeTabTitleEntry(tabId) {
    return withTabTitlesLock(async () => {
      const map = await getSavedTabTitles();
      const prev = map[String(tabId)] || null;
      if (prev) {
        delete map[String(tabId)];
        await storageSet({ [TAB_TITLES_KEY]: map });
      }
      return prev;
    });
  }

  async function applyTabTitle(tab, newTitle, opts) {
    opts = opts || {};
    if (!tab || !tab.id || !newTitle) return false;
    const cleanTitle = String(newTitle).replace(/[\t\n\f\r ]+/g, " ").trim().slice(0, 80);
    if (!cleanTitle) return false;
    const url = tab.url || "";
    if (!INJECTABLE.test(url)) return false;

    const buildEntry = (prev) => ({
      title: cleanTitle,
      originalTitle: (prev && prev.originalTitle) || opts.originalTitle || tab.title || "",
      url: normalizeUrl(url),
      manual: !!opts.manual,
    });

    // If the tab is discarded (sleeping in Memory Saver), persist the title so
    // handleTabUpdated applies it the moment the tab wakes up.
    if (tab.discarded) {
      await saveTabTitleEntry(tab.id, buildEntry);
      return true;
    }

    // Try messaging content.js first (installs MutationObserver so SPAs keep the title).
    try {
      const res = await chrome.tabs.sendMessage(tab.id, {
        type: "DIA_SET_TAB_TITLE",
        title: cleanTitle,
      });
      if (res && res.ok) {
        await saveTabTitleEntry(tab.id, buildEntry);
        return true;
      }
    } catch (_) {
      // content.js may not be injected yet — inject and retry, or set directly.
    }

    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ["content.js"],
      });
      const res = await chrome.tabs.sendMessage(tab.id, {
        type: "DIA_SET_TAB_TITLE",
        title: cleanTitle,
      });
      if (res && res.ok) {
        await saveTabTitleEntry(tab.id, buildEntry);
        return true;
      }
    } catch (_) {
      try {
        await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: (t) => { document.title = t; },
          args: [cleanTitle],
        });
        await saveTabTitleEntry(tab.id, buildEntry);
        return true;
      } catch (_) {
        return false;
      }
    }
  }

  async function clearTabTitle(tabId) {
    const prev = await removeTabTitleEntry(tabId);
    try {
      await chrome.tabs.sendMessage(tabId, {
        type: "DIA_CLEAR_TAB_TITLE",
        originalTitle: (prev && prev.originalTitle) || "",
      });
    } catch (_) {}
  }

  async function renameTab(tabId, newTitle, originalTitle) {
    try {
      let tab;
      if (typeof tabId === "number") {
        tab = await chrome.tabs.get(tabId);
      } else {
        const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        tab = active;
      }
      if (!tab || !tab.id) return { ok: false, error: "No active tab found." };
      if (!INJECTABLE.test(tab.url || "")) {
        return { ok: false, error: "Chrome does not allow renaming internal browser pages." };
      }
      const trimmed = String(newTitle || "").trim();
      if (!trimmed) {
        await clearTabTitle(tab.id);
        return { ok: true, reset: true };
      }
      const ok = await applyTabTitle(tab, trimmed, {
        manual: true,
        originalTitle: originalTitle ? String(originalTitle) : undefined,
      });
      if (!ok) {
        return { ok: false, error: "Could not rename this tab (page may restrict extensions)." };
      }
      return { ok: true, tabId: tab.id, title: trimmed };
    } catch (err) {
      return { ok: false, error: (err && err.message) || "Failed to rename tab." };
    }
  }

  async function getTabTitleInfo(tabId) {
    try {
      let tab;
      if (typeof tabId === "number") {
        tab = await chrome.tabs.get(tabId);
      } else {
        const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        tab = active;
      }
      if (!tab || !tab.id) return { ok: false, error: "No active tab found." };
      const map = await getSavedTabTitles();
      const entry = map[String(tab.id)] || null;
      return {
        ok: true,
        tabId: tab.id,
        currentTitle: tab.title || "",
        originalTitle: (entry && entry.originalTitle) || tab.title || "",
        hasCustomTitle: !!entry,
        isManual: !!(entry && entry.manual),
        canRename: INJECTABLE.test(tab.url || ""),
        url: tab.url || "",
      };
    } catch (err) {
      return { ok: false, error: (err && err.message) || "Could not inspect tab." };
    }
  }

  async function resetTabTitles(windowId) {
    const tabs = await chrome.tabs.query(
      typeof windowId === "number" ? { windowId } : { currentWindow: true }
    );
    const map = await getSavedTabTitles();
    let restored = 0;
    for (const tab of tabs) {
      if (map[String(tab.id)]) {
        await clearTabTitle(tab.id);
        restored++;
      }
    }
    return { ok: true, restored };
  }

  // --- Track active tab & group per window (for blurred Cmd+T overlay) ---
  // Tab-grouping system prompts live on the backend for purpose="tabs".

  async function handleTabActivated(tabId, windowId) {
    await activeTabsReady;
    try {
      const tab = await chrome.tabs.get(tabId);
      if (!tab || isNewTab(tab)) return;
      const url = tab.url || "";
      if (
        url.startsWith(chrome.runtime.getURL("group-picker.html")) ||
        url.startsWith(chrome.runtime.getURL("spotlight.html"))
      ) return;
      lastActiveTabByWindow.set(windowId, {
        id: tab.id,
        groupId: tab.groupId ?? tabGroupIdNone(),
        url,
      });
      persistLastActiveTabs();
    } catch (_) {}
  }

  async function handleWindowRemoved(windowId) {
    await activeTabsReady;
    if (lastActiveTabByWindow.delete(windowId)) {
      persistLastActiveTabs();
    }
  }

  async function createFreshGroupForTab(tabId, windowId, customName) {
    if (!hasTabGroupsApi()) return tabGroupIdNone();
    const groupId = await retryTabOp(() =>
      chrome.tabs.group({
        tabIds: [tabId],
        createProperties: { windowId },
      })
    );
    const trimmed = String(customName || "").trim().slice(0, 28);
    await retryTabOp(() =>
      chrome.tabGroups.update(groupId, {
        title: trimmed || DEFAULT_NEW_GROUP_TITLE,
        color: pickNextColor(),
      })
    );
    if (!trimmed) {
      await markAutoGroup(groupId, tabId);
    }
    return groupId;
  }

  async function getGroupsForWindow(windowId) {
    if (!hasTabGroupsApi()) return [];
    const noneId = tabGroupIdNone();
    const [groups, tabs] = await Promise.all([
      chrome.tabGroups.query({ windowId }).catch(() => []),
      chrome.tabs.query({ windowId }).catch(() => []),
    ]);
    const countByGroup = new Map();
    const firstIndexByGroup = new Map();
    for (const t of tabs) {
      if (t.groupId !== undefined && t.groupId !== noneId) {
        countByGroup.set(t.groupId, (countByGroup.get(t.groupId) || 0) + 1);
        if (!firstIndexByGroup.has(t.groupId) || t.index < firstIndexByGroup.get(t.groupId)) {
          firstIndexByGroup.set(t.groupId, t.index);
        }
      }
    }
    return groups
      .map((g) => ({
        id: g.id,
        title: g.title || "Untitled group",
        color: g.color || "grey",
        count: countByGroup.get(g.id) || 0,
        order: firstIndexByGroup.get(g.id) ?? 9999,
      }))
      .sort((a, b) => a.order - b.order);
  }

  async function sendGroupPickerToTab(targetTabId, payload) {
    try {
      const res = await chrome.tabs.sendMessage(targetTabId, payload);
      return !!(res && res.ok);
    } catch (_) {
      try {
        await chrome.scripting.executeScript({
          target: { tabId: targetTabId },
          files: ["content.js"],
        });
        const res = await chrome.tabs.sendMessage(targetTabId, payload);
        return !!(res && res.ok);
      } catch (_) {
        return false;
      }
    }
  }

  async function openMoveTabPopup(tab, prevGroupId) {
    const url = chrome.runtime.getURL(
      `group-picker.html?tabId=${encodeURIComponent(tab.id)}&windowId=${encodeURIComponent(tab.windowId)}&prevGroupId=${encodeURIComponent(prevGroupId)}&purpose=move`
    );
    try {
      await chrome.windows.create({
        url,
        type: "popup",
        width: 430,
        height: 490,
        focused: true,
      });
      return true;
    } catch (_) {
      return false;
    }
  }

  async function openMoveTabOverlay(tab) {
    if (!tab || !tab.id) return false;
    const prevGroupId = tab.groupId ?? tabGroupIdNone();
    if (!hasTabGroupsApi()) {
      return openMoveTabPopup(tab, prevGroupId);
    }
    const groups = await getGroupsForWindow(tab.windowId);
    const payload = {
      type: "DIA_OPEN_GROUP_PICKER",
      purpose: "move",
      tabId: tab.id,
      windowId: tab.windowId,
      prevGroupId,
      groups,
    };

    if (isOverlayInjectableUrl(tab.url || "")) {
      const shown = await sendGroupPickerToTab(tab.id, payload);
      if (shown) return true;
    }
    return openMoveTabPopup(tab, prevGroupId);
  }

  // --- Auto-group / Blurred In-Page Group Picker on New Tab (Cmd+T) ---

  async function handleTabCreated(tab) {
    await settingsReady;
    if (settings.newTabMode === "off" || isReorganizing || internalCreateDepth > 0 || !hasTabGroupsApi()) return;
    if (!tab || !tab.id || tab.pinned) return;
    const noneId = tabGroupIdNone();
    if (tab.groupId !== undefined && tab.groupId !== noneId) return;

    // Skip background tabs (e.g. chrome-devtools/new_page with background:true,
    // middle-clicks), script-opened tabs (window.open / target=_blank), and
    // about:blank / empty programmatic targets (CDP, Puppeteer, Playwright).
    if (!tab.active) return;
    if (typeof tab.openerTabId === "number") return;
    if (!isUserNewTab(tab)) return;

    // Detect concurrent bursts (e.g. an agent spawning multiple tabs in parallel).
    const now = Date.now();
    while (recentNewTabTimes.length && now - recentNewTabTimes[0] > 200) {
      recentNewTabTimes.shift();
    }
    recentNewTabTimes.push(now);
    if (recentNewTabTimes.length > 1) return;

    let parentWin = null;
    try {
      parentWin = await chrome.windows.get(tab.windowId);
    } catch (_) {
      return;
    }
    // Only intercept when a normal Chrome window is actively focused by the user.
    // Agentic flows triggered from a terminal/IDE leave Chrome unfocused.
    if (!parentWin || parentWin.type !== "normal" || !parentWin.focused) return;

    // Brief settle window so foreground CDP Target.createTarget + Page.navigate
    // (which can briefly start on chrome://newtab/ before navigating to a URL)
    // is detected and left untouched instead of being hijacked/closed.
    await sleep(80);
    if (settings.newTabMode === "off" || isReorganizing || internalCreateDepth > 0 || !hasTabGroupsApi()) return;
    if (recentNewTabTimes.length > 1) return;
    let liveTab = null;
    try {
      liveTab = await chrome.tabs.get(tab.id);
    } catch (_) {
      return;
    }
    if (!liveTab || !liveTab.active || liveTab.pinned) return;
    if (typeof liveTab.openerTabId === "number") return;
    if (liveTab.groupId !== undefined && liveTab.groupId !== noneId) return;
    if (!isUserNewTab(liveTab)) return;

    if (settings.newTabMode === "new-group") {
      try {
        await createFreshGroupForTab(tab.id, tab.windowId, "");
      } catch (_) {}
      return;
    }

    // "picker" mode: show blurred in-page overlay over the previous active tab
    // (same UX as Rename Tab!), falling back to in-tab picker on chrome:// pages.
    try {
      await activeTabsReady;
      const [winTabs, winGroups] = await Promise.all([
        chrome.tabs.query({ windowId: tab.windowId }),
        chrome.tabGroups.query({ windowId: tab.windowId }),
      ]);

      // Brand-new empty window (Cmd+N): silently create a fresh group.
      if (winTabs.length <= 1 && winGroups.length === 0) {
        await createFreshGroupForTab(tab.id, tab.windowId, "");
        return;
      }

      const prevTracked = lastActiveTabByWindow.get(tab.windowId);
      let prevTab = null;
      if (prevTracked && prevTracked.id !== tab.id) {
        prevTab = await chrome.tabs.get(prevTracked.id).catch(() => null);
      }

      const prevGroupId = prevTab
        ? (prevTab.groupId ?? noneId)
        : (prevTracked ? prevTracked.groupId : noneId);

      // Prefer the blurred in-page overlay over prevTab when it's injectable (non-PDF).
      if (prevTab && prevTab.id && isOverlayInjectableUrl(prevTab.url || "")) {
        const groups = await getGroupsForWindow(tab.windowId);
        // Re-verify the tab is still an active New Tab before showing picker / removing it.
        const stillNew = await chrome.tabs.get(tab.id).catch(() => null);
        if (!stillNew || !stillNew.active || !isUserNewTab(stillNew)) return;
        const shown = await sendGroupPickerToTab(prevTab.id, {
          type: "DIA_OPEN_GROUP_PICKER",
          purpose: "newtab",
          windowId: tab.windowId,
          prevGroupId,
          groups,
        });
        if (shown) {
          const finalCheck = await chrome.tabs.get(tab.id).catch(() => null);
          if (finalCheck && isUserNewTab(finalCheck)) {
            await chrome.tabs.remove(tab.id).catch(() => {});
          }
          await chrome.tabs.update(prevTab.id, { active: true }).catch(() => {});
          return;
        }
      }

      // Fallback for non-injectable pages (e.g. chrome://, PDF viewer): render inside the new tab.
      const stillNewFallback = await chrome.tabs.get(tab.id).catch(() => null);
      if (!stillNewFallback || !stillNewFallback.active || !isUserNewTab(stillNewFallback)) return;
      const url = chrome.runtime.getURL(
        `group-picker.html?tabId=${encodeURIComponent(tab.id)}&windowId=${encodeURIComponent(tab.windowId)}&prevGroupId=${encodeURIComponent(prevGroupId)}&purpose=newtab`
      );
      await chrome.tabs.update(tab.id, { url, active: true });
    } catch (_) {
      try {
        const stillNewErr = await chrome.tabs.get(tab.id).catch(() => null);
        if (stillNewErr && stillNewErr.active && isUserNewTab(stillNewErr)) {
          await createFreshGroupForTab(tab.id, tab.windowId, "");
        }
      } catch (_) {}
    }
  }

  async function createTabInGroup({ windowId, mode, groupId, customGroupName, url, sessionId }) {
    internalCreateDepth++;
    try {
      const targetWinId = typeof windowId === "number"
        ? windowId
        : (await chrome.windows.getLastFocused()).id;

      let created = null;
      if (sessionId && chrome.sessions && chrome.sessions.restore) {
        const restored = await chrome.sessions.restore(sessionId).catch(() => null);
        created = (restored && restored.tab) || null;
        if (!created && url) {
          created = await chrome.tabs.create({ windowId: targetWinId, url, active: true });
        }
      } else {
        const createOpts = { windowId: targetWinId, active: true };
        if (url) createOpts.url = url;
        created = await chrome.tabs.create(createOpts);
      }
      if (!created || !created.id) return { ok: false, error: "Could not create tab." };

      const tabWinId = typeof created.windowId === "number" ? created.windowId : targetWinId;

      if (hasTabGroupsApi()) {
        if (mode === "new") {
          await createFreshGroupForTab(created.id, tabWinId, customGroupName || "");
        } else if (mode === "group" && typeof groupId === "number") {
          await retryTabOp(() =>
            chrome.tabs.group({
              tabIds: [created.id],
              groupId,
            })
          );
          await retryTabOp(() =>
            chrome.tabGroups.update(groupId, { collapsed: false })
          ).catch(() => {});
        }
      }

      await chrome.tabs.update(created.id, { active: true }).catch(() => {});
      return { ok: true, tabId: created.id };
    } catch (err) {
      return { ok: false, error: (err && err.message) || "Failed to create tab in group." };
    } finally {
      setTimeout(() => { internalCreateDepth = Math.max(0, internalCreateDepth - 1); }, 180);
    }
  }

  async function assignTabToGroup({ tabId, windowId, mode, groupId, customGroupName, replaceWithNewTab }) {
    try {
      const liveTab = await chrome.tabs.get(tabId).catch(() => null);
      if (!liveTab) return { ok: false, error: "Tab no longer exists." };
      const targetWinId = typeof windowId === "number" ? windowId : liveTab.windowId;
      const noneId = tabGroupIdNone();

      if (hasTabGroupsApi()) {
        if (mode === "new") {
          if (liveTab.groupId !== undefined && liveTab.groupId !== noneId) {
            await retryTabOp(() => chrome.tabs.ungroup([tabId])).catch(() => {});
          }
          await createFreshGroupForTab(tabId, targetWinId, customGroupName || "");
        } else if (mode === "group" && typeof groupId === "number") {
          // Grouping directly into target groupId atomically moves the tab to the
          // target group and cleanly dissolves the old group if it was the last tab.
          await retryTabOp(() =>
            chrome.tabs.group({
              tabIds: [tabId],
              groupId,
            })
          );
          await retryTabOp(() =>
            chrome.tabGroups.update(groupId, { collapsed: false })
          ).catch(() => {});
        } else if (mode === "ungrouped") {
          if (liveTab.groupId !== undefined && liveTab.groupId !== noneId) {
            await retryTabOp(() => chrome.tabs.ungroup([tabId])).catch(() => {});
          }
        }
      } else if (mode !== "ungrouped") {
        return { ok: false, permissionRequired: "tabGroups", error: "Tab Groups permission is required." };
      }

      if (replaceWithNewTab) {
        await chrome.tabs.update(tabId, { url: "chrome://newtab", active: true }).catch(() => {});
      } else {
        await chrome.tabs.update(tabId, { active: true }).catch(() => {});
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, error: (err && err.message) || "Failed to assign tab to group." };
    }
  }

  // --- Auto-naming when a fresh "New" tab group navigates ---

  async function aiNameNewGroup(groupId, tab) {
    await settingsReady;
    if (!settings.autoNameNewGroup || !hasTabGroupsApi()) return;
    if (namingInFlight.has(groupId) || isReorganizing) return;
    namingInFlight.add(groupId);
    try {
      const auth = await checkSignedIn();
      if (!auth.allowed) return;

      let group;
      try {
        group = await chrome.tabGroups.get(groupId);
      } catch (_) {
        await unmarkAutoGroup(groupId);
        return;
      }

      // Respect manual renames: only auto-name if still on default placeholder title.
      if (!group || (group.title && group.title !== DEFAULT_NEW_GROUP_TITLE)) {
        await unmarkAutoGroup(groupId);
        return;
      }

      let existingNames = [];
      try {
        const allGroups = await chrome.tabGroups.query({ windowId: tab.windowId });
        existingNames = allGroups
          .map((g) => g.title)
          .filter((t) => t && t !== DEFAULT_NEW_GROUP_TITLE);
      } catch (_) {}

      const prompt = JSON.stringify({
        title: (tab.title || "").slice(0, 120),
        url: shortenUrl(tab.url || ""),
        existingGroups: existingNames,
      });

      const raw = await DiaAPI.complete(
        [{ role: "user", content: prompt }],
        null,
        { purpose: "tabs", tabAction: "autoname" }
      );
      const parsed = extractJsonObject(raw);

      // Re-verify group still exists and wasn't manually renamed while naming ran.
      let latestGroup;
      try {
        latestGroup = await chrome.tabGroups.get(groupId);
      } catch (_) {
        await unmarkAutoGroup(groupId);
        return;
      }
      if (!latestGroup || (latestGroup.title && latestGroup.title !== DEFAULT_NEW_GROUP_TITLE)) {
        await unmarkAutoGroup(groupId);
        return;
      }

      const newGroupName = String(parsed.groupName || "").trim().slice(0, 28);
      if (newGroupName) {
        await retryTabOp(() =>
          chrome.tabGroups.update(groupId, {
            title: newGroupName,
            color: normalizeColor(parsed.color, groupId),
          })
        );
      }
      await unmarkAutoGroup(groupId);

      if (settings.renameTabsOnReorganize && parsed.tabTitle) {
        const liveTab = await chrome.tabs.get(tab.id).catch(() => null);
        if (liveTab && normalizeUrl(liveTab.url) === normalizeUrl(tab.url)) {
          await applyTabTitle(liveTab, parsed.tabTitle, { manual: false });
        }
      }
    } catch (_) {
      // Keep group silently as "New" if offline/rate-limited — user can Reorganize anytime.
    } finally {
      namingInFlight.delete(groupId);
    }
  }

  async function handleTabUpdated(tabId, changeInfo, tab) {
    if (!tab) return;
    await settingsReady;
    const noneId = tabGroupIdNone();

    // Also refresh lastActiveTabByWindow when the active tab navigates or changes group.
    const url = tab.url || "";
    if (
      tab.active && !isNewTab(tab) &&
      !url.startsWith(chrome.runtime.getURL("group-picker.html")) &&
      !url.startsWith(chrome.runtime.getURL("spotlight.html"))
    ) {
      await activeTabsReady;
      lastActiveTabByWindow.set(tab.windowId, {
        id: tab.id,
        groupId: tab.groupId ?? noneId,
        url,
      });
      persistLastActiveTabs();
    }

    // 1. Maintain or release custom tab title on navigation / reload / wake from discard.
    if (changeInfo.status === "complete" && tab.url) {
      const saved = await getSavedTabTitles();
      const entry = saved[String(tabId)];
      if (entry) {
        if (entry.url === normalizeUrl(tab.url)) {
          applyTabTitle(tab, entry.title, { manual: !!entry.manual }).catch(() => {});
        } else {
          removeTabTitleEntry(tabId).catch(() => {});
        }
      }
    }

    // 2. Auto-name a fresh "New" group once its tab loads a real page (OFF by default).
    if (
      settings.autoNameNewGroup &&
      hasTabGroupsApi() &&
      !isReorganizing &&
      changeInfo.status === "complete" &&
      tab.groupId !== undefined &&
      tab.groupId !== noneId &&
      tab.url &&
      /^https?:/i.test(tab.url) &&
      tab.title
    ) {
      const pending = await getPendingAutoGroups();
      if (pending[String(tab.groupId)]) {
        aiNameNewGroup(tab.groupId, tab);
      }
    }
  }

  async function handleTabRemoved(tabId) {
    await removeTabTitleEntry(tabId);
  }

  // --- Full-window Reorganize ---

  async function snapshotWindow(windowId) {
    const [tabs, groups, savedTitles] = await Promise.all([
      chrome.tabs.query({ windowId }),
      hasTabGroupsApi() ? chrome.tabGroups.query({ windowId }) : Promise.resolve([]),
      getSavedTabTitles(),
    ]);
    const groupMap = {};
    for (const g of groups) {
      groupMap[String(g.id)] = {
        title: g.title || "",
        color: g.color || "grey",
        collapsed: !!g.collapsed,
      };
    }
    const sortedTabs = tabs.slice().sort((a, b) => a.index - b.index);
    return {
      windowId,
      savedAt: Date.now(),
      groups: groupMap,
      tabs: sortedTabs.map((t) => ({
        id: t.id,
        index: t.index,
        pinned: !!t.pinned,
        groupId: t.groupId,
        hadCustomTitle: !!savedTitles[String(t.id)],
        customTitle: savedTitles[String(t.id)] ? savedTitles[String(t.id)].title : null,
        customManual: !!(savedTitles[String(t.id)] && savedTitles[String(t.id)].manual),
        originalTitle: (savedTitles[String(t.id)] && savedTitles[String(t.id)].originalTitle) || t.title || "",
        url: t.url || "",
      })),
    };
  }

  async function reorganizeWindow(windowId) {
    if (isReorganizing) {
      return { ok: false, error: "Reorganization already in progress." };
    }
    if (!hasTabGroupsApi()) {
      return {
        ok: false,
        permissionRequired: "tabGroups",
        error: "Tab Groups permission is required to reorganize tabs.",
      };
    }

    isReorganizing = true;
    try {
      await settingsReady;

      // Require signed-in account with remaining free quota or Pro subscription.
      const auth = await checkAuthAndEntitlement();
      if (!auth.allowed) {
        return {
          ok: false,
          authRequired: !!auth.authRequired,
          paywall: !!auth.paywall,
          info: auth.info || {},
          error: auth.error,
        };
      }

      const targetWinId = typeof windowId === "number"
        ? windowId
        : (await chrome.windows.getLastFocused()).id;

      const [allTabs, existingGroups, savedTitles] = await Promise.all([
        chrome.tabs.query({ windowId: targetWinId }),
        chrome.tabGroups.query({ windowId: targetWinId }),
        getSavedTabTitles(),
      ]);

      const sortedTabs = allTabs.slice().sort((a, b) => a.index - b.index);
      const pinnedCount = sortedTabs.filter((t) => t.pinned).length;
      const orgTabs = sortedTabs.filter((t) => !t.pinned);

      if (orgTabs.length === 0) {
        return { ok: false, error: "No unpinned tabs to organize in this window." };
      }

      const activeTab = sortedTabs.find((t) => t.active);
      const activeTabId = activeTab ? activeTab.id : null;

      const snapshot = await snapshotWindow(targetWinId);

      const noneId = tabGroupIdNone();
      const groupTitleById = new Map(existingGroups.map((g) => [g.id, g.title || ""]));
      const tabInputs = orgTabs.map((t) => {
        const saved = savedTitles[String(t.id)];
        const isManual = !!(saved && saved.manual);
        const realTitle = isManual
          ? saved.title
          : ((saved && saved.originalTitle) || t.title || "");
        const curGroup = t.groupId !== undefined && t.groupId !== noneId
          ? (groupTitleById.get(t.groupId) || null)
          : null;
        return {
          id: t.id,
          title: realTitle.slice(0, 120),
          url: shortenUrl(t.url || t.pendingUrl || ""),
          ...(isManual ? { lockedTitle: true } : {}),
          ...(curGroup && curGroup !== DEFAULT_NEW_GROUP_TITLE ? { group: curGroup } : {}),
        };
      });

      const rawResponse = await DiaAPI.complete(
        [{ role: "user", content: JSON.stringify({ tabs: tabInputs }) }],
        null,
        { purpose: "tabs", tabAction: "reorganize" }
      );

      const plan = extractJsonObject(rawResponse);
      if (!plan || !Array.isArray(plan.groups) || plan.groups.length === 0) {
        throw new Error("Returned an invalid grouping plan.");
      }

      const liveTabs = await chrome.tabs.query({ windowId: targetWinId });
      const liveById = new Map(liveTabs.filter((t) => !t.pinned).map((t) => [t.id, t]));
      const usedIds = new Set();

      const validGroups = [];
      for (const g of plan.groups) {
        if (!g || !Array.isArray(g.tabs)) continue;
        const members = [];
        for (const item of g.tabs) {
          const id = typeof item === "number" ? item : Number(item && item.id);
          if (!Number.isInteger(id) || usedIds.has(id) || !liveById.has(id)) continue;
          usedIds.add(id);
          const title = typeof item === "object" && item && item.title ? String(item.title).trim() : "";
          members.push({ id, title, tab: liveById.get(id) });
        }
        if (members.length > 0) {
          validGroups.push({
            name: String(g.name || "Other").trim().slice(0, 28) || "Other",
            color: normalizeColor(g.color, validGroups.length),
            members,
          });
        }
      }

      if (validGroups.length === 0) {
        throw new Error("Plan did not match any open tabs.");
      }

      const undoMap = (await storageGet({ [UNDO_KEY]: {} }))[UNDO_KEY] || {};
      undoMap[String(targetWinId)] = snapshot;
      await storageSet({ [UNDO_KEY]: undoMap });

      let nextIndex = pinnedCount;
      let renamedCount = 0;
      let unrenameableCount = 0;
      let organizedTabsCount = 0;
      const summaryGroups = [];

      for (const grp of validGroups) {
        // Re-check live tabs before mutating this group so a tab closed mid-reorganize
        // never throws uncaught and leaves the window half-mutated without Undo.
        const currentWinTabs = await chrome.tabs.query({ windowId: targetWinId }).catch(() => []);
        const currentById = new Map(currentWinTabs.filter((t) => !t.pinned).map((t) => [t.id, t]));
        const liveMembers = grp.members
          .filter((m) => currentById.has(m.id))
          .map((m) => ({ ...m, tab: currentById.get(m.id) }));
        if (liveMembers.length === 0) continue;

        const ids = liveMembers.map((m) => m.id);
        try {
          await retryTabOp(() => chrome.tabs.ungroup(ids));
        } catch (_) {}

        const movedIds = [];
        for (const id of ids) {
          try {
            await retryTabOp(() => chrome.tabs.move(id, { index: nextIndex }));
            nextIndex++;
            movedIds.push(id);
          } catch (_) {}
        }
        if (movedIds.length === 0) continue;

        let newGroupId;
        try {
          newGroupId = await retryTabOp(() =>
            chrome.tabs.group({
              tabIds: movedIds,
              createProperties: { windowId: targetWinId },
            })
          );
          await retryTabOp(() =>
            chrome.tabGroups.update(newGroupId, {
              title: grp.name,
              color: grp.color,
              collapsed: false,
            })
          );
          await unmarkAutoGroup(newGroupId);
        } catch (_) {
          continue;
        }

        const movedSet = new Set(movedIds);
        if (settings.renameTabsOnReorganize) {
          await Promise.all(
            liveMembers
              .filter((m) => movedSet.has(m.id))
              .map(async (m) => {
                const prev = savedTitles[String(m.id)];
                if (prev && prev.manual) return; // Keep user's manual rename intact
                if (!m.title) return;
                const ok = await applyTabTitle(m.tab, m.title, { manual: false });
                if (ok) renamedCount++;
                else unrenameableCount++;
              })
          );
        }

        organizedTabsCount += movedIds.length;
        summaryGroups.push({
          name: grp.name,
          color: grp.color,
          count: movedIds.length,
        });
      }

      if (summaryGroups.length === 0) {
        return { ok: false, error: "Could not group the open tabs." };
      }

      if (activeTabId) {
        await chrome.tabs.update(activeTabId, { active: true }).catch(() => {});
      }

      return {
        ok: true,
        windowId: targetWinId,
        groupCount: summaryGroups.length,
        tabCount: organizedTabsCount,
        renamedCount,
        unrenameableCount,
        groups: summaryGroups,
      };
    } catch (err) {
      if (err && err.paywall) {
        return {
          ok: false,
          paywall: true,
          info: err.info || {},
          error: err.message || "Free queries used up.",
        };
      }
      return {
        ok: false,
        error: (err && err.message) || "Failed to reorganize tabs.",
      };
    } finally {
      isReorganizing = false;
    }
  }

  async function undoReorganize(windowId) {
    if (isReorganizing) return { ok: false, error: "Reorganization in progress." };
    if (!hasTabGroupsApi()) {
      return { ok: false, permissionRequired: "tabGroups", error: "Tab Groups permission is required." };
    }
    isReorganizing = true;
    try {
      const targetWinId = typeof windowId === "number"
        ? windowId
        : (await chrome.windows.getLastFocused()).id;

      const undoMap = (await storageGet({ [UNDO_KEY]: {} }))[UNDO_KEY] || {};
      const snap = undoMap[String(targetWinId)];
      if (!snap || !Array.isArray(snap.tabs)) {
        return { ok: false, error: "Nothing to undo for this window." };
      }

      const liveTabs = await chrome.tabs.query({ windowId: targetWinId });
      const liveById = new Map(liveTabs.map((t) => [t.id, t]));
      const activeTab = liveTabs.find((t) => t.active);
      const noneId = tabGroupIdNone();

      const unpinnedSnapTabs = snap.tabs
        .filter((t) => !t.pinned && liveById.has(t.id))
        .sort((a, b) => a.index - b.index);

      const liveUnpinnedIds = unpinnedSnapTabs.map((t) => t.id);
      if (liveUnpinnedIds.length > 0) {
        try {
          await retryTabOp(() => chrome.tabs.ungroup(liveUnpinnedIds));
        } catch (_) {}
      }

      for (const t of unpinnedSnapTabs) {
        try {
          await retryTabOp(() => chrome.tabs.move(t.id, { index: t.index }));
        } catch (_) {}
      }

      const tabsByOldGroup = new Map();
      for (const t of unpinnedSnapTabs) {
        if (t.groupId !== undefined && t.groupId !== noneId) {
          const key = String(t.groupId);
          if (!tabsByOldGroup.has(key)) tabsByOldGroup.set(key, []);
          tabsByOldGroup.get(key).push(t.id);
        }
      }

      for (const [oldGroupId, ids] of tabsByOldGroup.entries()) {
        try {
          const newGid = await retryTabOp(() =>
            chrome.tabs.group({
              tabIds: ids,
              createProperties: { windowId: targetWinId },
            })
          );
          const meta = snap.groups[oldGroupId];
          if (meta) {
            await retryTabOp(() =>
              chrome.tabGroups.update(newGid, {
                title: meta.title || "",
                color: normalizeColor(meta.color, 0),
                collapsed: !!meta.collapsed,
              })
            );
          }
        } catch (_) {}
      }

      for (const t of unpinnedSnapTabs) {
        const live = liveById.get(t.id);
        if (!live) continue;
        if (t.hadCustomTitle && t.customTitle) {
          await applyTabTitle(live, t.customTitle, { manual: !!t.customManual });
        } else {
          await clearTabTitle(t.id);
        }
      }

      if (activeTab && liveById.has(activeTab.id)) {
        await chrome.tabs.update(activeTab.id, { active: true }).catch(() => {});
      }

      delete undoMap[String(targetWinId)];
      await storageSet({ [UNDO_KEY]: undoMap });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: (err && err.message) || "Undo failed." };
    } finally {
      isReorganizing = false;
    }
  }

  async function getNewTabMode() {
    await settingsReady;
    return settings.newTabMode;
  }

  globalThis.TabOrganizer = {
    handleTabCreated,
    handleTabActivated,
    handleTabUpdated,
    handleTabRemoved,
    handleWindowRemoved,
    openMoveTabOverlay,
    createTabInGroup,
    assignTabToGroup,
    getGroupsForWindow,
    getNewTabMode,
    hasTabGroupsApi,
    tabGroupIdNone,
    isOverlayInjectableUrl,
    reorganizeWindow,
    undoReorganize,
    renameTab,
    getTabTitleInfo,
    resetTabTitles,
    checkAuthAndEntitlement,
    shortenUrl,
    extractJsonObject,
  };
})();
