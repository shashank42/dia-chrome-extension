const form = document.getElementById("settings-form");
const systemPromptEl = document.getElementById("systemPrompt");
const statusEl = document.getElementById("status");
const modeGroup = document.getElementById("panel-open-mode");
const modeDescEl = document.getElementById("panel-mode-desc");
const newTabModeGroup = document.getElementById("new-tab-mode");
const newTabModeDescEl = document.getElementById("new-tab-mode-desc");
const toggleAutoName = document.getElementById("toggle-auto-name");
const toggleRenameTabs = document.getElementById("toggle-rename-tabs");
const toggleSpotlight = document.getElementById("toggle-spotlight");
const reorganizeNowBtn = document.getElementById("reorganize-now-btn");
const resetTitlesBtn = document.getElementById("reset-titles-btn");
const spotlightPermsBtn = document.getElementById("spotlight-perms-btn");
const tabActionStatus = document.getElementById("tab-action-status");
const openShortcutsBtn = document.getElementById("open-shortcuts-btn");

const DEFAULT_SETTINGS = {
  systemPrompt: "You are Dia, a reading companion. The user highlights text on web pages to understand it. Explain meanings, define terms, and clarify passages in clear, plain language. Be concise and accurate, and reference the highlighted text directly.",
  panelOpenMode: "text",
  newTabMode: null,
  autoGroupNewTab: true,
  autoNameNewGroup: false,
  renameTabsOnReorganize: true,
  spotlightEnabled: true,
};

const MODE_DESCRIPTIONS = {
  keywords: "Opens automatically when you highlight a keyword or short phrase (1–4 words). Longer selections won't interrupt you.",
  text: "Opens automatically whenever you highlight any text on a page.",
  manual: "Never opens on text selection. Open Dia by clicking the extension icon, pressing ⌘L / Ctrl+L, or using right-click → Look up with Dia.",
};

const NEWTAB_DESCRIPTIONS = {
  picker: "Opens a quick popup listing your tab groups and \"New tab group\" — use ↑ / ↓ + Enter or type to filter/create a group.",
  "new-group": "Immediately puts every new tab into its own fresh tab group without showing a popup.",
  off: "Leaves Chrome's default New Tab behavior unchanged.",
};

let currentSettings = { ...DEFAULT_SETTINGS };
let grantedPerms = { tabGroups: false, history: false, sessions: false };

function requestOptionalPermissions(permissions) {
  if (!chrome.permissions || !chrome.permissions.request) return Promise.resolve(false);
  return new Promise((resolve) => {
    try {
      chrome.permissions.request({ permissions }, (granted) => {
        resolve(!chrome.runtime.lastError && !!granted);
      });
    } catch (_) {
      resolve(false);
    }
  });
}

function containsPermission(perm) {
  if (!chrome.permissions || !chrome.permissions.contains) return Promise.resolve(false);
  return new Promise((resolve) => {
    chrome.permissions.contains({ permissions: [perm] }, (granted) => {
      resolve(!chrome.runtime.lastError && !!granted);
    });
  });
}

async function refreshPermissionsUI() {
  const [tg, hist, sess] = await Promise.all([
    containsPermission("tabGroups"),
    containsPermission("history"),
    containsPermission("sessions"),
  ]);
  grantedPerms = { tabGroups: tg, history: hist, sessions: sess };
  if (spotlightPermsBtn) {
    if (hist && sess) {
      spotlightPermsBtn.textContent = "History & Devices enabled";
      spotlightPermsBtn.disabled = true;
    } else {
      spotlightPermsBtn.textContent = "Enable History & Devices search";
      spotlightPermsBtn.disabled = false;
    }
  }
  renderNewTabMode(currentSettings.newTabMode);
}

if (chrome.permissions && chrome.permissions.onAdded) {
  chrome.permissions.onAdded.addListener(() => { refreshPermissionsUI(); });
}
if (chrome.permissions && chrome.permissions.onRemoved) {
  chrome.permissions.onRemoved.addListener(() => { refreshPermissionsUI(); });
}

function flashStatus(el, text, isError) {
  if (!el) return;
  el.textContent = text;
  el.classList.toggle("error", !!isError);
  el.classList.add("visible");
  clearTimeout(el._timer);
  el._timer = setTimeout(() => el.classList.remove("visible"), 2400);
}

function renderPanelMode(mode) {
  const valid = MODE_DESCRIPTIONS[mode] ? mode : "text";
  currentSettings.panelOpenMode = valid;
  modeGroup.querySelectorAll(".seg-btn").forEach((btn) => {
    const active = btn.dataset.mode === valid;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-checked", active ? "true" : "false");
  });
  modeDescEl.textContent = MODE_DESCRIPTIONS[valid];
}

function renderNewTabMode(mode) {
  const valid = NEWTAB_DESCRIPTIONS[mode] ? mode : "picker";
  currentSettings.newTabMode = valid;
  newTabModeGroup.querySelectorAll(".seg-btn").forEach((btn) => {
    const active = btn.dataset.newtab === valid;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-checked", active ? "true" : "false");
  });
  newTabModeDescEl.textContent = (!grantedPerms.tabGroups && valid !== "off")
    ? NEWTAB_DESCRIPTIONS[valid] + " (Click to grant Tab Groups permission.)"
    : NEWTAB_DESCRIPTIONS[valid];
}

function renderSwitch(btn, val) {
  if (!btn) return;
  btn.setAttribute("aria-checked", val ? "true" : "false");
}

function savePatch(patch, message) {
  Object.assign(currentSettings, patch);
  chrome.storage.sync.set(patch, () => {
    if (window.Analytics) Analytics.track("settings_saved", { keys: Object.keys(patch) });
    flashStatus(statusEl, message || "Saved!");
  });
}

// Load saved settings
chrome.storage.sync.get(DEFAULT_SETTINGS, (items) => {
  currentSettings = { ...DEFAULT_SETTINGS, ...items };
  const resolvedNewTab = NEWTAB_DESCRIPTIONS[currentSettings.newTabMode]
    ? currentSettings.newTabMode
    : (currentSettings.autoGroupNewTab === false ? "off" : "picker");
  currentSettings.newTabMode = resolvedNewTab;
  systemPromptEl.value = currentSettings.systemPrompt;
  renderPanelMode(currentSettings.panelOpenMode);
  renderNewTabMode(resolvedNewTab);
  renderSwitch(toggleAutoName, currentSettings.autoNameNewGroup === true);
  renderSwitch(toggleRenameTabs, currentSettings.renameTabsOnReorganize !== false);
  renderSwitch(toggleSpotlight, currentSettings.spotlightEnabled !== false);
  refreshPermissionsUI();
});

// Instant save on panel-open mode click
modeGroup.querySelectorAll(".seg-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const mode = btn.dataset.mode;
    renderPanelMode(mode);
    savePatch({ panelOpenMode: mode }, "Saved!");
  });
});

// Instant save on new-tab mode click (requests optional tabGroups permission when needed)
newTabModeGroup.querySelectorAll(".seg-btn").forEach((btn) => {
  btn.addEventListener("click", async () => {
    const mode = btn.dataset.newtab;
    if (mode !== "off") {
      const granted = await requestOptionalPermissions(["tabGroups"]);
      if (!granted) {
        flashStatus(tabActionStatus, "Tab Groups permission is required for this mode.", true);
        return;
      }
      grantedPerms.tabGroups = true;
    }
    renderNewTabMode(mode);
    savePatch({ newTabMode: mode, autoGroupNewTab: mode !== "off" }, "Saved!");
  });
});

// Instant save on switch clicks
function bindSwitch(btn, key, requiredPerms) {
  btn?.addEventListener("click", async () => {
    const next = btn.getAttribute("aria-checked") !== "true";
    if (next && requiredPerms && requiredPerms.length) {
      const granted = await requestOptionalPermissions(requiredPerms);
      if (!granted) {
        flashStatus(tabActionStatus, "Permission was not granted.", true);
        return;
      }
      refreshPermissionsUI();
    }
    renderSwitch(btn, next);
    savePatch({ [key]: next }, "Saved!");
  });
}

bindSwitch(toggleAutoName, "autoNameNewGroup", ["tabGroups"]);
bindSwitch(toggleRenameTabs, "renameTabsOnReorganize");
bindSwitch(toggleSpotlight, "spotlightEnabled");

spotlightPermsBtn?.addEventListener("click", async () => {
  const granted = await requestOptionalPermissions(["history", "sessions"]);
  await refreshPermissionsUI();
  if (granted) {
    flashStatus(tabActionStatus, "History & Devices search enabled.");
  } else {
    flashStatus(tabActionStatus, "History & Devices permission was not granted.", true);
  }
});

form.addEventListener("submit", (e) => {
  e.preventDefault();
  savePatch({
    systemPrompt: systemPromptEl.value,
    panelOpenMode: currentSettings.panelOpenMode,
    newTabMode: currentSettings.newTabMode,
    autoGroupNewTab: currentSettings.newTabMode !== "off",
    autoNameNewGroup: currentSettings.autoNameNewGroup,
    renameTabsOnReorganize: currentSettings.renameTabsOnReorganize,
    spotlightEnabled: currentSettings.spotlightEnabled,
  }, "Saved!");
});

// --- Tab organization actions ---

reorganizeNowBtn?.addEventListener("click", async () => {
  const granted = await requestOptionalPermissions(["tabGroups"]);
  if (!granted) {
    flashStatus(tabActionStatus, "Tab Groups permission is needed to reorganize tabs.", true);
    return;
  }
  grantedPerms.tabGroups = true;
  reorganizeNowBtn.disabled = true;
  reorganizeNowBtn.textContent = "Organizing…";
  try {
    const win = await chrome.windows.getCurrent();
    const res = await chrome.runtime.sendMessage({
      type: "REORGANIZE_TABS",
      windowId: win ? win.id : undefined,
    });
    if (res && res.ok) {
      flashStatus(
        tabActionStatus,
        `Organized ${res.tabCount} tabs into ${res.groupCount} groups`
      );
    } else if (res && res.authRequired) {
      flashStatus(tabActionStatus, "Sign in from the Dia side panel first.", true);
    } else if (res && res.paywall) {
      flashStatus(tabActionStatus, "Free limit reached — upgrade to Pro in the side panel.", true);
    } else {
      flashStatus(tabActionStatus, (res && res.error) || "Could not reorganize.", true);
    }
  } catch (err) {
    flashStatus(tabActionStatus, (err && err.message) || "Could not reorganize.", true);
  } finally {
    reorganizeNowBtn.disabled = false;
    reorganizeNowBtn.textContent = "Reorganize tabs now";
  }
});

resetTitlesBtn?.addEventListener("click", async () => {
  resetTitlesBtn.disabled = true;
  try {
    const win = await chrome.windows.getCurrent();
    const res = await chrome.runtime.sendMessage({
      type: "RESET_TAB_TITLES",
      windowId: win ? win.id : undefined,
    });
    if (res && res.ok) {
      flashStatus(
        tabActionStatus,
        res.restored ? `Restored ${res.restored} tab title(s)` : "No renamed tabs in this window"
      );
    }
  } catch (err) {
    flashStatus(tabActionStatus, "Failed to reset titles.", true);
  } finally {
    resetTitlesBtn.disabled = false;
  }
});

openShortcutsBtn?.addEventListener("click", () => {
  chrome.tabs.create({ url: "chrome://extensions/shortcuts" });
});

// Rex-style tab shortcuts inside Settings page too.
document.addEventListener("keydown", (e) => {
  if (
    e.ctrlKey &&
    !e.shiftKey &&
    (e.metaKey !== e.altKey) &&
    (e.key === "ArrowDown" || e.key === "ArrowUp")
  ) {
    e.preventDefault();
    e.stopPropagation();
    chrome.runtime.sendMessage({
      type: "SWITCH_TAB",
      direction: e.key === "ArrowDown" ? 1 : -1,
    });
    return;
  }

  if (e.ctrlKey && e.altKey && !e.metaKey && !e.shiftKey) {
    if (e.code === "KeyR") {
      e.preventDefault();
      e.stopPropagation();
      chrome.runtime.sendMessage({ type: "TRIGGER_RENAME_TAB" }).catch(() => {});
      return;
    }
    if (e.code === "KeyM") {
      e.preventDefault();
      e.stopPropagation();
      chrome.runtime.sendMessage({ type: "OPEN_MOVE_TAB_PICKER" }).catch(() => {});
      return;
    }
    if (e.code === "KeyK" && currentSettings.spotlightEnabled !== false) {
      e.preventDefault();
      e.stopPropagation();
      chrome.runtime.sendMessage({ type: "TRIGGER_SPOTLIGHT" }).catch(() => {});
    }
  }
}, true);

// --- Activity stats ---

function fmtNum(n) {
  if (n >= 1000) return (n / 1000).toFixed(n >= 10000 ? 0 : 1).replace(/\.0$/, "") + "k";
  return String(n);
}

async function renderStats() {
  const grid = document.getElementById("stats-grid");
  const meta = document.getElementById("stats-meta");
  if (!grid || !window.DiaAPI) return;
  const s = await DiaAPI.getStats();
  if (!s || (!s.lookups && !s.tokens)) {
    grid.innerHTML = '<div class="stats-empty">No activity yet — look something up in Dia and your stats will show up here.</div>';
    meta.textContent = "";
    return;
  }
  const cards = [
    { emoji: "🔍", num: fmtNum(s.lookups), label: s.lookups === 1 ? "lookup" : "lookups" },
    { emoji: "🔥", num: s.streak, label: "day streak", cls: "streak" },
    { emoji: "📅", num: s.days_active, label: s.days_active === 1 ? "day active" : "days active" },
    { emoji: "⚡", num: fmtNum(s.tokens), label: "tokens used" },
  ];
  grid.innerHTML = cards.map((c) =>
    `<div class="stat-card ${c.cls || ""}"><div class="stat-emoji">${c.emoji}</div>` +
    `<div class="stat-num">${c.num}</div><div class="stat-label">${c.label}</div></div>`
  ).join("");
  const parts = [s.plan === "pro" ? "Dia Pro" : "Free plan"];
  if (s.member_since) parts.push("active since " + s.member_since);
  meta.textContent = parts.join("  ·  ");
}

renderStats();
