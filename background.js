importScripts("api.js", "tab-organizer.js", "spotlight.js");

chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });

let panelOpenMode = "text"; // "keywords" | "text" | "manual"
let spotlightEnabled = true;
let bgSettingsLoaded = false;

const bgSettingsReady = new Promise((resolve) => {
  chrome.storage.sync.get({ panelOpenMode: "text", spotlightEnabled: true }, (items) => {
    if (!chrome.runtime.lastError && items) {
      if (items.panelOpenMode) panelOpenMode = items.panelOpenMode;
      spotlightEnabled = items.spotlightEnabled !== false;
    }
    bgSettingsLoaded = true;
    resolve();
  });
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "sync") {
    if (changes.panelOpenMode) {
      panelOpenMode = changes.panelOpenMode.newValue || "text";
    }
    if (changes.spotlightEnabled) {
      spotlightEnabled = changes.spotlightEnabled.newValue !== false;
    }
  }
});

let spotlightPopupWinId = null;
let renamePopupWinId = null;

const EXT_ORIGIN_PREFIX = chrome.runtime.getURL("");
const PENDING_TTL_MS = 15000;
const PDF_TABS_KEY = "dia_pdf_tabs";

let pendingSeq = 0;
const pendingSelectionByTab = new Map(); // tabId -> { payload, createdAt }
const pendingRenameByTab = new Map(); // tabId -> { payload, createdAt }
const pdfTabIds = new Set();

function isExtensionPageSender(sender) {
  return !!(
    sender &&
    sender.id === chrome.runtime.id &&
    typeof sender.url === "string" &&
    sender.url.startsWith(EXT_ORIGIN_PREFIX)
  );
}

function resolveSenderWindowId(sender, message) {
  if (isExtensionPageSender(sender) && typeof message.windowId === "number" && Number.isFinite(message.windowId)) {
    return message.windowId;
  }
  return sender && sender.tab && typeof sender.tab.windowId === "number"
    ? sender.tab.windowId
    : null;
}

function resolveSenderTabId(sender, message) {
  if (isExtensionPageSender(sender) && typeof message.tabId === "number" && Number.isFinite(message.tabId)) {
    return message.tabId;
  }
  return sender && sender.tab && typeof sender.tab.id === "number"
    ? sender.tab.id
    : null;
}

function stripHash(url) {
  if (!url) return "";
  try {
    const u = new URL(url);
    u.hash = "";
    return u.toString();
  } catch (_) {
    return String(url).split("#")[0];
  }
}

function persistPdfTabIds() {
  if (!chrome.storage || !chrome.storage.session) return;
  chrome.storage.session.set({ [PDF_TABS_KEY]: Array.from(pdfTabIds) }, () => {
    void chrome.runtime.lastError;
  });
}

if (chrome.storage && chrome.storage.session) {
  chrome.storage.session.get({ [PDF_TABS_KEY]: [] }, (res) => {
    if (!chrome.runtime.lastError && res && Array.isArray(res[PDF_TABS_KEY])) {
      for (const id of res[PDF_TABS_KEY]) {
        if (typeof id === "number") pdfTabIds.add(id);
      }
    }
  });
}

function markPdfTab(tabId) {
  if (typeof tabId !== "number") return;
  if (!pdfTabIds.has(tabId)) {
    pdfTabIds.add(tabId);
    persistPdfTabIds();
  }
}

function clearPdfTab(tabId) {
  if (pdfTabIds.delete(tabId)) persistPdfTabIds();
}

function relay(message) {
  chrome.runtime.sendMessage(message).catch(() => {});
}

function openSidePanelWithSelection(tab, selectionMsg) {
  if (!tab || !tab.id) return Promise.resolve(false);
  const tabId = tab.id;
  const selectionId = `${Date.now()}-${++pendingSeq}`;
  const payload = {
    ...selectionMsg,
    type: "TEXT_SELECTED",
    tabId,
    selectionId,
    relayed: true,
  };
  pendingSelectionByTab.set(tabId, { payload, createdAt: Date.now() });

  // Must be called synchronously inside the user gesture.
  return chrome.sidePanel.open({ tabId }).then(() => {
    const cur = pendingSelectionByTab.get(tabId);
    if (!cur || cur.payload.selectionId !== selectionId) return true;
    return chrome.runtime.sendMessage(payload).then((res) => {
      if (res && res.handled) {
        const latest = pendingSelectionByTab.get(tabId);
        if (latest && latest.payload.selectionId === selectionId) {
          pendingSelectionByTab.delete(tabId);
        }
      }
      return true;
    }).catch(() => true);
  }).catch(() => {
    const latest = pendingSelectionByTab.get(tabId);
    if (latest && latest.payload.selectionId === selectionId) {
      pendingSelectionByTab.delete(tabId);
    }
    return false;
  });
}

function replyAsync(fn, sendResponse) {
  Promise.resolve()
    .then(fn)
    .then(
      (res) => {
        try { sendResponse(res); } catch (_) {}
      },
      (err) => {
        try { sendResponse({ ok: false, error: (err && err.message) || String(err) }); } catch (_) {}
      }
    );
  return true;
}

// Content scripts only auto-inject into pages loaded AFTER install. Inject into
// already-open tabs on install/update so select-to-look-up and tab shortcuts
// work without a manual refresh. content.js guards against double-binding.
const INJECTABLE = /^(https?|file):/i;

async function injectIntoOpenTabs() {
  let tabs = [];
  try { tabs = await chrome.tabs.query({}); } catch (_) { return; }
  for (const tab of tabs) {
    if (!tab.id || !INJECTABLE.test(tab.url || "")) continue;
    chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      files: ["content.js"],
    }).catch(() => {});
  }
}

function setupContextMenus() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: "ask-dia",
      title: 'Look up "%s" with Dia',
      contexts: ["selection"],
    });
    chrome.contextMenus.create({
      id: "rename-tab",
      title: "Rename this tab…",
      contexts: ["page", "action"],
    });
    chrome.contextMenus.create({
      id: "move-tab-to-group",
      title: "Move tab to group…",
      contexts: ["page", "action"],
    });
    chrome.contextMenus.create({
      id: "reorganize-tabs",
      title: "Reorganize tabs with Dia",
      contexts: ["action"],
    });
  });
}

chrome.runtime.onInstalled.addListener(() => {
  setupContextMenus();
  injectIntoOpenTabs();
});

async function openRenamePopup(tabId) {
  if (renamePopupWinId !== null) {
    await chrome.windows.remove(renamePopupWinId).catch(() => {});
    renamePopupWinId = null;
  }
  try {
    const win = await chrome.windows.create({
      url: chrome.runtime.getURL(`sidepanel.html?renameTabId=${encodeURIComponent(tabId)}`),
      type: "popup",
      width: 380,
      height: 320,
      focused: true,
    });
    renamePopupWinId = win ? win.id : null;
    return { ok: !!win, usedRenamePopup: !!win };
  } catch (_) {
    return { ok: false, error: "Could not open rename dialog for this tab." };
  }
}

function openRenameInSidePanel(tabId) {
  const renameId = `${Date.now()}-${++pendingSeq}`;
  const payload = { type: "OPEN_RENAME_TAB", tabId, renameId, relayed: true };
  pendingRenameByTab.set(tabId, { payload, createdAt: Date.now() });

  // Call chrome.sidePanel.open synchronously to preserve the user gesture;
  // if Chrome rejects (e.g. gesture expired after awaiting a non-.pdf PDF check),
  // fall back to a dedicated rename popup window.
  return chrome.sidePanel.open({ tabId }).then(() => {
    const cur = pendingRenameByTab.get(tabId);
    if (!cur || cur.payload.renameId !== renameId) {
      return { ok: true, usedSidePanel: true };
    }
    return chrome.runtime.sendMessage(payload).then((res) => {
      if (res && res.handled) {
        const latest = pendingRenameByTab.get(tabId);
        if (latest && latest.payload.renameId === renameId) {
          pendingRenameByTab.delete(tabId);
        }
      }
      return { ok: true, usedSidePanel: true };
    }).catch(() => ({ ok: true, usedSidePanel: true }));
  }).catch(() => {
    const latest = pendingRenameByTab.get(tabId);
    if (latest && latest.payload.renameId === renameId) {
      pendingRenameByTab.delete(tabId);
    }
    return openRenamePopup(tabId);
  });
}

function triggerRenameTab(tab) {
  if (!tab || !tab.id) return Promise.resolve({ ok: false });

  // Non-injectable pages (chrome://, extension pages, Web Store, .pdf, or known PDF tabs):
  // call sidePanel.open synchronously BEFORE any await so Chrome keeps the user gesture.
  if (!TabOrganizer.isOverlayInjectableUrl(tab.url || "") || pdfTabIds.has(tab.id)) {
    return openRenameInSidePanel(tab.id);
  }

  return (async () => {
    const info = await TabOrganizer.getTabTitleInfo(tab.id);
    const payload = {
      type: "DIA_PROMPT_RENAME_TAB",
      currentTitle: (info && info.currentTitle) || tab.title || "",
      originalTitle: (info && info.originalTitle) || tab.title || "",
      hasCustomTitle: !!(info && info.hasCustomTitle),
    };

    try {
      const res = await chrome.tabs.sendMessage(tab.id, payload);
      if (res && res.ok) return { ok: true };
      if (res && res.isPdf) markPdfTab(tab.id);
    } catch (_) {
      try {
        await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          files: ["content.js"],
        });
        const res = await chrome.tabs.sendMessage(tab.id, payload);
        if (res && res.ok) return { ok: true };
        if (res && res.isPdf) markPdfTab(tab.id);
      } catch (_) {}
    }

    // Fallback (e.g. PDF without .pdf extension or restricted host)
    return openRenameInSidePanel(tab.id);
  })();
}

async function openSpotlightPopup({ windowId, tabId, scope, query } = {}) {
  if (spotlightPopupWinId !== null) {
    try {
      const existing = await chrome.windows.get(spotlightPopupWinId);
      if (existing) {
        if (!scope && !query) {
          await chrome.windows.remove(spotlightPopupWinId).catch(() => {});
          spotlightPopupWinId = null;
          return true;
        }
        await chrome.windows.remove(spotlightPopupWinId).catch(() => {});
        spotlightPopupWinId = null;
      }
    } catch (_) {
      spotlightPopupWinId = null;
    }
  }

  const params = new URLSearchParams();
  if (typeof windowId === "number") params.set("windowId", String(windowId));
  if (typeof tabId === "number") params.set("tabId", String(tabId));
  if (scope) params.set("scope", scope);
  if (query) params.set("q", query);

  try {
    const win = await chrome.windows.create({
      url: chrome.runtime.getURL("spotlight.html?" + params.toString()),
      type: "popup",
      width: 640,
      height: 560,
      focused: true,
    });
    spotlightPopupWinId = win ? win.id : null;
    return !!win;
  } catch (_) {
    return false;
  }
}

async function triggerSpotlight(tab, opts) {
  await bgSettingsReady;
  if (!spotlightEnabled) return false;

  let targetTab = tab;
  if (!targetTab || !targetTab.id) {
    const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
    targetTab = active;
  }

  if (!opts?.forcePopup && targetTab && targetTab.id && TabOrganizer.isOverlayInjectableUrl(targetTab.url || "")) {
    try {
      const res = await chrome.tabs.sendMessage(targetTab.id, { type: "DIA_OPEN_SPOTLIGHT" });
      if (res && res.ok) return true;
    } catch (_) {
      try {
        await chrome.scripting.executeScript({
          target: { tabId: targetTab.id },
          files: ["content.js"],
        });
        const res = await chrome.tabs.sendMessage(targetTab.id, { type: "DIA_OPEN_SPOTLIGHT" });
        if (res && res.ok) return true;
      } catch (_) {}
    }
  }

  // Fallback for chrome://, chrome-extension:// (including options.html), Chrome Web Store, PDFs,
  // or when requesting optional permissions via the extension popup.
  const winId = targetTab && typeof targetTab.windowId === "number"
    ? targetTab.windowId
    : (await chrome.windows.getLastFocused().then((w) => w && w.id).catch(() => undefined));
  return openSpotlightPopup({
    windowId: winId,
    tabId: targetTab && targetTab.id,
    scope: opts && opts.scope,
    query: opts && opts.query,
  });
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === "ask-dia" && tab && tab.id) {
    openSidePanelWithSelection(tab, {
      text: info.selectionText,
      pageUrl: tab.url,
      pageTitle: tab.title,
      manual: true,
    });
    return;
  }

  if (info.menuItemId === "rename-tab" && tab && tab.id) {
    triggerRenameTab(tab).catch(() => {});
    return;
  }

  if (info.menuItemId === "move-tab-to-group" && tab && tab.id) {
    TabOrganizer.openMoveTabOverlay(tab).catch(() => {});
    return;
  }

  if (info.menuItemId === "reorganize-tabs") {
    TabOrganizer.reorganizeWindow(tab ? tab.windowId : undefined).catch(() => {});
  }
});

// --- Rex-style tab grouping listeners ---

chrome.tabs.onCreated.addListener((tab) => {
  TabOrganizer.handleTabCreated(tab);
});

chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  TabOrganizer.handleTabActivated(tabId, windowId);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.url || changeInfo.status === "loading") {
    pendingSelectionByTab.delete(tabId);
    pendingRenameByTab.delete(tabId);
    clearPdfTab(tabId);
  }
  TabOrganizer.handleTabUpdated(tabId, changeInfo, tab);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  pendingSelectionByTab.delete(tabId);
  pendingRenameByTab.delete(tabId);
  clearPdfTab(tabId);
  TabOrganizer.handleTabRemoved(tabId);
});

chrome.windows.onRemoved.addListener((windowId) => {
  if (windowId === spotlightPopupWinId) spotlightPopupWinId = null;
  if (windowId === renamePopupWinId) renamePopupWinId = null;
  TabOrganizer.handleWindowRemoved(windowId);
});

// --- Rex-style tab navigation (Ctrl+Cmd+Up/Down & Ctrl+Opt+Up/Down) ---

async function switchTab(direction, senderTab) {
  try {
    const windowId = senderTab && typeof senderTab.windowId === "number"
      ? senderTab.windowId
      : (await chrome.windows.getLastFocused()).id;

    const tabs = await chrome.tabs.query({ windowId });
    if (!tabs || tabs.length < 2) return;
    tabs.sort((a, b) => a.index - b.index);

    const activeIdx = tabs.findIndex((t) => t.active);
    if (activeIdx === -1) return;

    // Guard against double-switching if Chrome's native macOS menu shortcut
    // already handled this keystroke and moved focus away from senderTab.
    if (senderTab && tabs[activeIdx].id !== senderTab.id) return;

    const step = direction < 0 ? -1 : 1;
    const nextIdx = (activeIdx + step + tabs.length) % tabs.length;
    await chrome.tabs.update(tabs[nextIdx].id, { active: true });
  } catch (_) {}
}

chrome.commands.onCommand.addListener((command, tab) => {
  if (command === "next-tab") {
    switchTab(1);
  } else if (command === "prev-tab") {
    switchTab(-1);
  } else if (command === "reorganize-tabs") {
    TabOrganizer.reorganizeWindow(tab ? tab.windowId : undefined).catch(() => {});
  } else if (command === "rename-tab") {
    // Use the tab passed synchronously to onCommand so sidePanel.open preserves user gesture.
    if (tab && tab.id) {
      triggerRenameTab(tab).catch(() => {});
    } else {
      chrome.tabs.query({ active: true, lastFocusedWindow: true }).then(([active]) => {
        if (active && active.id) return triggerRenameTab(active);
      }).catch(() => {});
    }
  } else if (command === "move-tab-to-group") {
    if (tab && tab.id) {
      TabOrganizer.openMoveTabOverlay(tab).catch(() => {});
    } else {
      chrome.tabs.query({ active: true, lastFocusedWindow: true }).then(([active]) => {
        if (active && active.id) return TabOrganizer.openMoveTabOverlay(active);
      }).catch(() => {});
    }
  } else if (command === "spotlight-search") {
    triggerSpotlight(tab || null).catch(() => {});
  }
});

// --- Message routing ---

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.type) return;

  if (message.type === "SWITCH_TAB") {
    switchTab(message.direction, sender.tab || null);
    return;
  }

  if (message.type === "SIDEPANEL_READY") {
    if (!isExtensionPageSender(sender)) return;
    const tabId = typeof message.tabId === "number" && Number.isFinite(message.tabId)
      ? message.tabId
      : null;
    return replyAsync(async () => {
      if (tabId === null) return { ok: true, selection: null, rename: null };
      const now = Date.now();
      let selection = null;
      const selEntry = pendingSelectionByTab.get(tabId);
      if (selEntry) {
        pendingSelectionByTab.delete(tabId);
        if (now - selEntry.createdAt <= PENDING_TTL_MS) {
          const tab = await chrome.tabs.get(tabId).catch(() => null);
          const urlMatches = !selEntry.payload.pageUrl || !tab || !tab.url ||
            stripHash(tab.url) === stripHash(selEntry.payload.pageUrl);
          if (tab && urlMatches) {
            selection = selEntry.payload;
          }
        }
      }
      let rename = null;
      const renEntry = pendingRenameByTab.get(tabId);
      if (renEntry) {
        pendingRenameByTab.delete(tabId);
        if (now - renEntry.createdAt <= PENDING_TTL_MS) {
          const tab = await chrome.tabs.get(tabId).catch(() => null);
          if (tab) rename = renEntry.payload;
        }
      }
      return { ok: true, selection, rename };
    }, sendResponse);
  }

  if (message.type === "REORGANIZE_TABS") {
    const winId = resolveSenderWindowId(sender, message);
    return replyAsync(() => TabOrganizer.reorganizeWindow(winId ?? undefined), sendResponse);
  }

  if (message.type === "UNDO_REORGANIZE") {
    const winId = resolveSenderWindowId(sender, message);
    return replyAsync(() => TabOrganizer.undoReorganize(winId ?? undefined), sendResponse);
  }

  if (message.type === "RESET_TAB_TITLES") {
    const winId = resolveSenderWindowId(sender, message);
    return replyAsync(() => TabOrganizer.resetTabTitles(winId ?? undefined), sendResponse);
  }

  if (message.type === "RENAME_TAB") {
    const targetTabId = resolveSenderTabId(sender, message);
    return replyAsync(
      () => TabOrganizer.renameTab(targetTabId ?? undefined, message.title, message.originalTitle),
      sendResponse
    );
  }

  if (message.type === "GET_TAB_TITLE_INFO") {
    const targetTabId = resolveSenderTabId(sender, message);
    return replyAsync(() => TabOrganizer.getTabTitleInfo(targetTabId ?? undefined), sendResponse);
  }

  if (message.type === "TRIGGER_RENAME_TAB") {
    if (sender.tab && sender.tab.id) {
      const p = triggerRenameTab(sender.tab);
      return replyAsync(() => p, sendResponse);
    }
    return replyAsync(async () => {
      const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (active && active.id) return triggerRenameTab(active);
      return { ok: false, error: "No active tab." };
    }, sendResponse);
  }

  if (message.type === "ASSIGN_TAB_TO_GROUP") {
    const tabId = resolveSenderTabId(sender, message);
    const windowId = resolveSenderWindowId(sender, message);
    return replyAsync(
      () => TabOrganizer.assignTabToGroup({
        ...message,
        tabId: tabId ?? undefined,
        windowId: windowId ?? undefined,
      }),
      sendResponse
    );
  }

  if (message.type === "CREATE_TAB_IN_GROUP") {
    const windowId = resolveSenderWindowId(sender, message);
    return replyAsync(
      () => TabOrganizer.createTabInGroup({ ...message, windowId: windowId ?? undefined }),
      sendResponse
    );
  }

  if (message.type === "TRIGGER_SPOTLIGHT") {
    return replyAsync(async () => {
      const ok = await triggerSpotlight(sender.tab || null);
      return { ok };
    }, sendResponse);
  }

  if (message.type === "OPEN_SPOTLIGHT_POPUP") {
    return replyAsync(async () => {
      const ok = await triggerSpotlight(sender.tab || null, {
        forcePopup: true,
        scope: message.scope || "",
        query: message.query || "",
      });
      return { ok };
    }, sendResponse);
  }

  if (message.type === "SPOTLIGHT_QUERY") {
    const currentWindowId = resolveSenderWindowId(sender, message);
    const currentTabId = resolveSenderTabId(sender, message);
    return replyAsync(() => Spotlight.querySpotlight({
      query: message.query || "",
      scope: message.scope || "all",
      currentWindowId,
      currentTabId,
    }), sendResponse);
  }

  if (message.type === "SPOTLIGHT_OPEN") {
    const winId = resolveSenderWindowId(sender, message);
    return replyAsync(() => Spotlight.openSpotlightResult(message.item, winId), sendResponse);
  }

  if (message.type === "SPOTLIGHT_PREPARE_OPEN") {
    const resolvedWinId = resolveSenderWindowId(sender, message);
    const resolvedTabId = resolveSenderTabId(sender, message);
    const fromExtPage = isExtensionPageSender(sender);
    return replyAsync(async () => {
      const item = message.item;
      const winId = resolvedWinId !== null
        ? resolvedWinId
        : (await chrome.windows.getLastFocused()).id;
      // Already-open tab: switch immediately, no group picker needed.
      if (!item || item.kind === "tab") {
        const res = await Spotlight.openSpotlightResult(item, winId);
        return { needsGroupPicker: false, ...res };
      }
      // If New Tab mode is "picker" and tabGroups is granted, hand back the window's groups.
      const newTabMode = await TabOrganizer.getNewTabMode();
      if (newTabMode === "picker" && TabOrganizer.hasTabGroupsApi()) {
        const dest = Spotlight.resolveItemDestination(item);
        if (dest) {
          const groups = await TabOrganizer.getGroupsForWindow(winId);
          let prevGroupId = TabOrganizer.tabGroupIdNone();
          if (!fromExtPage && sender.tab && sender.tab.groupId !== undefined) {
            prevGroupId = sender.tab.groupId;
          } else if (resolvedTabId !== null) {
            const targetTab = await chrome.tabs.get(resolvedTabId).catch(() => null);
            if (targetTab && targetTab.groupId !== undefined) prevGroupId = targetTab.groupId;
          }
          return {
            needsGroupPicker: true,
            windowId: winId,
            prevGroupId,
            groups,
            pendingOpen: dest,
          };
        }
      }
      const res = await Spotlight.openSpotlightResult(item, winId);
      return { needsGroupPicker: false, ...res };
    }, sendResponse);
  }

  if (message.type === "OPEN_MOVE_TAB_PICKER") {
    const winId = resolveSenderWindowId(sender, message);
    return replyAsync(async () => {
      const query = typeof winId === "number"
        ? { active: true, windowId: winId }
        : { active: true, lastFocusedWindow: true };
      const [active] = await chrome.tabs.query(query);
      if (!active || !active.id) return { ok: false, error: "No active tab." };
      const ok = await TabOrganizer.openMoveTabOverlay(active);
      return { ok };
    }, sendResponse);
  }

  if (!sender.tab) return;

  if (message.type === "DIA_PDF_TAB") {
    markPdfTab(sender.tab.id);
    return;
  }

  if (message.type === "TEXT_SELECTED") {
    if (!message.manual && bgSettingsLoaded && panelOpenMode === "manual") return;
    openSidePanelWithSelection(sender.tab, {
      text: message.text,
      xpath: message.xpath,
      pageUrl: sender.tab.url,
      pageTitle: sender.tab.title,
      manual: !!message.manual,
    });
    return;
  }

  if (
    message.type === "INPUT_CHAR" ||
    message.type === "INPUT_BACKSPACE" ||
    message.type === "INPUT_SUBMIT" ||
    message.type === "CAPTURE_END"
  ) {
    relay({ ...message, tabId: sender.tab.id, relayed: true });
  }
});
