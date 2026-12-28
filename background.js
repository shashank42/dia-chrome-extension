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

function relay(message) {
  chrome.runtime.sendMessage(message).catch(() => {});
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

function openRenameInSidePanel(tabId) {
  return chrome.sidePanel.open({ tabId }).then(() => {
    setTimeout(() => {
      relay({ type: "OPEN_RENAME_TAB", tabId, relayed: true });
    }, 250);
    return { ok: true, usedSidePanel: true };
  }).catch(() => ({ ok: false, fallbackSidePanel: true }));
}

function triggerRenameTab(tab) {
  if (!tab || !tab.id) return Promise.resolve({ ok: false });

  // Non-injectable pages (chrome://, extension pages, Web Store, .pdf):
  // call sidePanel.open synchronously BEFORE any await so Chrome keeps the user gesture.
  if (!TabOrganizer.isOverlayInjectableUrl(tab.url || "")) {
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
    } catch (_) {
      try {
        await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          files: ["content.js"],
        });
        const res = await chrome.tabs.sendMessage(tab.id, payload);
        if (res && res.ok) return { ok: true };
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
    chrome.sidePanel.open({ tabId: tab.id }).then(() => {
      setTimeout(() => {
        relay({
          type: "TEXT_SELECTED",
          text: info.selectionText,
          pageUrl: tab.url,
          pageTitle: tab.title,
          manual: true,
          relayed: true,
        });
      }, 300);
    }).catch(() => {});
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
  TabOrganizer.handleTabUpdated(tabId, changeInfo, tab);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  TabOrganizer.handleTabRemoved(tabId);
});

chrome.windows.onRemoved.addListener((windowId) => {
  if (windowId === spotlightPopupWinId) spotlightPopupWinId = null;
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

  if (message.type === "REORGANIZE_TABS") {
    return replyAsync(() => TabOrganizer.reorganizeWindow(message.windowId), sendResponse);
  }

  if (message.type === "UNDO_REORGANIZE") {
    return replyAsync(() => TabOrganizer.undoReorganize(message.windowId), sendResponse);
  }

  if (message.type === "RESET_TAB_TITLES") {
    return replyAsync(() => TabOrganizer.resetTabTitles(message.windowId), sendResponse);
  }

  if (message.type === "RENAME_TAB") {
    const targetTabId = typeof message.tabId === "number"
      ? message.tabId
      : (sender.tab ? sender.tab.id : undefined);
    return replyAsync(
      () => TabOrganizer.renameTab(targetTabId, message.title, message.originalTitle),
      sendResponse
    );
  }

  if (message.type === "GET_TAB_TITLE_INFO") {
    return replyAsync(() => TabOrganizer.getTabTitleInfo(message.tabId), sendResponse);
  }

  if (message.type === "TRIGGER_RENAME_TAB") {
    return replyAsync(async () => {
      if (sender.tab && sender.tab.id) {
        return triggerRenameTab(sender.tab);
      }
      const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (active && active.id) return triggerRenameTab(active);
      return { ok: false, error: "No active tab." };
    }, sendResponse);
  }

  if (message.type === "ASSIGN_TAB_TO_GROUP") {
    return replyAsync(() => TabOrganizer.assignTabToGroup(message), sendResponse);
  }

  if (message.type === "CREATE_TAB_IN_GROUP") {
    return replyAsync(() => TabOrganizer.createTabInGroup(message), sendResponse);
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
    return replyAsync(() => Spotlight.querySpotlight({
      query: message.query || "",
      scope: message.scope || "all",
      currentWindowId: sender.tab
        ? sender.tab.windowId
        : (typeof message.windowId === "number" ? message.windowId : null),
      currentTabId: sender.tab
        ? sender.tab.id
        : (typeof message.tabId === "number" ? message.tabId : null),
    }), sendResponse);
  }

  if (message.type === "SPOTLIGHT_OPEN") {
    const winId = sender.tab ? sender.tab.windowId : (typeof message.windowId === "number" ? message.windowId : null);
    return replyAsync(() => Spotlight.openSpotlightResult(message.item, winId), sendResponse);
  }

  if (message.type === "SPOTLIGHT_PREPARE_OPEN") {
    return replyAsync(async () => {
      const item = message.item;
      const winId = sender.tab
        ? sender.tab.windowId
        : (typeof message.windowId === "number"
          ? message.windowId
          : (await chrome.windows.getLastFocused()).id);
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
          const prevGroupId = sender.tab && sender.tab.groupId !== undefined
            ? sender.tab.groupId
            : TabOrganizer.tabGroupIdNone();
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
    return replyAsync(async () => {
      const query = typeof message.windowId === "number"
        ? { active: true, windowId: message.windowId }
        : { active: true, lastFocusedWindow: true };
      const [active] = await chrome.tabs.query(query);
      if (!active || !active.id) return { ok: false, error: "No active tab." };
      const ok = await TabOrganizer.openMoveTabOverlay(active);
      return { ok };
    }, sendResponse);
  }

  if (!sender.tab) return;

  if (message.type === "TEXT_SELECTED") {
    const handleTextSelected = () => {
      if (!message.manual && panelOpenMode === "manual") return;
      message.pageUrl = sender.tab.url;
      message.pageTitle = sender.tab.title;
      chrome.sidePanel.open({ tabId: sender.tab.id }).then(() => {
        relay({ ...message, relayed: true });
      }).catch(() => {});
    };
    if (bgSettingsLoaded) {
      handleTextSelected();
    } else {
      bgSettingsReady.then(handleTextSelected).catch(() => {});
    }
    return;
  }

  if (
    message.type === "INPUT_CHAR" ||
    message.type === "INPUT_BACKSPACE" ||
    message.type === "INPUT_SUBMIT" ||
    message.type === "CAPTURE_END"
  ) {
    relay({ ...message, relayed: true });
  }
});
