// Wrapped in an IIFE with an idempotency guard: on (re)install we inject this
// script into already-open tabs (see background.js), so it must not double-bind
// listeners if it ends up running twice in the same frame.
(function () {
if (window.__diaContentLoaded__) return;
window.__diaContentLoaded__ = true;

// --- Panel auto-open mode ("keywords" | "text" | "manual") + Spotlight toggle ---

let panelOpenMode = "text";
let spotlightEnabled = true;

function safeSendMessage(msg) {
  try {
    if (!chrome || !chrome.runtime || !chrome.runtime.id) return Promise.resolve(null);
    const p = chrome.runtime.sendMessage(msg);
    if (p && typeof p.catch === "function") return p.catch(() => null);
    return Promise.resolve(p);
  } catch (_) {
    return Promise.resolve(null);
  }
}

const contentSettingsReady = new Promise((resolve) => {
  try {
    if (!chrome || !chrome.storage || !chrome.storage.sync) {
      resolve();
      return;
    }
    chrome.storage.sync.get({ panelOpenMode: "text", spotlightEnabled: true }, (items) => {
      if (!chrome.runtime.lastError && items) {
        if (items.panelOpenMode) panelOpenMode = items.panelOpenMode;
        spotlightEnabled = items.spotlightEnabled !== false;
      }
      resolve();
    });
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "sync") return;
      if (changes.panelOpenMode) {
        panelOpenMode = changes.panelOpenMode.newValue || "text";
      }
      if (changes.spotlightEnabled) {
        spotlightEnabled = changes.spotlightEnabled.newValue !== false;
      }
    });
  } catch (_) {
    resolve();
  }
});

function isKeywordSelection(text) {
  if (!text || text.length < 2 || text.length > 60) return false;
  if (/[\r\n]/.test(text)) return false;
  const words = text.split(/\s+/).filter(Boolean);
  return words.length >= 1 && words.length <= 4;
}

function shouldAutoOpenPanel(text, inInput) {
  if (panelOpenMode === "manual") return false;
  if (inInput) return false;
  if (panelOpenMode === "keywords") {
    return isKeywordSelection(text);
  }
  // "text" mode: any highlight >= 2 chars
  return text.length >= 2;
}

// --- Persistent custom tab title (top frame only) ---
// Uses debounced enforcement + whitespace normalization + a ping-pong circuit
// breaker so setting document.title can NEVER enter a synchronous MutationObserver
// loop or flood Chrome's IPC channel.

if (window === window.top) {
  if (document.contentType === "application/pdf") {
    safeSendMessage({ type: "DIA_PDF_TAB" });
  }
  let customTitle = null;
  let customTitleUrl = null;
  let originalDocTitle = null;
  let titleObserver = null;
  let enforceTimer = null;
  let isApplyingTitle = false;
  let recentEnforceTimestamps = [];

  function normalizeTitleText(t) {
    return String(t || "").replace(/[\t\n\f\r ]+/g, " ").trim().slice(0, 80);
  }

  function normalizeUrl(url) {
    try {
      const u = new URL(url);
      u.hash = "";
      return u.toString();
    } catch (_) {
      return String(url || "").split("#")[0];
    }
  }

  function disconnectTitleObserver() {
    if (enforceTimer) {
      clearTimeout(enforceTimer);
      enforceTimer = null;
    }
    if (titleObserver) {
      titleObserver.disconnect();
      titleObserver = null;
    }
  }

  function applyTitleSafely(title) {
    if (normalizeTitleText(document.title) === title) return;
    isApplyingTitle = true;
    try {
      document.title = title;
    } finally {
      // Clear guard after pending mutation records are queued/flushed.
      setTimeout(() => { isApplyingTitle = false; }, 0);
    }
  }

  function scheduleEnforceTitle() {
    if (!customTitle || isApplyingTitle) return;
    if (enforceTimer) return;
    enforceTimer = setTimeout(() => {
      enforceTimer = null;
      if (!customTitle) return;

      if (normalizeUrl(location.href) !== customTitleUrl) {
        // SPA navigated to a different page — release the custom title lock.
        customTitle = null;
        customTitleUrl = null;
        originalDocTitle = null;
        disconnectTitleObserver();
        return;
      }

      if (normalizeTitleText(document.title) === customTitle) return;

      // Circuit breaker: if the site aggressively fights over document.title
      // (> 5 times within 5 seconds), back off instead of ping-ponging.
      const now = Date.now();
      recentEnforceTimestamps = recentEnforceTimestamps.filter((ts) => now - ts < 5000);
      if (recentEnforceTimestamps.length >= 5) {
        disconnectTitleObserver();
        return;
      }
      recentEnforceTimestamps.push(now);

      applyTitleSafely(customTitle);
    }, 250);
  }

  function installTitleObserver() {
    disconnectTitleObserver();
    recentEnforceTimestamps = [];
    const titleEl = document.querySelector("title");
    if (titleEl) {
      // Only watch the <title> node itself — never all of <head> with subtree:true.
      titleObserver = new MutationObserver(() => scheduleEnforceTitle());
      titleObserver.observe(titleEl, {
        childList: true,
        characterData: true,
        subtree: true,
      });
    } else if (document.head) {
      titleObserver = new MutationObserver((mutations) => {
        for (const m of mutations) {
          for (const n of m.addedNodes) {
            if (n && n.nodeName && n.nodeName.toLowerCase() === "title") {
              installTitleObserver();
              scheduleEnforceTitle();
              return;
            }
          }
        }
      });
      titleObserver.observe(document.head, { childList: true });
    }
  }

  // --- In-page Shadow DOM Rename Tab overlay (no new browser window) ---

  let renameHost = null;
  let renameCleanup = null;

  function closeRenameOverlay() {
    if (renameCleanup) {
      try { renameCleanup(); } catch (_) {}
      renameCleanup = null;
    }
    if (renameHost) {
      renameHost.remove();
      renameHost = null;
    }
  }

  function openRenameOverlay(info) {
    closeRenameOverlay();
    if (captureMode) {
      captureMode = false;
      safeSendMessage({ type: "CAPTURE_END" });
    }
    const prevActive = document.activeElement;
    // Capture the true original title BEFORE any mutation to document.title.
    const capturedOriginalTitle = originalDocTitle !== null
      ? originalDocTitle
      : ((info && info.originalTitle) || document.title);

    const host = document.createElement("div");
    host.id = "dia-rename-tab-host";
    host.style.cssText = "all:initial;position:fixed;inset:0;z-index:2147483647;";
    const shadow = host.attachShadow({ mode: "open" });

    shadow.innerHTML = `
      <style>
        * { box-sizing: border-box; margin: 0; padding: 0; }
        .backdrop {
          position: fixed;
          inset: 0;
          background: rgba(0, 0, 0, 0.42);
          backdrop-filter: blur(3px);
          -webkit-backdrop-filter: blur(3px);
          display: flex;
          align-items: flex-start;
          justify-content: center;
          padding-top: min(18vh, 130px);
          font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, sans-serif;
          animation: diaFadeIn 0.1s ease-out;
        }
        @keyframes diaFadeIn {
          from { opacity: 0; }
          to   { opacity: 1; }
        }
        .card {
          width: min(390px, calc(100vw - 32px));
          background: #121216;
          border: 1px solid rgba(255, 255, 255, 0.14);
          border-radius: 14px;
          padding: 14px 16px;
          color: #ededf2;
          box-shadow: 0 20px 55px rgba(0, 0, 0, 0.6);
          display: flex;
          flex-direction: column;
          gap: 10px;
        }
        .header {
          display: flex;
          align-items: baseline;
          justify-content: space-between;
          gap: 10px;
        }
        .title {
          font-size: 13.5px;
          font-weight: 700;
          color: #ededf2;
          flex-shrink: 0;
        }
        .orig {
          font-size: 11.5px;
          color: #8b8b96;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
          min-width: 0;
        }
        input {
          width: 100%;
          background: #1b1b22;
          border: 1px solid rgba(108, 140, 255, 0.55);
          box-shadow: 0 0 0 3px rgba(108, 140, 255, 0.16);
          border-radius: 9px;
          padding: 9px 12px;
          color: #fff;
          font-size: 14px;
          font-family: inherit;
          outline: none;
        }
        .actions {
          display: flex;
          align-items: center;
          gap: 8px;
          margin-top: 2px;
        }
        .spacer { flex: 1; }
        button {
          font-family: inherit;
          cursor: pointer;
          border-radius: 8px;
          font-size: 12.5px;
          font-weight: 600;
          padding: 6px 12px;
          transition: opacity 0.12s, background 0.12s;
        }
        .btn-primary {
          background: linear-gradient(135deg, #6c8cff, #9a7cff);
          color: #fff;
          border: none;
        }
        .btn-primary:hover { opacity: 0.92; }
        .btn-ghost {
          background: transparent;
          color: #a0a0ac;
          border: 1px solid rgba(255, 255, 255, 0.12);
        }
        .btn-ghost:hover { background: rgba(255, 255, 255, 0.07); color: #fff; }
        .hidden { display: none; }
      </style>
      <div class="backdrop">
        <div class="card" role="dialog" aria-modal="true" aria-label="Rename tab">
          <div class="header">
            <span class="title">Rename tab</span>
            <span class="orig"></span>
          </div>
          <input type="text" maxlength="80" autocomplete="off" spellcheck="false" placeholder="Tab name…">
          <div class="actions">
            <button type="button" class="btn-ghost reset-btn hidden">Reset original</button>
            <div class="spacer"></div>
            <button type="button" class="btn-ghost cancel-btn">Cancel</button>
            <button type="button" class="btn-primary save-btn">Save</button>
          </div>
        </div>
      </div>
    `;

    const backdrop = shadow.querySelector(".backdrop");
    const card = shadow.querySelector(".card");
    const origEl = shadow.querySelector(".orig");
    const input = shadow.querySelector("input");
    const saveBtn = shadow.querySelector(".save-btn");
    const resetBtn = shadow.querySelector(".reset-btn");
    const cancelBtn = shadow.querySelector(".cancel-btn");

    input.value = (info && info.currentTitle) || document.title || "";
    if (info && info.hasCustomTitle) {
      resetBtn.classList.remove("hidden");
      if (info.originalTitle) origEl.textContent = `Original: ${info.originalTitle}`;
    }

    const finish = () => {
      closeRenameOverlay();
      if (prevActive && typeof prevActive.focus === "function") {
        try { prevActive.focus(); } catch (_) {}
      }
    };

    const save = () => {
      const val = normalizeTitleText(input.value);
      if (!val) {
        input.focus();
        return;
      }
      if (originalDocTitle === null) originalDocTitle = capturedOriginalTitle;
      customTitle = val;
      customTitleUrl = normalizeUrl(location.href);
      applyTitleSafely(customTitle);
      installTitleObserver();
      safeSendMessage({ type: "RENAME_TAB", title: val, originalTitle: capturedOriginalTitle });
      finish();
    };

    const reset = () => {
      disconnectTitleObserver();
      const restoreTitle = originalDocTitle !== null
        ? originalDocTitle
        : ((info && info.originalTitle) || null);
      if (restoreTitle !== null) applyTitleSafely(restoreTitle);
      customTitle = null;
      customTitleUrl = null;
      originalDocTitle = null;
      safeSendMessage({ type: "RENAME_TAB", title: "" });
      finish();
    };

    // Capture on window so Escape / Enter keep working even if focus leaves .card,
    // and stop keystrokes from leaking to the underlying page (e.g. Gmail/YouTube).
    const onKeyDown = (e) => {
      if (renameHost !== host) return;
      const target = e.composedPath ? e.composedPath()[0] : e.target;
      e.stopPropagation();
      if (e.key === "Enter") {
        if (target && target.tagName === "BUTTON") return;
        e.preventDefault();
        save();
      } else if (e.key === "Escape") {
        e.preventDefault();
        finish();
      }
    };
    const onKeyOther = (e) => {
      if (renameHost === host) e.stopPropagation();
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyOther, true);
    window.addEventListener("keypress", onKeyOther, true);
    renameCleanup = () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyOther, true);
      window.removeEventListener("keypress", onKeyOther, true);
    };

    backdrop.addEventListener("mousedown", (e) => {
      if (e.target === backdrop) finish();
    });
    saveBtn.addEventListener("click", save);
    resetBtn.addEventListener("click", reset);
    cancelBtn.addEventListener("click", finish);

    (document.body || document.documentElement).appendChild(host);
    renameHost = host;

    // Immediately focus and select the text so typing starts right away.
    input.focus();
    input.select();
    requestAnimationFrame(() => {
      input.focus();
      input.select();
    });
  }

  // --- In-page Shadow DOM Move-Tab Group Picker overlay (no new window) ---

  let groupPickerHost = null;
  let groupPickerCleanup = null;

  function closeGroupPickerOverlay() {
    if (groupPickerCleanup) {
      try { groupPickerCleanup(); } catch (_) {}
      groupPickerCleanup = null;
    }
    if (groupPickerHost) {
      groupPickerHost.remove();
      groupPickerHost = null;
    }
  }

  function openGroupPickerOverlay(payload) {
    closeRenameOverlay();
    closeGroupPickerOverlay();
    if (captureMode) {
      captureMode = false;
      safeSendMessage({ type: "CAPTURE_END" });
    }

    const prevActive = document.activeElement;
    const purpose = payload.purpose || "move"; // "newtab" | "move"
    const isNewTabMode = purpose === "newtab";
    const prevGroupId = payload.prevGroupId;

    const rawGroups = (payload.groups || []).map((g) => ({
      ...g,
      isCurrent: g.id === prevGroupId,
    }));

    const allGroups = isNewTabMode
      ? rawGroups.slice().sort((a, b) => {
          if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
          return (a.order ?? 9999) - (b.order ?? 9999);
        })
      : rawGroups.filter((g) => g.id !== prevGroupId);

    const host = document.createElement("div");
    host.id = "dia-group-picker-host";
    host.style.cssText = "all:initial;position:fixed;inset:0;z-index:2147483647;";
    const shadow = host.attachShadow({ mode: "open" });

    const pendingOpen = payload.pendingOpen || null;
    const shortPendingTitle = pendingOpen && pendingOpen.title
      ? (pendingOpen.title.length > 30 ? pendingOpen.title.slice(0, 30) + "…" : pendingOpen.title)
      : "";
    const placeholderText = isNewTabMode
      ? (shortPendingTitle ? `Open "${shortPendingTitle}" in group…` : "Open new tab in group or type a new name…")
      : "Move tab to group or type a new name…";

    shadow.innerHTML = `
      <style>
        * { box-sizing: border-box; margin: 0; padding: 0; }
        .backdrop {
          position: fixed;
          inset: 0;
          background: rgba(0, 0, 0, 0.42);
          backdrop-filter: blur(4px);
          -webkit-backdrop-filter: blur(4px);
          display: flex;
          align-items: flex-start;
          justify-content: center;
          padding-top: min(16vh, 125px);
          font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, sans-serif;
          font-size: 13.5px;
          color: #ededf2;
          animation: diaFadeIn 0.09s ease-out;
        }
        @keyframes diaFadeIn {
          from { opacity: 0; }
          to   { opacity: 1; }
        }
        .card {
          width: min(390px, calc(100vw - 32px));
          max-height: min(460px, calc(100vh - 160px));
          background: #101014;
          border: 1px solid rgba(255, 255, 255, 0.14);
          border-radius: 15px;
          overflow: hidden;
          box-shadow: 0 22px 60px rgba(0, 0, 0, 0.65);
          display: flex;
          flex-direction: column;
        }
        .search-wrap {
          display: flex;
          align-items: center;
          gap: 9px;
          padding: 12px 14px;
          border-bottom: 1px solid rgba(255, 255, 255, 0.08);
          background: #16161c;
        }
        .search-wrap input {
          flex: 1;
          background: transparent;
          border: none;
          outline: none;
          color: #fff;
          font-size: 14px;
          font-family: inherit;
        }
        .search-wrap input::placeholder { color: #70707c; }
        .list {
          flex: 1;
          overflow-y: auto;
          padding: 8px;
          display: flex;
          flex-direction: column;
          gap: 3px;
        }
        .row {
          display: flex;
          align-items: center;
          gap: 10px;
          padding: 9px 11px;
          border-radius: 10px;
          border: 1px solid transparent;
          cursor: pointer;
        }
        .row:hover { background: #1e1e26; }
        .row.selected {
          background: rgba(108, 140, 255, 0.18);
          border-color: rgba(108, 140, 255, 0.48);
        }
        .dot { width: 10px; height: 10px; border-radius: 50%; flex-shrink: 0; }
        .dot.new {
          width: 16px; height: 16px; border-radius: 5px;
          background: rgba(108, 140, 255, 0.22); color: #a8beff;
          display: flex; align-items: center; justify-content: center;
          font-size: 13px; font-weight: 700; margin-left: -3px; margin-right: -3px;
        }
        .dot.none { background: transparent; border: 1.5px dashed #70707c; }
        .dot.blue { background: #8ab4f8; }
        .dot.purple { background: #c58af9; }
        .dot.cyan { background: #78d9ec; }
        .dot.green { background: #81c995; }
        .dot.orange { background: #fcad70; }
        .dot.pink { background: #ff8bcb; }
        .dot.yellow { background: #fdd663; }
        .dot.red { background: #f28b82; }
        .dot.grey { background: #bdc1c6; }
        .name { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-weight: 500; }
        .badge {
          font-size: 10.5px; font-weight: 600; padding: 2px 6px; border-radius: 5px;
          background: rgba(108, 140, 255, 0.22); color: #b8c9ff; flex-shrink: 0;
        }
        .cnt { font-size: 11.5px; color: #8b8b96; flex-shrink: 0; }
        .divider { height: 1px; background: rgba(255, 255, 255, 0.08); margin: 4px 6px; }
        .footer {
          display: flex;
          justify-content: space-between;
          padding: 8px 14px;
          border-top: 1px solid rgba(255, 255, 255, 0.08);
          background: #16161c;
          font-size: 11px;
          color: #8b8b96;
        }
        kbd {
          padding: 1px 5px; margin-right: 3px; border-radius: 4px;
          background: #23232b; border: 1px solid rgba(255, 255, 255, 0.12);
          color: #ededf2; font-family: inherit; font-size: 10.5px; font-weight: 600;
        }
      </style>
      <div class="backdrop">
        <div class="card" role="dialog" aria-modal="true" aria-label="Tab group picker">
          <div class="search-wrap">
            <input type="text" autocomplete="off" spellcheck="false">
          </div>
          <div class="list" role="listbox"></div>
          <div class="footer">
            <span><kbd>↑</kbd><kbd>↓</kbd> move</span>
            <span><kbd>↵</kbd> select</span>
            <span><kbd>esc</kbd> cancel</span>
          </div>
        </div>
      </div>
    `;

    const backdrop = shadow.querySelector(".backdrop");
    const card = shadow.querySelector(".card");
    const input = shadow.querySelector("input");
    const listEl = shadow.querySelector(".list");
    input.placeholder = placeholderText;

    let items = [];
    // Default focus on the Current tab group when opening a new tab!
    let selIdx = 0;
    let initialRendered = false;

    const finish = () => {
      closeGroupPickerOverlay();
      if (prevActive && typeof prevActive.focus === "function") {
        try { prevActive.focus(); } catch (_) {}
      }
    };

    const choose = (item) => {
      if (!item) return;
      if (isNewTabMode) {
        safeSendMessage({
          type: "CREATE_TAB_IN_GROUP",
          windowId: payload.windowId,
          mode: item.kind,
          groupId: item.kind === "group" ? item.id : null,
          customGroupName: item.kind === "new" ? (item.customName || "") : "",
          url: pendingOpen ? (pendingOpen.url || undefined) : undefined,
          sessionId: pendingOpen ? (pendingOpen.sessionId || undefined) : undefined,
        });
      } else {
        safeSendMessage({
          type: "ASSIGN_TAB_TO_GROUP",
          tabId: payload.tabId,
          windowId: payload.windowId,
          mode: item.kind,
          groupId: item.kind === "group" ? item.id : null,
          customGroupName: item.kind === "new" ? (item.customName || "") : "",
          replaceWithNewTab: false,
        });
      }
      finish();
    };

    const renderList = () => {
      const q = input.value.trim();
      const qLower = q.toLowerCase();
      const matches = qLower
        ? allGroups.filter((g) => g.title.toLowerCase().includes(qLower))
        : allGroups;

      items = [];
      if (q) {
        for (const g of matches) items.push({ kind: "group", ...g });
        if (!matches.some((g) => g.title.toLowerCase() === qLower)) {
          items.push({ kind: "new", title: `Create group "${q}"`, customName: q });
        }
      } else if (isNewTabMode) {
        items.push({ kind: "new", title: "New tab group", customName: "" });
        for (const g of matches) items.push({ kind: "group", ...g });
        items.push({ kind: "ungrouped", title: "No group (ungrouped)" });
      } else {
        for (const g of matches) items.push({ kind: "group", ...g });
        items.push({ kind: "new", title: "New tab group", customName: "" });
        if (prevGroupId !== -1) {
          items.push({ kind: "ungrouped", title: "Remove from group" });
        }
      }

      if (!initialRendered) {
        initialRendered = true;
        if (isNewTabMode) {
          const curIdx = items.findIndex((it) => it.kind === "group" && it.isCurrent);
          selIdx = curIdx !== -1 ? curIdx : 0;
        } else {
          selIdx = 0;
        }
      }

      if (selIdx >= items.length) selIdx = Math.max(0, items.length - 1);
      listEl.innerHTML = "";
      items.forEach((item, idx) => {
        if (item.kind === "ungrouped" && idx > 0) {
          const d = document.createElement("div");
          d.className = "divider";
          listEl.appendChild(d);
        }
        const row = document.createElement("div");
        row.className = "row" + (idx === selIdx ? " selected" : "");
        const dot = document.createElement("span");
        if (item.kind === "new") {
          dot.className = "dot new";
          dot.textContent = "+";
        } else if (item.kind === "ungrouped") {
          dot.className = "dot none";
        } else {
          dot.className = `dot ${item.color || "grey"}`;
        }
        row.appendChild(dot);

        const name = document.createElement("span");
        name.className = "name";
        name.textContent = item.title;
        row.appendChild(name);

        if (item.isCurrent) {
          const badge = document.createElement("span");
          badge.className = "badge";
          badge.textContent = "current";
          row.appendChild(badge);
        }

        if (item.kind === "group") {
          const cnt = document.createElement("span");
          cnt.className = "cnt";
          cnt.textContent = String(item.count || 0);
          row.appendChild(cnt);
        }

        row.addEventListener("mouseenter", () => {
          selIdx = idx;
          updateSel();
        });
        row.addEventListener("click", () => choose(item));
        listEl.appendChild(row);
      });
    };

    const updateSel = () => {
      const rows = listEl.querySelectorAll(".row");
      rows.forEach((r, i) => r.classList.toggle("selected", i === selIdx));
      const active = listEl.querySelector(".row.selected");
      if (active) active.scrollIntoView({ block: "nearest" });
    };

    input.addEventListener("input", () => {
      selIdx = 0;
      renderList();
    });

    const onKeyDown = (e) => {
      if (groupPickerHost !== host) return;
      e.stopPropagation();
      if (e.key === "ArrowDown") {
        e.preventDefault();
        if (items.length) { selIdx = (selIdx + 1) % items.length; updateSel(); }
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        if (items.length) { selIdx = (selIdx - 1 + items.length) % items.length; updateSel(); }
      } else if (e.key === "Enter") {
        e.preventDefault();
        choose(items[selIdx]);
      } else if (e.key === "Escape") {
        e.preventDefault();
        finish();
      }
    };
    const onKeyOther = (e) => {
      if (groupPickerHost === host) e.stopPropagation();
    };

    const focusInput = () => { window.focus(); input.focus(); };
    const onVis = () => {
      if (document.visibilityState === "visible" && groupPickerHost === host) {
        focusInput();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyOther, true);
    window.addEventListener("keypress", onKeyOther, true);
    document.addEventListener("visibilitychange", onVis);
    groupPickerCleanup = () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyOther, true);
      window.removeEventListener("keypress", onKeyOther, true);
      document.removeEventListener("visibilitychange", onVis);
    };

    backdrop.addEventListener("mousedown", (e) => {
      if (e.target === backdrop) finish();
    });

    renderList();
    (document.body || document.documentElement).appendChild(host);
    groupPickerHost = host;
    focusInput();
    requestAnimationFrame(focusInput);
    setTimeout(focusInput, 40);
    setTimeout(focusInput, 120);
  }

  // --- In-page Shadow DOM Spotlight Search overlay (Ctrl+Opt+K) ---

  let spotlightHost = null;
  let spotlightCleanup = null;

  function closeSpotlightOverlay() {
    if (spotlightCleanup) {
      try { spotlightCleanup(); } catch (_) {}
      spotlightCleanup = null;
    }
    if (spotlightHost) {
      spotlightHost.remove();
      spotlightHost = null;
    }
  }

  function formatRelativeTime(ms) {
    if (!ms) return "";
    const diff = Math.max(0, Date.now() - ms);
    const mins = Math.floor(diff / 60000);
    if (mins < 1) return "just now";
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs}h ago`;
    const days = Math.floor(hrs / 24);
    if (days === 1) return "yesterday";
    if (days < 30) return `${days}d ago`;
    return `${Math.floor(days / 30)}mo ago`;
  }

  function appendHighlightedText(parent, text, query) {
    const str = String(text || "");
    const tokens = String(query || "").trim().toLowerCase().split(/\s+/).filter((t) => t.length >= 2);
    if (!tokens.length) {
      parent.textContent = str;
      return;
    }
    const escaped = tokens.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    const re = new RegExp(`(${escaped.join("|")})`, "ig");
    const parts = str.split(re);
    for (const part of parts) {
      if (!part) continue;
      if (tokens.includes(part.toLowerCase())) {
        const mark = document.createElement("mark");
        mark.textContent = part;
        parent.appendChild(mark);
      } else {
        parent.appendChild(document.createTextNode(part));
      }
    }
  }

  function looksLikeQuickUrl(text) {
    const s = String(text || "").trim();
    if (!s || /\s/.test(s)) return false;
    return /^https?:\/\//i.test(s) || /^[a-z0-9-]+(\.[a-z0-9-]+)+(\/.*)?$/i.test(s) || /^localhost(:\d+)?(\/.*)?$/i.test(s);
  }

  function openSpotlightOverlay() {
    if (spotlightHost) {
      closeSpotlightOverlay();
      return;
    }
    closeRenameOverlay();
    closeGroupPickerOverlay();
    if (captureMode) {
      captureMode = false;
      safeSendMessage({ type: "CAPTURE_END" });
    }

    const prevActive = document.activeElement;
    const SCOPES = [
      { id: "all", label: "All" },
      { id: "tabs", label: "Tabs" },
      { id: "history", label: "History" },
      { id: "devices", label: "Devices" },
    ];
    let currentScope = "all";
    let flatItems = [];
    let selIdx = 0;
    let reqSeq = 0;
    let queryTimer = null;

    const host = document.createElement("div");
    host.id = "dia-spotlight-host";
    host.style.cssText = "all:initial;position:fixed;inset:0;z-index:2147483647;";
    const shadow = host.attachShadow({ mode: "open" });

    shadow.innerHTML = `
      <style>
        * { box-sizing: border-box; margin: 0; padding: 0; }
        .backdrop {
          position: fixed;
          inset: 0;
          background: rgba(0, 0, 0, 0.46);
          backdrop-filter: blur(5px);
          -webkit-backdrop-filter: blur(5px);
          display: flex;
          align-items: flex-start;
          justify-content: center;
          padding-top: min(13vh, 105px);
          font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, sans-serif;
          font-size: 13.5px;
          color: #ededf2;
          animation: diaFadeIn 0.09s ease-out;
        }
        @keyframes diaFadeIn {
          from { opacity: 0; }
          to   { opacity: 1; }
        }
        .card {
          width: min(600px, calc(100vw - 32px));
          max-height: min(540px, calc(100vh - 140px));
          background: #101014;
          border: 1px solid rgba(255, 255, 255, 0.14);
          border-radius: 16px;
          overflow: hidden;
          box-shadow: 0 28px 72px rgba(0, 0, 0, 0.72);
          display: flex;
          flex-direction: column;
        }
        .top-bar {
          display: flex;
          align-items: center;
          gap: 10px;
          padding: 13px 16px;
          background: #16161c;
          border-bottom: 1px solid rgba(255, 255, 255, 0.08);
        }
        .search-ico { color: #8b8b96; flex-shrink: 0; }
        .top-bar input {
          flex: 1;
          background: transparent;
          border: none;
          outline: none;
          color: #fff;
          font-size: 15px;
          font-family: inherit;
        }
        .top-bar input::placeholder { color: #6e6e7a; }
        .scopes {
          display: flex;
          align-items: center;
          gap: 4px;
          padding: 7px 12px;
          background: #131319;
          border-bottom: 1px solid rgba(255, 255, 255, 0.06);
        }
        .scope-btn {
          background: transparent;
          border: 1px solid transparent;
          color: #8b8b96;
          border-radius: 7px;
          padding: 4px 10px;
          font-size: 11.5px;
          font-weight: 600;
          font-family: inherit;
          cursor: pointer;
          transition: background 0.1s, color 0.1s, border-color 0.1s;
        }
        .scope-btn:hover { color: #ededf2; background: rgba(255, 255, 255, 0.05); }
        .scope-btn.active {
          background: rgba(108, 140, 255, 0.18);
          border-color: rgba(108, 140, 255, 0.42);
          color: #fff;
        }
        .results {
          flex: 1;
          overflow-y: auto;
          padding: 8px;
          display: flex;
          flex-direction: column;
          gap: 2px;
        }
        .results::-webkit-scrollbar { width: 6px; }
        .results::-webkit-scrollbar-track { background: transparent; }
        .results::-webkit-scrollbar-thumb { background: rgba(255, 255, 255, 0.14); border-radius: 4px; }
        .section-hdr {
          font-size: 10.5px;
          font-weight: 700;
          letter-spacing: 0.6px;
          text-transform: uppercase;
          color: #787886;
          padding: 8px 10px 4px;
        }
        .section-hdr:first-child { padding-top: 2px; }
        .row {
          display: flex;
          align-items: center;
          gap: 11px;
          padding: 8px 10px;
          border-radius: 10px;
          border: 1px solid transparent;
          cursor: pointer;
        }
        .row:hover { background: #1a1a22; }
        .row.selected {
          background: rgba(108, 140, 255, 0.18);
          border-color: rgba(108, 140, 255, 0.48);
        }
        .fav {
          width: 18px;
          height: 18px;
          border-radius: 4px;
          flex-shrink: 0;
          display: flex;
          align-items: center;
          justify-content: center;
          color: #8b8b96;
          overflow: hidden;
        }
        .fav img { width: 16px; height: 16px; object-fit: contain; border-radius: 3px; }
        .main {
          flex: 1;
          min-width: 0;
          display: flex;
          flex-direction: column;
          gap: 1px;
        }
        .title {
          font-size: 13.5px;
          font-weight: 500;
          color: #ededf2;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .title mark {
          background: rgba(108, 140, 255, 0.32);
          color: #fff;
          border-radius: 3px;
          padding: 0 2px;
        }
        .sub {
          font-size: 11.5px;
          color: #828290;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .meta {
          display: flex;
          align-items: center;
          gap: 6px;
          flex-shrink: 0;
        }
        .pill {
          display: inline-flex;
          align-items: center;
          gap: 5px;
          font-size: 11px;
          font-weight: 600;
          padding: 2px 7px;
          border-radius: 6px;
          background: rgba(255, 255, 255, 0.07);
          color: #c8c8d4;
          max-width: 130px;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .pill.device { background: rgba(120, 217, 236, 0.14); color: #9be4f2; }
        .pill.win { background: rgba(255, 255, 255, 0.06); color: #9a9aa8; font-weight: 500; }
        .dot { width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0; }
        .dot.blue { background: #8ab4f8; }
        .dot.purple { background: #c58af9; }
        .dot.cyan { background: #78d9ec; }
        .dot.green { background: #81c995; }
        .dot.orange { background: #fcad70; }
        .dot.pink { background: #ff8bcb; }
        .dot.yellow { background: #fdd663; }
        .dot.red { background: #f28b82; }
        .dot.grey { background: #bdc1c6; }
        .time { font-size: 11px; color: #787886; flex-shrink: 0; }
        .perm-banner {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 12px;
          margin: 6px 4px;
          padding: 10px 12px;
          border-radius: 10px;
          background: #16161e;
          border: 1px solid rgba(108, 140, 255, 0.28);
          font-size: 13px;
          color: #c8c8d4;
        }
        .perm-btn {
          flex-shrink: 0;
          background: #6c8cff;
          color: #fff;
          border: none;
          border-radius: 8px;
          padding: 6px 12px;
          font-size: 12.5px;
          font-weight: 600;
          font-family: inherit;
          cursor: pointer;
        }
        .perm-btn:hover { opacity: 0.92; }
        .empty {
          padding: 28px 16px;
          text-align: center;
          color: #787886;
          font-size: 13px;
        }
        .footer {
          display: flex;
          align-items: center;
          justify-content: space-between;
          padding: 8px 14px;
          border-top: 1px solid rgba(255, 255, 255, 0.08);
          background: #16161c;
          font-size: 11px;
          color: #8b8b96;
        }
        kbd {
          padding: 1px 5px; margin-right: 3px; border-radius: 4px;
          background: #23232b; border: 1px solid rgba(255, 255, 255, 0.12);
          color: #ededf2; font-family: inherit; font-size: 10.5px; font-weight: 600;
        }
      </style>
      <div class="backdrop">
        <div class="card" role="dialog" aria-modal="true" aria-label="Dia Spotlight Search">
          <div class="top-bar">
            <svg class="search-ico" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
            <input type="text" placeholder="Search tabs, history, and other devices…" autocomplete="off" spellcheck="false">
          </div>
          <div class="scopes"></div>
          <div class="results" role="listbox"></div>
          <div class="footer">
            <span><kbd>↑</kbd><kbd>↓</kbd> navigate</span>
            <span><kbd>tab</kbd> filter</span>
            <span><kbd>↵</kbd> open</span>
            <span><kbd>esc</kbd> close</span>
          </div>
        </div>
      </div>
    `;

    const backdrop = shadow.querySelector(".backdrop");
    const card = shadow.querySelector(".card");
    const input = shadow.querySelector("input");
    const scopesEl = shadow.querySelector(".scopes");
    const resultsEl = shadow.querySelector(".results");

    const finish = () => {
      if (queryTimer) clearTimeout(queryTimer);
      closeSpotlightOverlay();
      if (prevActive && typeof prevActive.focus === "function") {
        try { prevActive.focus(); } catch (_) {}
      }
    };

    function renderScopes() {
      scopesEl.innerHTML = "";
      for (const s of SCOPES) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "scope-btn" + (s.id === currentScope ? " active" : "");
        b.textContent = s.label;
        b.addEventListener("click", () => {
          currentScope = s.id;
          renderScopes();
          runQuery();
          input.focus();
        });
        scopesEl.appendChild(b);
      }
    }

    function updateSelection() {
      const rows = resultsEl.querySelectorAll(".row");
      rows.forEach((r, i) => r.classList.toggle("selected", i === selIdx));
      const active = resultsEl.querySelector(".row.selected");
      if (active) active.scrollIntoView({ block: "nearest" });
    }

    async function openSelected(item) {
      if (!item) return;
      if (item.kind === "tab") {
        safeSendMessage({ type: "SPOTLIGHT_OPEN", item });
        finish();
        return;
      }
      const res = await safeSendMessage({ type: "SPOTLIGHT_PREPARE_OPEN", item });
      if (res && res.needsGroupPicker) {
        if (queryTimer) clearTimeout(queryTimer);
        closeSpotlightOverlay();
        openGroupPickerOverlay({
          purpose: "newtab",
          windowId: res.windowId,
          prevGroupId: res.prevGroupId,
          groups: res.groups || [],
          pendingOpen: res.pendingOpen,
        });
        return;
      }
      finish();
    }

    function makeFallbackSvg(kind) {
      if (kind === "device") {
        return '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>';
      }
      if (kind === "history" || kind === "closed") {
        return '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>';
      }
      if (kind === "web") {
        return '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>';
      }
      return '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>';
    }

    function appendPermBanner(text, btnLabel, scopeForPopup, q) {
      const banner = document.createElement("div");
      banner.className = "perm-banner";
      const span = document.createElement("span");
      span.textContent = text;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "perm-btn";
      btn.textContent = btnLabel;
      btn.addEventListener("click", () => {
        finish();
        safeSendMessage({
          type: "OPEN_SPOTLIGHT_POPUP",
          scope: scopeForPopup,
          query: q,
        });
      });
      banner.appendChild(span);
      banner.appendChild(btn);
      resultsEl.appendChild(banner);
    }

    function renderResults(data, q) {
      flatItems = [];
      resultsEl.innerHTML = "";

      const perms = (data && data.permissions) || { history: false, sessions: false };
      if (currentScope === "history" && (!perms.history || !perms.sessions)) {
        appendPermBanner(
          "Browsing history access is optional. Enable it to search history and closed tabs.",
          "Enable History",
          "history",
          q
        );
      } else if (currentScope === "devices" && !perms.sessions) {
        appendPermBanner(
          "Synced sessions access is optional. Enable it to search tabs on other devices.",
          "Enable Other Devices",
          "devices",
          q
        );
      } else if (currentScope === "all" && (!perms.history || !perms.sessions)) {
        appendPermBanner(
          "Search browsing history and other signed-in devices too?",
          "Enable History & Devices",
          "all",
          q
        );
      }

      const sections = [
        { label: "Open Tabs", list: (data && data.openTabs) || [] },
        { label: "Other Devices", list: (data && data.otherDevices) || [] },
        { label: "Recently Closed", list: (data && data.recentlyClosed) || [] },
        { label: "History", list: (data && data.history) || [] },
      ];

      for (const sec of sections) {
        if (!sec.list.length) continue;
        const hdr = document.createElement("div");
        hdr.className = "section-hdr";
        hdr.textContent = sec.label;
        resultsEl.appendChild(hdr);

        for (const item of sec.list) {
          const idx = flatItems.length;
          flatItems.push(item);

          const row = document.createElement("div");
          row.className = "row";

          // Inline SVG icons only: avoids external <img> requests inside host pages
          // that violate strict page CSP img-src policies and leak Referer headers.
          const fav = document.createElement("div");
          fav.className = "fav";
          fav.innerHTML = makeFallbackSvg(item.kind);
          row.appendChild(fav);

          const main = document.createElement("div");
          main.className = "main";
          const titleEl = document.createElement("div");
          titleEl.className = "title";
          appendHighlightedText(titleEl, item.title, q);
          main.appendChild(titleEl);

          if (item.subtitle) {
            const subEl = document.createElement("div");
            subEl.className = "sub";
            subEl.textContent = item.subtitle;
            main.appendChild(subEl);
          }
          row.appendChild(main);

          const meta = document.createElement("div");
          meta.className = "meta";
          if (item.kind === "tab") {
            if (item.groupTitle) {
              const pill = document.createElement("span");
              pill.className = "pill";
              const dot = document.createElement("span");
              dot.className = `dot ${item.groupColor || "grey"}`;
              pill.appendChild(dot);
              pill.appendChild(document.createTextNode(item.groupTitle));
              meta.appendChild(pill);
            }
            if (item.otherWindow) {
              const w = document.createElement("span");
              w.className = "pill win";
              w.textContent = "other win";
              meta.appendChild(w);
            }
          } else if (item.kind === "device" && item.deviceName) {
            const pill = document.createElement("span");
            pill.className = "pill device";
            pill.textContent = item.deviceName;
            meta.appendChild(pill);
          } else if (item.kind === "history" && item.lastVisitTime) {
            const tm = document.createElement("span");
            tm.className = "time";
            tm.textContent = formatRelativeTime(item.lastVisitTime);
            meta.appendChild(tm);
          } else if (item.kind === "closed" && item.lastModified) {
            const tm = document.createElement("span");
            tm.className = "time";
            tm.textContent = formatRelativeTime(item.lastModified);
            meta.appendChild(tm);
          }
          row.appendChild(meta);

          row.addEventListener("mouseenter", () => {
            selIdx = idx;
            updateSelection();
          });
          row.addEventListener("click", () => openSelected(item));
          resultsEl.appendChild(row);
        }
      }

      if (q) {
        const isUrl = looksLikeQuickUrl(q);
        const webItem = {
          kind: "web",
          query: q,
          title: isUrl ? `Open ${q}` : `Search Google for "${q}"`,
        };
        const idx = flatItems.length;
        flatItems.push(webItem);

        const hdr = document.createElement("div");
        hdr.className = "section-hdr";
        hdr.textContent = "Web";
        resultsEl.appendChild(hdr);

        const row = document.createElement("div");
        row.className = "row";
        const fav = document.createElement("div");
        fav.className = "fav";
        fav.innerHTML = makeFallbackSvg("web");
        row.appendChild(fav);

        const main = document.createElement("div");
        main.className = "main";
        const titleEl = document.createElement("div");
        titleEl.className = "title";
        titleEl.textContent = webItem.title;
        main.appendChild(titleEl);
        row.appendChild(main);

        row.addEventListener("mouseenter", () => {
          selIdx = idx;
          updateSelection();
        });
        row.addEventListener("click", () => openSelected(webItem));
        resultsEl.appendChild(row);
      }

      if (!flatItems.length && !resultsEl.querySelector(".perm-banner")) {
        const empty = document.createElement("div");
        empty.className = "empty";
        empty.textContent = currentScope === "devices"
          ? "No synced tabs found on other devices."
          : "No matching tabs or history.";
        resultsEl.appendChild(empty);
        selIdx = 0;
        return;
      }

      selIdx = 0;
      updateSelection();
    }

    async function runQuery() {
      const seq = ++reqSeq;
      const q = input.value.trim();
      const data = await safeSendMessage({
        type: "SPOTLIGHT_QUERY",
        query: q,
        scope: currentScope,
      });
      if (seq !== reqSeq || spotlightHost !== host) return;
      renderResults(data, q);
    }

    input.addEventListener("input", () => {
      clearTimeout(queryTimer);
      queryTimer = setTimeout(runQuery, 40);
    });

    const onKeyDown = (e) => {
      if (spotlightHost !== host) return;
      e.stopPropagation();
      if (e.ctrlKey && e.altKey && !e.metaKey && !e.shiftKey && e.code === "KeyK") {
        e.preventDefault();
        finish();
        return;
      }
      if (e.key === "ArrowDown") {
        e.preventDefault();
        if (flatItems.length) {
          selIdx = (selIdx + 1) % flatItems.length;
          updateSelection();
        }
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        if (flatItems.length) {
          selIdx = (selIdx - 1 + flatItems.length) % flatItems.length;
          updateSelection();
        }
      } else if (e.key === "Tab") {
        e.preventDefault();
        const cur = SCOPES.findIndex((s) => s.id === currentScope);
        const dir = e.shiftKey ? -1 : 1;
        currentScope = SCOPES[(cur + dir + SCOPES.length) % SCOPES.length].id;
        renderScopes();
        runQuery();
      } else if (e.key === "Enter") {
        const target = e.composedPath ? e.composedPath()[0] : e.target;
        if (target && target.tagName === "BUTTON") return;
        e.preventDefault();
        openSelected(flatItems[selIdx]);
      } else if (e.key === "Escape") {
        e.preventDefault();
        finish();
      }
    };
    const onKeyOther = (e) => {
      if (spotlightHost === host) e.stopPropagation();
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyOther, true);
    window.addEventListener("keypress", onKeyOther, true);
    spotlightCleanup = () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyOther, true);
      window.removeEventListener("keypress", onKeyOther, true);
    };

    backdrop.addEventListener("mousedown", (e) => {
      if (e.target === backdrop) finish();
    });

    renderScopes();
    (document.body || document.documentElement).appendChild(host);
    spotlightHost = host;
    runQuery();

    const focusInput = () => { window.focus(); input.focus(); };
    focusInput();
    requestAnimationFrame(focusInput);
    setTimeout(focusInput, 40);
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || !message.type) return;

    if (message.type === "DIA_OPEN_SPOTLIGHT") {
      if (document.contentType === "application/pdf") {
        sendResponse({ ok: false, isPdf: true });
        return;
      }
      openSpotlightOverlay();
      sendResponse({ ok: true });
      return;
    }

    if (message.type === "DIA_PROMPT_RENAME_TAB") {
      if (document.contentType === "application/pdf") {
        sendResponse({ ok: false, isPdf: true });
        return;
      }
      openRenameOverlay(message);
      sendResponse({ ok: true });
      return;
    }

    if (message.type === "DIA_OPEN_GROUP_PICKER") {
      if (document.contentType === "application/pdf") {
        sendResponse({ ok: false, isPdf: true });
        return;
      }
      openGroupPickerOverlay(message);
      sendResponse({ ok: true });
      return;
    }

    if (message.type === "DIA_SET_TAB_TITLE" && message.title) {
      const normalized = normalizeTitleText(message.title);
      if (!normalized) {
        sendResponse({ ok: false });
        return;
      }
      if (originalDocTitle === null) {
        originalDocTitle = document.title;
      }
      customTitle = normalized;
      customTitleUrl = normalizeUrl(location.href);
      applyTitleSafely(customTitle);
      installTitleObserver();
      sendResponse({ ok: true });
      return;
    }

    if (message.type === "DIA_CLEAR_TAB_TITLE") {
      disconnectTitleObserver();
      const restoreTitle = originalDocTitle !== null
        ? originalDocTitle
        : (message.originalTitle || null);
      if (restoreTitle !== null) {
        applyTitleSafely(restoreTitle);
      }
      customTitle = null;
      customTitleUrl = null;
      originalDocTitle = null;
      sendResponse({ ok: true });
    }
  });
}

// --- Selection helpers ---

function getXPath(node) {
  if (!node) return "";
  if (node.nodeType === Node.TEXT_NODE) {
    node = node.parentNode;
  }
  const parts = [];
  while (node && node.nodeType === Node.ELEMENT_NODE) {
    let index = 1;
    let sibling = node.previousSibling;
    while (sibling) {
      if (sibling.nodeType === Node.ELEMENT_NODE && sibling.nodeName === node.nodeName) {
        index++;
      }
      sibling = sibling.previousSibling;
    }
    parts.unshift(`${node.nodeName.toLowerCase()}[${index}]`);
    node = node.parentNode;
  }
  return "/" + parts.join("/");
}

function deepActiveElement() {
  let el = document.activeElement;
  while (el && el.shadowRoot && el.shadowRoot.activeElement) {
    el = el.shadowRoot.activeElement;
  }
  return el;
}

function isInputLike(el) {
  if (!el || !el.nodeName) return false;
  const tag = el.nodeName.toLowerCase();
  return tag === "input" || tag === "textarea" || !!el.isContentEditable;
}

function isInsideInput(node) {
  if (document.designMode === "on") return true;
  if (!node) return false;
  if (node.nodeType === Node.TEXT_NODE) node = node.parentNode;
  for (let n = node; n; ) {
    if (n.nodeType === Node.ELEMENT_NODE && isInputLike(n)) return true;
    const parent = n.parentNode;
    if (parent) {
      n = parent;
    } else if (n.nodeType === Node.DOCUMENT_FRAGMENT_NODE && n.host) {
      n = n.host;
    } else {
      break;
    }
  }
  return false;
}

function selectionIsInInput(selection, eventTarget, startedInInput) {
  if (document.designMode === "on") return true;
  if (startedInInput || isInsideInput(eventTarget)) return true;
  const active = deepActiveElement();
  if (active && isInputLike(active)) {
    const tag = active.nodeName.toLowerCase();
    if (tag === "input" || tag === "textarea") {
      try {
        if (typeof active.selectionStart === "number" && active.selectionStart !== active.selectionEnd) {
          return true;
        }
      } catch (_) {}
    }
  }
  if (!selection || selection.rangeCount === 0) return false;
  const anchor = selection.anchorNode;
  const focus = selection.focusNode;
  if (isInsideInput(anchor) || isInsideInput(focus)) return true;
  try {
    const common = selection.getRangeAt(0).commonAncestorContainer;
    if (isInsideInput(common)) return true;
  } catch (_) {}
  if (active && isInputLike(active)) {
    if (anchor && active.contains(anchor)) return true;
    if (focus && active.contains(focus)) return true;
  }
  return false;
}

let debounceTimer = null;
let captureMode = false;
let lastMouseDownInInput = false;

document.addEventListener("mouseup", (e) => {
  const upTarget = e && e.composedPath ? e.composedPath()[0] : (e && e.target);
  const startedInInput = lastMouseDownInInput;
  lastMouseDownInInput = false;
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(async () => {
    await contentSettingsReady;
    const selection = window.getSelection();
    const text = selection.toString().trim();
    if (text.length < 2) return;

    const inInput = selectionIsInInput(selection, upTarget, startedInInput);
    if (!shouldAutoOpenPanel(text, inInput)) return;

    let xpath = "";
    try {
      xpath = getXPath(selection.anchorNode);
    } catch (_) {}

    safeSendMessage({
      type: "TEXT_SELECTED",
      text,
      xpath,
      manual: false,
    });

    const focusInInput = isInputLike(deepActiveElement());
    if (!inInput && !focusInInput) captureMode = true;
  }, 150);
});

document.addEventListener("mousedown", (e) => {
  const downTarget = e && e.composedPath ? e.composedPath()[0] : (e && e.target);
  lastMouseDownInInput = isInsideInput(downTarget);
  if (captureMode) {
    captureMode = false;
    safeSendMessage({ type: "CAPTURE_END" });
  }
});

document.addEventListener("focusin", (e) => {
  if (captureMode && e.target && isInputLike(e.target)) {
    captureMode = false;
    safeSendMessage({ type: "CAPTURE_END" });
  }
});

document.addEventListener("keydown", (e) => {
  if (
    document.getElementById("dia-rename-tab-host") ||
    document.getElementById("dia-group-picker-host") ||
    document.getElementById("dia-spotlight-host")
  ) return;

  // Rex-style tab switching: Ctrl+Cmd+Up/Down and Ctrl+Opt+Up/Down
  if (
    e.ctrlKey &&
    !e.shiftKey &&
    (e.metaKey !== e.altKey) &&
    (e.key === "ArrowDown" || e.key === "ArrowUp")
  ) {
    e.preventDefault();
    e.stopPropagation();
    safeSendMessage({
      type: "SWITCH_TAB",
      direction: e.key === "ArrowDown" ? 1 : -1,
    });
    return;
  }

  // Rex-style tab actions: Ctrl+Opt+R (rename), Ctrl+Opt+M (move to group), Ctrl+Opt+K (Spotlight).
  // Use e.code because Option+R/M/K produces ®/µ/˚ in e.key on macOS.
  if (e.ctrlKey && e.altKey && !e.metaKey && !e.shiftKey) {
    if (e.code === "KeyR") {
      e.preventDefault();
      e.stopPropagation();
      safeSendMessage({ type: "TRIGGER_RENAME_TAB" });
      return;
    }
    if (e.code === "KeyM") {
      e.preventDefault();
      e.stopPropagation();
      safeSendMessage({ type: "OPEN_MOVE_TAB_PICKER" });
      return;
    }
    if (e.code === "KeyK" && spotlightEnabled) {
      e.preventDefault();
      e.stopPropagation();
      safeSendMessage({ type: "TRIGGER_SPOTLIGHT" });
      return;
    }
  }

  // Manual trigger: Cmd+L / Ctrl+L with highlighted text always opens Dia.
  if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "l") {
    const selection = window.getSelection();
    const text = selection ? selection.toString().trim() : "";
    if (text.length >= 2) {
      e.preventDefault();
      e.stopPropagation();
      let xpath = "";
      try {
        xpath = getXPath(selection.anchorNode);
      } catch (_) {}
      safeSendMessage({
        type: "TEXT_SELECTED",
        text,
        xpath,
        manual: true,
      });
      if (!selectionIsInInput(selection) && !isInputLike(document.activeElement)) {
        captureMode = true;
      }
    }
    return;
  }

  if (!captureMode) return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;

  if (e.key === "Escape") {
    captureMode = false;
    safeSendMessage({ type: "CAPTURE_END" });
    return;
  }

  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    captureMode = false;
    safeSendMessage({ type: "INPUT_SUBMIT" });
    return;
  }

  if (e.key === "Backspace") {
    e.preventDefault();
    safeSendMessage({ type: "INPUT_BACKSPACE" });
    return;
  }

  if (e.key.length === 1) {
    e.preventDefault();
    safeSendMessage({ type: "INPUT_CHAR", char: e.key });
  }
}, true);
})();
