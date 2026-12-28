const chatArea = document.getElementById("chat-area");
const chatInput = document.getElementById("chat-input");
const sendBtn = document.getElementById("send-btn");
const clearBtn = document.getElementById("clear-btn");
const settingsBtn = document.getElementById("settings-btn");
const contextChip = document.getElementById("context-chip");
const contextText = document.getElementById("context-text");
const contextDismiss = document.getElementById("context-dismiss");
const welcome = document.getElementById("welcome");

let currentContext = null;
let currentPageUrl = null;
let currentPageTitle = null;
let convo = [];  // rich chat log: {role:"user", text, context} | {role:"assistant", content}
let isStreaming = false;

function newSessionId() {
  return (self.crypto && crypto.randomUUID) ? crypto.randomUUID() : "sess_" + Date.now();
}
let sessionId = newSessionId();

// Build OpenAI-style messages for the API from the rich chat log.
function apiMessages() {
  return convo.map((e) =>
    e.role === "user"
      ? { role: "user", content: e.context
            ? `[Highlighted text from the page]:\n"${e.context}"\n\n${e.text}`
            : e.text }
      : { role: "assistant", content: e.content }
  );
}

// Persist the conversation so it survives closing/reopening the side panel.
function persistConvo() {
  try { chrome.storage.local.set({ dia_convo: { convo, sessionId } }); } catch (_) {}
}

function restoreConvo() {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get({ dia_convo: null }, (res) => {
        const saved = res && res.dia_convo;
        if (saved && Array.isArray(saved.convo) && saved.convo.length) {
          convo = saved.convo;
          if (saved.sessionId) sessionId = saved.sessionId;
          for (const e of convo) {
            if (e.role === "user") addMessage("user", e.text, e.context || null);
            else addMessage("assistant", e.content);
          }
        }
        resolve();
      });
    } catch (_) { resolve(); }
  });
}

// Best-effort source page for the daily digest: the page where the user
// highlighted, falling back to the active tab.
async function getPageInfo() {
  if (currentPageUrl) return { url: currentPageUrl, title: currentPageTitle };
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab) return { url: tab.url || null, title: tab.title || null };
  } catch (_) {}
  return { url: null, title: null };
}

const DEFAULT_SETTINGS = {
  systemPrompt: "You are Dia, a reading companion. The user highlights text on web pages to understand it. Explain meanings, define terms, and clarify passages in clear, plain language. Be concise and accurate, and reference the highlighted text directly."
};

async function getSettings() {
  return new Promise((resolve) => {
    chrome.storage.sync.get(DEFAULT_SETTINGS, resolve);
  });
}

// --- Markdown + LaTeX rendering ---

if (typeof marked !== "undefined") {
  marked.setOptions({ breaks: true, gfm: true });
}

function renderLatex(html) {
  if (typeof katex === "undefined") return html;

  // Display math: $$...$$ (must come first)
  html = html.replace(/\$\$([\s\S]+?)\$\$/g, (_, tex) => {
    try {
      return katex.renderToString(tex.trim(), { displayMode: true, throwOnError: false });
    } catch (_) { return `$$${tex}$$`; }
  });

  // Display math: \[...\]
  html = html.replace(/\\\[([\s\S]+?)\\\]/g, (_, tex) => {
    try {
      return katex.renderToString(tex.trim(), { displayMode: true, throwOnError: false });
    } catch (_) { return `\\[${tex}\\]`; }
  });

  // Inline math: $...$ (not preceded/followed by $)
  html = html.replace(/(?<!\$)\$(?!\$)(.+?)(?<!\$)\$(?!\$)/g, (_, tex) => {
    try {
      return katex.renderToString(tex.trim(), { displayMode: false, throwOnError: false });
    } catch (_) { return `$${tex}$`; }
  });

  // Inline math: \(...\)
  html = html.replace(/\\\((.+?)\\\)/g, (_, tex) => {
    try {
      return katex.renderToString(tex.trim(), { displayMode: false, throwOnError: false });
    } catch (_) { return `\\(${tex}\\)`; }
  });

  return html;
}

const LATEX_INDICATORS = /\\(?:begin|end|frac|sqrt|sum|prod|int|lim|left|right|text|math|alpha|beta|gamma|delta|epsilon|theta|lambda|sigma|omega|infty|partial|nabla|cdot|times|div|pm|mp|leq|geq|neq|approx|equiv|leftarrow|rightarrow|Leftarrow|Rightarrow|hat|bar|vec|dot|ddot|tilde)\b/;

function isLatexCodeBlock(code) {
  return LATEX_INDICATORS.test(code);
}

function renderMarkdown(text) {
  if (typeof marked !== "undefined") {
    // Convert fenced code blocks that contain LaTeX into $$...$$ blocks
    text = text.replace(/```(?:latex|tex|math)?\s*\n([\s\S]*?)```/g, (match, code) => {
      if (isLatexCodeBlock(code)) {
        return `$$\n${code.trim()}\n$$`;
      }
      return match;
    });

    // Protect real code blocks (non-LaTeX)
    const codeBlocks = [];
    let protected_ = text.replace(/```[\s\S]*?```|`[^`]+`/g, (match) => {
      codeBlocks.push(match);
      return `%%CODEBLOCK_${codeBlocks.length - 1}%%`;
    });

    // Protect LaTeX expressions from marked's escaping
    const latexBlocks = [];
    protected_ = protected_.replace(/\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\(.+?\\\)|(?<!\$)\$(?!\$).+?(?<!\$)\$(?!\$)/g, (match) => {
      latexBlocks.push(match);
      return `%%LATEX_${latexBlocks.length - 1}%%`;
    });

    // Restore code blocks before marked processes them
    let restored = protected_;
    codeBlocks.forEach((block, i) => {
      restored = restored.replace(`%%CODEBLOCK_${i}%%`, block);
    });

    let html = marked.parse(restored);

    // Restore and render LaTeX
    latexBlocks.forEach((block, i) => {
      html = html.replace(`%%LATEX_${i}%%`, () => renderLatex(block));
    });

    return html;
  }
  return text.replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\n/g, "<br>");
}

// --- Chat UI ---

function removeWelcome() {
  if (welcome) welcome.style.display = "none";
}

function addMessage(role, content, contextSnippet) {
  removeWelcome();
  const div = document.createElement("div");
  div.className = `message ${role}`;

  if (contextSnippet && role === "user") {
    const quote = document.createElement("div");
    quote.className = "quote";
    quote.textContent = contextSnippet.length > 300
      ? contextSnippet.slice(0, 300) + "…"
      : contextSnippet;
    div.appendChild(quote);
  }

  const body = document.createElement("div");
  if (role === "assistant") {
    body.innerHTML = renderMarkdown(content);
  } else {
    body.textContent = content;
  }
  div.appendChild(body);

  chatArea.appendChild(div);
  chatArea.scrollTop = chatArea.scrollHeight;
  return div;
}

function createStreamingMessage() {
  removeWelcome();
  const div = document.createElement("div");
  div.className = "message assistant";

  const indicator = document.createElement("div");
  indicator.className = "typing-indicator";
  indicator.innerHTML = "<span></span><span></span><span></span>";
  div.appendChild(indicator);

  chatArea.appendChild(div);
  chatArea.scrollTop = chatArea.scrollHeight;
  return div;
}

function updateStreamingMessage(div, fullText) {
  div.innerHTML = renderMarkdown(fullText);
  chatArea.scrollTop = chatArea.scrollHeight;
}

function addErrorMessage(text) {
  const div = document.createElement("div");
  div.className = "message error";
  div.textContent = text;
  chatArea.appendChild(div);
  chatArea.scrollTop = chatArea.scrollHeight;
}

// --- Context bar ---

function showContext(text) {
  currentContext = text;
  contextText.textContent = text;
  contextChip.classList.remove("hidden");
}

function hideContext() {
  currentContext = null;
  contextChip.classList.add("hidden");
}

contextDismiss.addEventListener("click", hideContext);

// --- LLM Streaming ---

async function streamLLM(messages, systemPrompt, opts, pendingTurn) {
  isStreaming = true;
  sendBtn.disabled = true;

  const msgDiv = createStreamingMessage();
  let fullText = "";
  const startedAt = Date.now();

  try {
    const resp = await DiaAPI.chat(messages, systemPrompt, opts);

    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop();

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith("data: ")) continue;
        const data = trimmed.slice(6);
        if (data === "[DONE]") break;

        try {
          const parsed = JSON.parse(data);
          const delta = parsed.choices?.[0]?.delta?.content;
          if (delta) {
            fullText += delta;
            updateStreamingMessage(msgDiv, fullText);
          }
        } catch (_) {}
      }
    }

    if (!fullText) {
      msgDiv.remove();
      addErrorMessage("No response received from the model.");
      Analytics.track("query_failed", { reason: "empty_response" });
    } else {
      // Value moment: the user received an answer from Dia.
      Analytics.track("answer_received", {
        response_chars: fullText.length,
        latency_ms: Date.now() - startedAt,
        turns: convo.length,
      });
    }

    convo.push({ role: "assistant", content: fullText });
    persistConvo();
    refreshAccount();
  } catch (err) {
    msgDiv.remove();
    if (err && err.paywall) {
      // Free tier exhausted — remove the orphaned bubble, restore the unsent turn, and show the paywall.
      if (convo.length && convo[convo.length - 1].role === "user") convo.pop();
      persistConvo();
      if (pendingTurn && pendingTurn.userMsgDiv) pendingTurn.userMsgDiv.remove();
      if (!convo.length && welcome) welcome.style.display = "";
      if (pendingTurn) {
        if (!chatInput.value && pendingTurn.text) {
          chatInput.value = pendingTurn.text;
          autoResize();
        }
        if (!currentContext && pendingTurn.context) {
          showContext(pendingTurn.context);
        }
        saveDraft();
      }
      Analytics.track("paywall_shown", { reason: "free_limit", info: err.info || {} });
      showPaywall();
    } else {
      addErrorMessage(err.message);
      Analytics.track("query_failed", {
        reason: "request_error",
        latency_ms: Date.now() - startedAt,
      });
    }
  } finally {
    isStreaming = false;
    sendBtn.disabled = false;
  }
}

// --- Send message ---

async function sendMessage() {
  if (panelInitPromise) await panelInitPromise;
  const text = chatInput.value.trim();
  if (!text || isStreaming) return;

  const contextSnippet = currentContext;

  const userMsgDiv = addMessage("user", text, contextSnippet);
  chatInput.value = "";
  autoResize();
  hideContext();
  clearDraft();

  Analytics.track("query_sent", {
    has_highlight: !!contextSnippet,
    chars: text.length,
    turn_index: convo.length,
  });

  convo.push({ role: "user", text, context: contextSnippet || null });
  persistConvo();

  const settings = await getSettings();
  const systemPrompt = settings.systemPrompt || DEFAULT_SETTINGS.systemPrompt;
  const pageInfo = await getPageInfo();

  await streamLLM(
    apiMessages(),
    systemPrompt,
    {
      sessionId,
      pageUrl: pageInfo.url,
      pageTitle: pageInfo.title,
    },
    { userMsgDiv, text, context: contextSnippet }
  );
}

sendBtn.addEventListener("click", sendMessage);

chatInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    sendMessage();
  }
});

// --- Auto-resize textarea ---

function autoResize() {
  chatInput.style.height = "auto";
  if (!chatInput.value) return;
  chatInput.style.height = Math.min(chatInput.scrollHeight, 200) + "px";
  // Keep the caret / last line visible while growing or after the cap is hit.
  chatInput.scrollTop = chatInput.scrollHeight;
}

// --- Draft (unsent text + pending context) persistence ---

let draftTimer = null;
function saveDraft() {
  clearTimeout(draftTimer);
  draftTimer = setTimeout(() => {
    try { chrome.storage.local.set({ dia_draft: { text: chatInput.value, context: currentContext } }); } catch (_) {}
  }, 250);
}
function clearDraft() {
  try { chrome.storage.local.remove("dia_draft"); } catch (_) {}
}
function restoreDraft() {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get({ dia_draft: null }, (res) => {
        const d = res && res.dia_draft;
        if (d) {
          if (d.text && !chatInput.value) { chatInput.value = d.text; autoResize(); }
          if (d.context && !currentContext) showContext(d.context);
        }
        resolve();
      });
    } catch (_) { resolve(); }
  });
}

chatInput.addEventListener("input", () => { autoResize(); saveDraft(); });

// --- Clear conversation ---

function doClear() {
  Analytics.track("conversation_cleared", { turns: convo.length });
  convo = [];
  sessionId = newSessionId();
  currentContext = null;
  currentPageUrl = null;
  currentPageTitle = null;
  chatInput.value = "";
  autoResize();
  try { chrome.storage.local.remove(["dia_convo", "dia_draft"]); } catch (_) {}
  contextChip.classList.add("hidden");
  chatArea.innerHTML = "";
  if (welcome) {
    welcome.style.display = "";
    chatArea.appendChild(welcome);
  }
}

clearBtn.addEventListener("click", () => {
  // Nothing to clear? do nothing. Otherwise confirm (it's permanent — no history).
  if (!convo.length && !chatInput.value.trim() && !currentContext) return;
  show(document.getElementById("clear-modal"));
});

// --- Settings ---

settingsBtn.addEventListener("click", () => {
  Analytics.track("settings_opened");
  chrome.runtime.openOptionsPage();
});

// --- Rex-style AI Tab Reorganize ---

const reorganizeBtn = document.getElementById("reorganize-btn");
const reorganizeLabel = document.getElementById("reorganize-label");
const reorganizeBanner = document.getElementById("reorganize-banner");
const reorganizeBannerText = document.getElementById("reorganize-banner-text");
const reorganizeUndoBtn = document.getElementById("reorganize-undo-btn");
const reorganizeBannerClose = document.getElementById("reorganize-banner-close");

let isReorganizingTabs = false;
let spotlightEnabled = true;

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

const spotlightBtn = document.getElementById("spotlight-btn");
function syncSpotlightVisibility(enabled) {
  spotlightEnabled = enabled !== false;
  if (spotlightBtn) spotlightBtn.style.display = spotlightEnabled ? "" : "none";
}

chrome.storage.sync.get({ spotlightEnabled: true }, (items) => {
  if (!chrome.runtime.lastError && items) syncSpotlightVisibility(items.spotlightEnabled);
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "sync" && changes.spotlightEnabled) {
    syncSpotlightVisibility(changes.spotlightEnabled.newValue);
  }
});

function showReorganizeBanner(text, opts) {
  opts = opts || {};
  if (!reorganizeBanner) return;
  reorganizeBannerText.textContent = text;
  reorganizeBanner.classList.toggle("error", !!opts.error);
  reorganizeBanner.classList.remove("hidden");
  if (reorganizeUndoBtn) {
    reorganizeUndoBtn.classList.toggle("hidden", !opts.canUndo);
  }
}

function hideReorganizeBanner() {
  if (reorganizeBanner) reorganizeBanner.classList.add("hidden");
}

reorganizeBannerClose?.addEventListener("click", hideReorganizeBanner);

async function currentWindowId() {
  try {
    const win = await chrome.windows.getCurrent();
    return win ? win.id : undefined;
  } catch (_) {
    return undefined;
  }
}

reorganizeBtn?.addEventListener("click", async () => {
  if (isReorganizingTabs) return;
  const granted = await requestOptionalPermissions(["tabGroups"]);
  if (!granted) {
    showReorganizeBanner("Tab Groups permission is needed to reorganize tabs.", { error: true });
    return;
  }
  isReorganizingTabs = true;
  reorganizeBtn.disabled = true;
  reorganizeBtn.classList.add("loading");
  if (reorganizeLabel) reorganizeLabel.textContent = "Organizing…";
  showReorganizeBanner("Grouping and naming your tabs…");

  try {
    const windowId = await currentWindowId();
    const res = await chrome.runtime.sendMessage({ type: "REORGANIZE_TABS", windowId });
    if (res && res.ok) {
      Analytics.track("tabs_reorganized", {
        groups: res.groupCount,
        tabs: res.tabCount,
        renamed: res.renamedCount,
      });
      const gWord = res.groupCount === 1 ? "group" : "groups";
      const tWord = res.tabCount === 1 ? "tab" : "tabs";
      const renamedPart = res.renamedCount ? ` · ${res.renamedCount} renamed` : "";
      showReorganizeBanner(
        `Organized ${res.tabCount} ${tWord} into ${res.groupCount} ${gWord}${renamedPart}`,
        { canUndo: true }
      );
      refreshAccount();
    } else if (res && res.authRequired) {
      hideReorganizeBanner();
      openAuth();
      authStatus.textContent = "Sign in to reorganize tabs.";
    } else if (res && res.paywall) {
      hideReorganizeBanner();
      Analytics.track("paywall_shown", { reason: "reorganize_free_limit", info: res.info || {} });
      showPaywall();
    } else {
      showReorganizeBanner((res && res.error) || "Could not reorganize tabs.", { error: true });
    }
  } catch (err) {
    showReorganizeBanner((err && err.message) || "Could not reorganize tabs.", { error: true });
  } finally {
    isReorganizingTabs = false;
    reorganizeBtn.disabled = false;
    reorganizeBtn.classList.remove("loading");
    if (reorganizeLabel) reorganizeLabel.textContent = "Reorganize";
  }
});

reorganizeUndoBtn?.addEventListener("click", async () => {
  if (isReorganizingTabs) return;
  reorganizeUndoBtn.disabled = true;
  try {
    const windowId = await currentWindowId();
    const res = await chrome.runtime.sendMessage({ type: "UNDO_REORGANIZE", windowId });
    if (res && res.ok) {
      Analytics.track("tabs_reorganize_undone");
      showReorganizeBanner("Restored previous tab groups and titles.", { canUndo: false });
      setTimeout(hideReorganizeBanner, 2600);
    } else {
      showReorganizeBanner((res && res.error) || "Nothing to undo.", { error: true });
    }
  } catch (err) {
    showReorganizeBanner((err && err.message) || "Undo failed.", { error: true });
  } finally {
    reorganizeUndoBtn.disabled = false;
  }
});

// --- Manual Rename Tab ---

const renameTabBtn = document.getElementById("rename-tab-btn");
const renameTabModal = document.getElementById("rename-tab-modal");
const renameTabSub = document.getElementById("rename-tab-sub");
const renameTabInput = document.getElementById("rename-tab-input");
const renameTabSaveBtn = document.getElementById("rename-tab-save-btn");
const renameTabResetBtn = document.getElementById("rename-tab-reset-btn");
const renameTabStatus = document.getElementById("rename-tab-status");
let renameTargetTabId = null;

const renamePopupParam = new URLSearchParams(location.search).get("renameTabId");
const renamePopupTabId = renamePopupParam !== null && /^\d+$/.test(renamePopupParam)
  ? Number(renamePopupParam)
  : null;

function closeRenameModal() {
  hide(renameTabModal);
  if (renamePopupTabId !== null) window.close();
}

async function openRenameTabModal(tabId) {
  renameTabStatus.textContent = "";
  renameTargetTabId = typeof tabId === "number" ? tabId : null;
  try {
    const info = await chrome.runtime.sendMessage({
      type: "GET_TAB_TITLE_INFO",
      tabId: renameTargetTabId !== null ? renameTargetTabId : undefined,
    });
    if (!info || !info.ok) {
      const msg = (info && info.error) || "No active tab found.";
      if (renamePopupTabId !== null) {
        renameTabInput.value = "";
        renameTabInput.disabled = true;
        renameTabSaveBtn.disabled = true;
        renameTabResetBtn.classList.add("hidden");
        renameTabSub.textContent = msg;
        show(renameTabModal);
      } else {
        showReorganizeBanner(msg, { error: true });
      }
      return;
    }
    renameTargetTabId = info.tabId;
    renameTabInput.value = info.currentTitle || "";
    renameTabInput.disabled = !info.canRename;
    renameTabSaveBtn.disabled = !info.canRename;
    if (info.hasCustomTitle) {
      renameTabResetBtn.classList.remove("hidden");
      renameTabSub.textContent = `Original: ${info.originalTitle || "(unknown)"}`;
    } else {
      renameTabResetBtn.classList.add("hidden");
      renameTabSub.textContent = info.canRename
        ? "Give this tab a custom name. Manual names are kept when reorganizing."
        : "Chrome does not allow renaming internal browser pages.";
    }
    show(renameTabModal);
    if (info.canRename) {
      const focusRename = () => {
        window.focus();
        renameTabInput.focus();
        renameTabInput.select();
      };
      focusRename();
      setTimeout(focusRename, 40);
      setTimeout(focusRename, 140);
    }
  } catch (err) {
    if (renamePopupTabId !== null) {
      renameTabInput.value = "";
      renameTabInput.disabled = true;
      renameTabSaveBtn.disabled = true;
      renameTabResetBtn.classList.add("hidden");
      renameTabSub.textContent = "Could not inspect active tab.";
      show(renameTabModal);
    } else {
      showReorganizeBanner("Could not inspect active tab.", { error: true });
    }
  }
}

renameTabBtn?.addEventListener("click", () => openRenameTabModal());

document.getElementById("move-tab-btn")?.addEventListener("click", async () => {
  const granted = await requestOptionalPermissions(["tabGroups"]);
  if (!granted) {
    showReorganizeBanner("Tab Groups permission is needed to move tabs between groups.", { error: true });
    return;
  }
  const windowId = await currentWindowId();
  chrome.runtime.sendMessage({ type: "OPEN_MOVE_TAB_PICKER", windowId }).catch(() => {});
});

spotlightBtn?.addEventListener("click", () => {
  if (!spotlightEnabled) return;
  chrome.runtime.sendMessage({ type: "TRIGGER_SPOTLIGHT" }).catch(() => {});
});

renameTabSaveBtn?.addEventListener("click", async () => {
  const title = (renameTabInput.value || "").trim();
  if (!title) {
    renameTabStatus.textContent = "Enter a tab name (or click Reset to original).";
    return;
  }
  renameTabSaveBtn.disabled = true;
  try {
    const res = await chrome.runtime.sendMessage({
      type: "RENAME_TAB",
      tabId: renameTargetTabId !== null ? renameTargetTabId : undefined,
      title,
    });
    if (res && res.ok) {
      Analytics.track("tab_renamed_manually");
      closeRenameModal();
    } else {
      renameTabStatus.textContent = (res && res.error) || "Could not rename tab.";
    }
  } catch (err) {
    renameTabStatus.textContent = (err && err.message) || "Could not rename tab.";
  } finally {
    renameTabSaveBtn.disabled = false;
  }
});

renameTabResetBtn?.addEventListener("click", async () => {
  renameTabResetBtn.disabled = true;
  try {
    await chrome.runtime.sendMessage({
      type: "RENAME_TAB",
      tabId: renameTargetTabId !== null ? renameTargetTabId : undefined,
      title: "",
    });
    closeRenameModal();
  } finally {
    renameTabResetBtn.disabled = false;
  }
});

renameTabInput?.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    renameTabSaveBtn.click();
  } else if (e.key === "Escape") {
    closeRenameModal();
  }
});

// Rex-style tab shortcuts even when focus is inside the side panel.
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && renameTabModal && !renameTabModal.classList.contains("hidden")) {
    e.preventDefault();
    closeRenameModal();
    return;
  }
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
      chrome.runtime.sendMessage({ type: "TRIGGER_RENAME_TAB" }).then((res) => {
        if (!res || !res.ok) openRenameTabModal();
      }).catch(() => openRenameTabModal());
      return;
    }
    if (e.code === "KeyM") {
      e.preventDefault();
      e.stopPropagation();
      requestOptionalPermissions(["tabGroups"]).then((granted) => {
        if (!granted) {
          showReorganizeBanner("Tab Groups permission is needed to move tabs between groups.", { error: true });
          return;
        }
        chrome.runtime.sendMessage({ type: "OPEN_MOVE_TAB_PICKER" }).catch(() => {});
      });
      return;
    }
    if (e.code === "KeyK" && spotlightEnabled) {
      e.preventDefault();
      e.stopPropagation();
      chrome.runtime.sendMessage({ type: "TRIGGER_SPOTLIGHT" }).catch(() => {});
    }
  }
}, true);

// --- Receive messages from content script ---

let panelWindowId = null;
let panelTabId = null;
let panelReady = false;
let panelInitPromise = null;
const handledSelectionIds = new Set();
const handledRenameIds = new Set();

if (chrome.tabs && chrome.tabs.onActivated) {
  chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
    if (panelWindowId !== null && windowId === panelWindowId) {
      panelTabId = tabId;
    }
  });
}

function handleTextSelectedMessage(message) {
  if (!message || !message.text) return;
  if (message.selectionId) {
    if (handledSelectionIds.has(message.selectionId)) return;
    handledSelectionIds.add(message.selectionId);
  }
  Analytics.track("highlight_captured", { chars: message.text.length });
  if (message.pageUrl) {
    currentPageUrl = message.pageUrl;
    currentPageTitle = message.pageTitle || null;
  }
  showContext(message.text);
  saveDraft();
  // Don't wipe whatever the user has already typed when they select new text.
  autoResize();
  chatInput.focus();
  setTimeout(() => chatInput.focus(), 50);
  setTimeout(() => chatInput.focus(), 150);
  setTimeout(() => chatInput.focus(), 300);
}

function handleOpenRenameMessage(message) {
  if (!message) return;
  if (message.renameId) {
    if (handledRenameIds.has(message.renameId)) return;
    handledRenameIds.add(message.renameId);
  }
  openRenameTabModal(message.tabId);
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || !message.relayed || renamePopupTabId !== null) return;

  if (message.type === "OPEN_RENAME_TAB") {
    if (!panelReady || (typeof message.tabId === "number" && message.tabId !== panelTabId)) {
      return;
    }
    handleOpenRenameMessage(message);
    sendResponse({ handled: true });
    return;
  }

  if (message.type === "TEXT_SELECTED" && message.text) {
    if (!panelReady || (typeof message.tabId === "number" && message.tabId !== panelTabId)) {
      return;
    }
    handleTextSelectedMessage(message);
    sendResponse({ handled: true });
    return;
  }

  if (panelTabId !== null && typeof message.tabId === "number" && message.tabId !== panelTabId) {
    return;
  }

  if (message.type === "INPUT_CHAR" && message.char) {
    chatInput.value += message.char;
    autoResize();
    return;
  }

  if (message.type === "INPUT_BACKSPACE") {
    chatInput.value = chatInput.value.slice(0, -1);
    autoResize();
    return;
  }

  if (message.type === "INPUT_SUBMIT") {
    sendMessage();
    return;
  }

  if (message.type === "CAPTURE_END") {
    return;
  }
});

// --- Account / Auth / Paywall ---

let account = null;

const accountBtn = document.getElementById("account-btn");
const authModal = document.getElementById("auth-modal");
const authEmail = document.getElementById("auth-email");
const authSendBtn = document.getElementById("auth-send-btn");
const authCodeRow = document.getElementById("auth-code-row");
const authCode = document.getElementById("auth-code");
const authVerifyBtn = document.getElementById("auth-verify-btn");
const authStatus = document.getElementById("auth-status");
const paywallModal = document.getElementById("paywall-modal");
const paywallUpgradeBtn = document.getElementById("paywall-upgrade-btn");
const paywallSigninBtn = document.getElementById("paywall-signin-btn");
const accountModal = document.getElementById("account-modal");
const accountEmailEl = document.getElementById("account-email");
const accountPlanEl = document.getElementById("account-plan");
const accountUpgradeBtn = document.getElementById("account-upgrade-btn");
const accountLogoutBtn = document.getElementById("account-logout-btn");

function show(el) { if (el) el.classList.remove("hidden"); }
function hide(el) { if (el) el.classList.add("hidden"); }

function updateAccountUI() {
  if (!accountBtn) return;
  const signedIn = !!(account && account.id && account.email);
  accountBtn.classList.toggle("signed-in", signedIn);
  accountBtn.title = signedIn
    ? `${account.email} — ${account.plan === "pro" ? "Pro" : "Free"}`
    : "Sign in";
}

async function refreshAccount() {
  try {
    account = await DiaAPI.getMe();
  } catch (_) {
    account = null;
  }
  // Re-identify on every (re)open while signed in, per Mixpanel identity guidance.
  if (account && account.id) Analytics.identify(account.id, { plan: account.plan });
  updateAccountUI();
}

function showPaywall() {
  if (paywallSigninBtn) paywallSigninBtn.style.display = (account && account.id) ? "none" : "";
  show(paywallModal);
}

// Auth modal
function openAuth() {
  authStatus.textContent = "";
  authCode.value = "";
  hide(authCodeRow);
  authSendBtn.disabled = false;
  show(authModal);
  setTimeout(() => authEmail.focus(), 50);
}

authSendBtn?.addEventListener("click", async () => {
  const email = (authEmail.value || "").trim();
  if (!email || !email.includes("@")) { authStatus.textContent = "Enter a valid email."; return; }
  authSendBtn.disabled = true;
  authStatus.textContent = "Sending…";
  try {
    await DiaAPI.sendCode(email);
    show(authCodeRow);
    authStatus.textContent = "We emailed you a 6-digit code.";
    Analytics.track("login_code_sent");
    setTimeout(() => authCode.focus(), 50);
  } catch (e) {
    authStatus.textContent = e.message;
  } finally {
    authSendBtn.disabled = false;
  }
});

authVerifyBtn?.addEventListener("click", async () => {
  const email = (authEmail.value || "").trim();
  const code = (authCode.value || "").trim();
  if (!code) { authStatus.textContent = "Enter the code."; return; }
  authVerifyBtn.disabled = true;
  authStatus.textContent = "Verifying…";
  try {
    const data = await DiaAPI.verifyCode(email, code);
    account = data.user || null;
    if (account && account.id) Analytics.identify(account.id, { email: account.email, plan: account.plan });
    Analytics.track("signed_in", { plan: account ? account.plan : "free" });
    updateAccountUI();
    hide(authModal);
  } catch (e) {
    authStatus.textContent = e.message;
  } finally {
    authVerifyBtn.disabled = false;
  }
});

authCode?.addEventListener("keydown", (e) => { if (e.key === "Enter") authVerifyBtn.click(); });
authEmail?.addEventListener("keydown", (e) => { if (e.key === "Enter") authSendBtn.click(); });

// Account button: open sign-in when signed out, account panel when signed in.
// Render cached state immediately, then refresh from the server (so a plan that
// changed in another tab — e.g. after checkout — updates without reopening).
function renderAccountModal() {
  accountEmailEl.textContent = account.email;
  accountPlanEl.textContent = account.plan === "pro" ? "Pro" : "Free";
  accountUpgradeBtn.style.display = account.plan === "pro" ? "none" : "";
}

accountBtn?.addEventListener("click", async () => {
  if (account && account.id && account.email) {
    renderAccountModal();
    show(accountModal);
    await refreshAccount();
    if (account && account.id) renderAccountModal();
  } else {
    openAuth();
  }
});

accountUpgradeBtn?.addEventListener("click", () => {
  Analytics.track("checkout_started", { from: "account" });
  DiaAPI.openCheckout(account && account.email, account && account.id);
});

accountLogoutBtn?.addEventListener("click", async () => {
  await DiaAPI.logout();
  Analytics.track("signed_out");
  Analytics.reset();
  account = null;
  updateAccountUI();
  hide(accountModal);
});

// Paywall buttons. Require sign-in before checkout so the Paddle payment always
// carries a user_id and links to the buyer's account (no orphaned subscriptions).
paywallUpgradeBtn?.addEventListener("click", () => {
  if (account && account.id) {
    Analytics.track("checkout_started", { from: "paywall" });
    DiaAPI.openCheckout(account.email, account.id);
  } else {
    hide(paywallModal);
    openAuth();
  }
});
paywallSigninBtn?.addEventListener("click", () => { hide(paywallModal); openAuth(); });

// --- Confirm clear ---
document.getElementById("clear-confirm-btn")?.addEventListener("click", () => {
  doClear();
  hide(document.getElementById("clear-modal"));
});

// --- Feedback ---
const STORE_REVIEW_URL = "https://chromewebstore.google.com/detail/dia/fdoppidgmelimkkapkkjppgfjgolccda/reviews";
const feedbackBtn = document.getElementById("feedback-btn");
const feedbackModal = document.getElementById("feedback-modal");
const feedbackStars = document.getElementById("feedback-stars");
const feedbackText = document.getElementById("feedback-text");
const feedbackSendBtn = document.getElementById("feedback-send-btn");
const feedbackStatus = document.getElementById("feedback-status");
const feedbackThanks = document.getElementById("feedback-thanks");
const feedbackRateBtn = document.getElementById("feedback-rate-btn");
let feedbackRating = 0;

function paintStars() {
  feedbackStars.querySelectorAll(".star").forEach((b) => {
    b.classList.toggle("filled", Number(b.dataset.val) <= feedbackRating);
  });
}

feedbackStars?.querySelectorAll(".star").forEach((b) => {
  b.addEventListener("click", () => { feedbackRating = Number(b.dataset.val); paintStars(); });
});

feedbackBtn?.addEventListener("click", () => {
  feedbackRating = 0; paintStars();
  feedbackText.value = "";
  feedbackStatus.textContent = "";
  hide(feedbackThanks);
  feedbackStars.style.display = "";
  feedbackText.style.display = "";
  feedbackSendBtn.style.display = "";
  Analytics.track("feedback_opened");
  show(feedbackModal);
});

feedbackSendBtn?.addEventListener("click", async () => {
  const text = feedbackText.value.trim();
  if (!feedbackRating && !text) { feedbackStatus.textContent = "Add a rating or a note first."; return; }
  feedbackSendBtn.disabled = true;
  feedbackStatus.textContent = "Sending…";
  const ok = await DiaAPI.sendFeedback(feedbackRating, text);
  feedbackSendBtn.disabled = false;
  if (!ok) { feedbackStatus.textContent = "Couldn't send — please try again."; return; }
  Analytics.track("feedback_submitted", { rating: feedbackRating, has_text: !!text });
  if (feedbackRating === 5) {
    // Loved it → ask for a store rating.
    feedbackStars.style.display = "none";
    feedbackText.style.display = "none";
    feedbackSendBtn.style.display = "none";
    feedbackStatus.textContent = "";
    show(feedbackThanks);
  } else {
    feedbackStatus.textContent = "Thanks for the feedback! 🙏";
    setTimeout(() => hide(feedbackModal), 1300);
  }
});

feedbackRateBtn?.addEventListener("click", () => {
  Analytics.track("store_rating_clicked");
  const url = STORE_REVIEW_URL;
  if (chrome.tabs && chrome.tabs.create) chrome.tabs.create({ url });
  else window.open(url, "_blank");
  hide(feedbackModal);
});

// Generic modal dismiss (overlay click + [data-close] buttons)
document.querySelectorAll(".modal-overlay").forEach((overlay) => {
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) {
      if (overlay === renameTabModal) closeRenameModal();
      else hide(overlay);
    }
  });
});
document.querySelectorAll("[data-close]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const target = document.getElementById(btn.getAttribute("data-close"));
    if (target === renameTabModal) closeRenameModal();
    else hide(target);
  });
});

// Refresh plan/usage when the panel regains focus (e.g. back from a checkout tab).
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && account && account.id) refreshAccount();
});

// --- Panel startup / handshake ---

if (renamePopupTabId !== null) {
  openRenameTabModal(renamePopupTabId);
} else {
  Analytics.track("app_opened");
  refreshAccount();

  panelInitPromise = (async () => {
    try {
      const [win, tabs] = await Promise.all([
        chrome.windows.getCurrent(),
        chrome.tabs.query({ active: true, currentWindow: true }),
      ]);
      if (win) panelWindowId = win.id;
      if (tabs && tabs[0]) panelTabId = tabs[0].id;
    } catch (_) {}

    await restoreConvo();
    await restoreDraft();

    panelReady = true;
    if (typeof panelTabId === "number") {
      try {
        const pending = await chrome.runtime.sendMessage({
          type: "SIDEPANEL_READY",
          tabId: panelTabId,
        });
        if (pending && pending.selection) {
          handleTextSelectedMessage(pending.selection);
        }
        if (pending && pending.rename) {
          handleOpenRenameMessage(pending.rename);
        }
      } catch (_) {}
    }
  })();
}
