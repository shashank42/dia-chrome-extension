(function () {
  const params = new URLSearchParams(location.search);
  const tabId = Number(params.get("tabId"));
  const windowId = Number(params.get("windowId"));
  const prevGroupId = Number(params.get("prevGroupId"));
  const purpose = params.get("purpose") || "newtab"; // "newtab" | "move"
  const isMove = purpose === "move";

  const filterInput = document.getElementById("filter-input");
  const listEl = document.getElementById("group-list");

  if (isMove) {
    document.title = "Move tab to group — Dia";
    filterInput.placeholder = "Move tab to group or type a new name…";
    const footerSpans = document.querySelectorAll(".picker-footer span");
    if (footerSpans.length >= 3) {
      footerSpans[2].innerHTML = "<kbd>esc</kbd> cancel";
    }
  }

  let allGroups = [];
  let visibleItems = [];
  let selectedIndex = 0;
  let committed = false;

  function hasTabGroupsApi() {
    return !!(chrome.tabGroups && typeof chrome.tabGroups.query === "function");
  }

  function tabGroupIdNone() {
    return (chrome.tabGroups && typeof chrome.tabGroups.TAB_GROUP_ID_NONE === "number")
      ? chrome.tabGroups.TAB_GROUP_ID_NONE
      : -1;
  }

  function renderPermissionPrompt() {
    visibleItems = [];
    listEl.innerHTML = "";
    const box = document.createElement("div");
    box.className = "perm-prompt";
    const copy = document.createElement("p");
    copy.textContent = "Allow Tab Groups access so Dia can list and organize your tab groups.";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "perm-btn";
    btn.textContent = "Enable Tab Groups";
    btn.addEventListener("click", () => {
      chrome.permissions.request({ permissions: ["tabGroups"] }, (granted) => {
        if (!chrome.runtime.lastError && granted) {
          loadGroups();
        }
      });
    });
    box.appendChild(copy);
    box.appendChild(btn);
    listEl.appendChild(box);
  }

  async function loadGroups() {
    if (!hasTabGroupsApi()) {
      renderPermissionPrompt();
      return;
    }
    const noneId = tabGroupIdNone();
    try {
      const [groups, tabs] = await Promise.all([
        chrome.tabGroups.query({ windowId }),
        chrome.tabs.query({ windowId }),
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

      allGroups = groups
        .filter((g) => !(isMove && g.id === prevGroupId))
        .map((g) => ({
          id: g.id,
          title: g.title || "Untitled group",
          color: g.color || "grey",
          count: countByGroup.get(g.id) || 0,
          isCurrent: !isMove && g.id === prevGroupId,
          order: firstIndexByGroup.get(g.id) ?? 9999,
        }))
        .sort((a, b) => {
          // For new tab, put the active tab's current group right at the top of existing groups.
          if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
          return a.order - b.order;
        });
    } catch (_) {
      allGroups = [];
    }

    // Pre-select the current tab group when opening a new tab!
    if (!isMove) {
      const items = buildItems("");
      const curIdx = items.findIndex((it) => it.kind === "group" && it.isCurrent);
      selectedIndex = curIdx !== -1 ? curIdx : 0;
    }

    render();
    filterInput.focus();
  }

  function buildItems(query) {
    const q = (query || "").trim();
    const qLower = q.toLowerCase();

    const matchingGroups = qLower
      ? allGroups.filter((g) => g.title.toLowerCase().includes(qLower))
      : allGroups;

    const items = [];

    if (q) {
      // Show matching existing groups first when filtering, then "+ Create <query>".
      for (const g of matchingGroups) {
        items.push({ kind: "group", ...g });
      }
      const exactMatch = matchingGroups.some((g) => g.title.toLowerCase() === qLower);
      if (!exactMatch) {
        items.push({
          kind: "new",
          title: `Create group "${q}"`,
          customName: q,
        });
      }
    } else if (isMove) {
      // Moving an existing tab: show destination groups first, then "+ New tab group" and "Remove from group".
      for (const g of matchingGroups) {
        items.push({ kind: "group", ...g });
      }
      items.push({
        kind: "new",
        title: "New tab group",
        customName: "",
      });
      if (prevGroupId !== tabGroupIdNone()) {
        items.push({
          kind: "ungrouped",
          title: "Remove from group",
        });
      }
    } else {
      items.push({
        kind: "new",
        title: "New tab group",
        customName: "",
      });
      for (const g of matchingGroups) {
        items.push({ kind: "group", ...g });
      }
      items.push({
        kind: "ungrouped",
        title: "No group (ungrouped)",
      });
    }

    return items;
  }

  function render() {
    visibleItems = buildItems(filterInput.value);
    if (selectedIndex >= visibleItems.length) selectedIndex = Math.max(0, visibleItems.length - 1);
    if (selectedIndex < 0) selectedIndex = 0;

    listEl.innerHTML = "";
    visibleItems.forEach((item, idx) => {
      if (item.kind === "ungrouped" && idx > 0) {
        const div = document.createElement("div");
        div.className = "divider";
        listEl.appendChild(div);
      }

      const row = document.createElement("div");
      row.className = "group-item" + (idx === selectedIndex ? " selected" : "");
      row.setAttribute("role", "option");
      row.setAttribute("aria-selected", idx === selectedIndex ? "true" : "false");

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
      name.className = "item-name";
      name.textContent = item.title;
      row.appendChild(name);

      if (item.isCurrent) {
        const badge = document.createElement("span");
        badge.className = "item-badge";
        badge.textContent = "current";
        row.appendChild(badge);
      }

      if (item.kind === "group") {
        const cnt = document.createElement("span");
        cnt.className = "item-count";
        cnt.textContent = String(item.count);
        row.appendChild(cnt);
      }

      row.addEventListener("mouseenter", () => {
        if (selectedIndex !== idx) {
          selectedIndex = idx;
          updateSelectionVisual();
        }
      });

      row.addEventListener("click", () => selectItem(item));
      listEl.appendChild(row);
    });

    scrollSelectedIntoView();
  }

  function updateSelectionVisual() {
    const rows = listEl.querySelectorAll(".group-item");
    rows.forEach((r, i) => {
      const sel = i === selectedIndex;
      r.classList.toggle("selected", sel);
      r.setAttribute("aria-selected", sel ? "true" : "false");
    });
    scrollSelectedIntoView();
  }

  function scrollSelectedIntoView() {
    const sel = listEl.querySelector(".group-item.selected");
    if (sel) sel.scrollIntoView({ block: "nearest" });
  }

  async function selectItem(item) {
    if (committed || !item) return;
    committed = true;

    const payload = {
      type: "ASSIGN_TAB_TO_GROUP",
      tabId,
      windowId,
      mode: item.kind, // "new" | "group" | "ungrouped"
      groupId: item.kind === "group" ? item.id : null,
      customGroupName: item.kind === "new" ? (item.customName || "") : "",
      replaceWithNewTab: !isMove,
    };

    try {
      await chrome.runtime.sendMessage(payload);
    } catch (_) {}
    if (isMove) window.close();
  }

  async function cancelPicker() {
    if (committed) return;
    committed = true;
    if (isMove) {
      window.close();
      return;
    }
    try {
      await chrome.runtime.sendMessage({
        type: "ASSIGN_TAB_TO_GROUP",
        tabId,
        windowId,
        mode: "ungrouped",
        replaceWithNewTab: true,
      });
    } catch (_) {}
  }

  filterInput.addEventListener("input", () => {
    selectedIndex = 0;
    render();
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (visibleItems.length) {
        selectedIndex = (selectedIndex + 1) % visibleItems.length;
        updateSelectionVisual();
      }
      return;
    }

    if (e.key === "ArrowUp") {
      e.preventDefault();
      if (visibleItems.length) {
        selectedIndex = (selectedIndex - 1 + visibleItems.length) % visibleItems.length;
        updateSelectionVisual();
      }
      return;
    }

    if (e.key === "Enter") {
      e.preventDefault();
      if (visibleItems[selectedIndex]) {
        selectItem(visibleItems[selectedIndex]);
      }
      return;
    }

    if (e.key === "Escape") {
      e.preventDefault();
      cancelPicker();
      return;
    }
  }, true);

  // Keep focus ready right away inside the new tab.
  loadGroups().then(() => {
    window.focus();
    filterInput.focus();
    setTimeout(() => filterInput.focus(), 50);
  });
})();
