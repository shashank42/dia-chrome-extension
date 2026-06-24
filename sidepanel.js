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
let conversationHistory = [];
let isStreaming = false;
let sessionId = (self.crypto && crypto.randomUUID) ? crypto.randomUUID() : "sess_" + Date.now();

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

async function streamLLM(messages, systemPrompt, opts) {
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
        turns: conversationHistory.length,
      });
    }

    conversationHistory.push({ role: "assistant", content: fullText });
    refreshAccount();
  } catch (err) {
    msgDiv.remove();
    if (err && err.paywall) {
      // Free tier exhausted — restore the unsent turn and show the paywall.
      conversationHistory.pop();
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
  const text = chatInput.value.trim();
  if (!text || isStreaming) return;

  const contextSnippet = currentContext;
  let userContent = text;

  if (contextSnippet) {
    userContent = `[Highlighted text from the page]:\n"${contextSnippet}"\n\n${text}`;
  }

  addMessage("user", text, contextSnippet);
  chatInput.value = "";
  autoResize();
  hideContext();

  Analytics.track("query_sent", {
    has_highlight: !!contextSnippet,
    chars: text.length,
    turn_index: conversationHistory.length,
  });

  conversationHistory.push({ role: "user", content: userContent });

  const settings = await getSettings();
  const systemPrompt = settings.systemPrompt || DEFAULT_SETTINGS.systemPrompt;
  const pageInfo = await getPageInfo();

  await streamLLM(conversationHistory, systemPrompt, {
    sessionId,
    pageUrl: pageInfo.url,
    pageTitle: pageInfo.title,
  });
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
  chatInput.style.height = Math.min(chatInput.scrollHeight, 200) + "px";
  // Keep the caret / last line visible while growing or after the cap is hit.
  chatInput.scrollTop = chatInput.scrollHeight;
}

chatInput.addEventListener("input", autoResize);

// --- Clear conversation ---

clearBtn.addEventListener("click", () => {
  Analytics.track("conversation_cleared", { turns: conversationHistory.length });
  conversationHistory = [];
  currentContext = null;
  currentPageUrl = null;
  currentPageTitle = null;
  sessionId = (self.crypto && crypto.randomUUID) ? crypto.randomUUID() : "sess_" + Date.now();
  contextChip.classList.add("hidden");
  chatArea.innerHTML = "";
  if (welcome) {
    welcome.style.display = "";
    chatArea.appendChild(welcome);
  }
});

// --- Settings ---

settingsBtn.addEventListener("click", () => {
  Analytics.track("settings_opened");
  chrome.runtime.openOptionsPage();
});

// --- Receive messages from content script ---

chrome.runtime.onMessage.addListener((message) => {
  if (!message.relayed) return;

  if (message.type === "TEXT_SELECTED" && message.text) {
    Analytics.track("highlight_captured", { chars: message.text.length });
    if (message.pageUrl) {
      currentPageUrl = message.pageUrl;
      currentPageTitle = message.pageTitle || null;
    }
    showContext(message.text);
    // Don't wipe whatever the user has already typed when they select new text.
    autoResize();
    chatInput.focus();
    setTimeout(() => chatInput.focus(), 50);
    setTimeout(() => chatInput.focus(), 150);
    setTimeout(() => chatInput.focus(), 300);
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

// Generic modal dismiss (overlay click + [data-close] buttons)
document.querySelectorAll(".modal-overlay").forEach((overlay) => {
  overlay.addEventListener("click", (e) => { if (e.target === overlay) hide(overlay); });
});
document.querySelectorAll("[data-close]").forEach((btn) => {
  btn.addEventListener("click", () => hide(document.getElementById(btn.getAttribute("data-close"))));
});

// Refresh plan/usage when the panel regains focus (e.g. back from a checkout tab).
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && account && account.id) refreshAccount();
});

// --- Analytics: panel session start ---

Analytics.track("app_opened");
refreshAccount();
