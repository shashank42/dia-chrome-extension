(function () {
  const params = new URLSearchParams(location.search);
  const targetWindowId = params.has("windowId") ? Number(params.get("windowId")) : null;
  const targetTabId = params.has("tabId") ? Number(params.get("tabId")) : null;

  const SCOPES = [
    { id: "all", label: "All" },
    { id: "tabs", label: "Tabs" },
    { id: "history", label: "History" },
    { id: "devices", label: "Devices" },
  ];

  const initScope = params.get("scope");
  let currentScope = SCOPES.some((s) => s.id === initScope) ? initScope : "all";
  let flatItems = [];
  let selIdx = 0;
  let reqSeq = 0;
  let queryTimer = null;
  let groupPickerState = null;

  const input = document.getElementById("spotlight-input");
  const scopesEl = document.getElementById("scopes");
  const resultsEl = document.getElementById("results");

  if (params.get("q")) input.value = params.get("q");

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
    for (const part of str.split(re)) {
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

  function renderScopes() {
    scopesEl.style.display = groupPickerState ? "none" : "";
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

  function appendPermissionBanner(text, btnLabel, perms) {
    const banner = document.createElement("div");
    banner.className = "perm-banner";
    const span = document.createElement("span");
    span.textContent = text;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "perm-btn";
    btn.textContent = btnLabel;
    btn.addEventListener("click", () => {
      chrome.permissions.request({ permissions: perms }, (granted) => {
        if (!chrome.runtime.lastError && granted) {
          runQuery();
          input.focus();
        }
      });
    });
    banner.appendChild(span);
    banner.appendChild(btn);
    resultsEl.appendChild(banner);
  }

  function renderGroupPicker() {
    const st = groupPickerState;
    const q = input.value.trim();
    const qLower = q.toLowerCase();
    const matches = qLower
      ? st.groups.filter((g) => g.title.toLowerCase().includes(qLower))
      : st.groups;

    flatItems = [];
    if (q) {
      for (const g of matches) flatItems.push({ kind: "group", ...g });
      if (!matches.some((g) => g.title.toLowerCase() === qLower)) {
        flatItems.push({ kind: "new", title: `Create group "${q}"`, customName: q });
      }
    } else {
      flatItems.push({ kind: "new", title: "New tab group", customName: "" });
      for (const g of matches) flatItems.push({ kind: "group", ...g });
      flatItems.push({ kind: "ungrouped", title: "No group (ungrouped)" });
    }

    if (selIdx >= flatItems.length) selIdx = Math.max(0, flatItems.length - 1);
    resultsEl.innerHTML = "";
    flatItems.forEach((item, idx) => {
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
      const main = document.createElement("div");
      main.className = "main";
      const titleEl = document.createElement("div");
      titleEl.className = "title";
      titleEl.textContent = item.title;
      main.appendChild(titleEl);
      row.appendChild(main);
      row.addEventListener("mouseenter", () => { selIdx = idx; updateSelection(); });
      row.addEventListener("click", () => chooseGroup(item));
      resultsEl.appendChild(row);
    });
  }

  async function chooseGroup(item) {
    if (!item || !groupPickerState) return;
    const st = groupPickerState;
    try {
      await chrome.runtime.sendMessage({
        type: "CREATE_TAB_IN_GROUP",
        windowId: st.windowId,
        mode: item.kind,
        groupId: item.kind === "group" ? item.id : null,
        customGroupName: item.kind === "new" ? (item.customName || "") : "",
        url: st.pendingOpen ? (st.pendingOpen.url || undefined) : undefined,
        sessionId: st.pendingOpen ? (st.pendingOpen.sessionId || undefined) : undefined,
      });
    } catch (_) {}
    window.close();
  }

  async function openSelected(item) {
    if (!item) return;
    if (groupPickerState) {
      await chooseGroup(item);
      return;
    }
    if (item.kind === "tab") {
      try {
        await chrome.runtime.sendMessage({ type: "SPOTLIGHT_OPEN", item, windowId: targetWindowId });
      } catch (_) {}
      window.close();
      return;
    }
    try {
      const res = await chrome.runtime.sendMessage({
        type: "SPOTLIGHT_PREPARE_OPEN",
        item,
        windowId: targetWindowId,
      });
      if (res && res.needsGroupPicker) {
        groupPickerState = {
          windowId: res.windowId,
          groups: res.groups || [],
          pendingOpen: res.pendingOpen,
        };
        input.value = "";
        const title = res.pendingOpen && res.pendingOpen.title ? res.pendingOpen.title.slice(0, 30) : "";
        input.placeholder = title ? `Open "${title}" in group…` : "Open in group or type a new name…";
        selIdx = 0;
        renderScopes();
        renderGroupPicker();
        input.focus();
        return;
      }
    } catch (_) {}
    window.close();
  }

  function renderResults(data, q) {
    flatItems = [];
    resultsEl.innerHTML = "";
    const perms = (data && data.permissions) || { history: false, sessions: false };

    if (currentScope === "history" && (!perms.history || !perms.sessions)) {
      appendPermissionBanner(
        "Allow browsing history access to search visited pages and recently closed tabs.",
        "Enable History",
        ["history", "sessions"]
      );
    } else if (currentScope === "devices" && !perms.sessions) {
      appendPermissionBanner(
        "Allow synced sessions access to search tabs from your other signed-in devices.",
        "Enable Other Devices",
        ["sessions"]
      );
    } else if (currentScope === "all" && (!perms.history || !perms.sessions)) {
      appendPermissionBanner(
        "Want to search browsing history and other devices too?",
        "Enable History & Devices",
        ["history", "sessions"]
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

        row.addEventListener("mouseenter", () => { selIdx = idx; updateSelection(); });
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

      row.addEventListener("mouseenter", () => { selIdx = idx; updateSelection(); });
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
    if (groupPickerState) {
      renderGroupPicker();
      return;
    }
    const seq = ++reqSeq;
    const q = input.value.trim();
    try {
      const data = await chrome.runtime.sendMessage({
        type: "SPOTLIGHT_QUERY",
        query: q,
        scope: currentScope,
        windowId: targetWindowId,
        tabId: targetTabId,
      });
      if (seq !== reqSeq) return;
      renderResults(data, q);
    } catch (_) {}
  }

  input.addEventListener("input", () => {
    if (groupPickerState) {
      selIdx = 0;
      renderGroupPicker();
      return;
    }
    clearTimeout(queryTimer);
    queryTimer = setTimeout(runQuery, 40);
  });

  document.addEventListener("keydown", (e) => {
    if (e.ctrlKey && e.altKey && !e.metaKey && !e.shiftKey && e.code === "KeyK") {
      e.preventDefault();
      window.close();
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
    } else if (e.key === "Tab" && !groupPickerState) {
      e.preventDefault();
      const cur = SCOPES.findIndex((s) => s.id === currentScope);
      const dir = e.shiftKey ? -1 : 1;
      currentScope = SCOPES[(cur + dir + SCOPES.length) % SCOPES.length].id;
      renderScopes();
      runQuery();
    } else if (e.key === "Enter") {
      e.preventDefault();
      openSelected(flatItems[selIdx]);
    } else if (e.key === "Escape") {
      e.preventDefault();
      window.close();
    }
  }, true);

  renderScopes();
  runQuery();
  window.focus();
  input.focus();
  setTimeout(() => input.focus(), 50);
})();
