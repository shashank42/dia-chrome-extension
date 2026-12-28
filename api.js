// api.js — Dia backend client shared by the side panel and options page.
// Loaded before analytics.js and sidepanel.js. Exposes window.DiaAPI.

(function () {
  const API_BASE = "https://www.naturaldevs.com/dia-api";
  const LANDING = "https://www.naturaldevs.com/dia-reader/";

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

  let _deviceIdPromise = null;
  function getDeviceId() {
    // Memoized + atomic-enough get-or-create so the side panel and analytics
    // share one stable id (also the free-tier abuse key on the server).
    if (_deviceIdPromise) return _deviceIdPromise;
    _deviceIdPromise = (async () => {
      const { dia_device_id } = await storageGet({ dia_device_id: null });
      if (dia_device_id) return dia_device_id;
      const id = (self.crypto && crypto.randomUUID)
        ? crypto.randomUUID()
        : "dev_" + Math.random().toString(36).slice(2) + Date.now().toString(36);
      await storageSet({ dia_device_id: id });
      return id;
    })();
    return _deviceIdPromise;
  }

  async function getToken() {
    const { dia_token } = await storageGet({ dia_token: null });
    return dia_token || null;
  }
  async function setToken(t) { await storageSet({ dia_token: t }); }
  async function clearToken() { await storageSet({ dia_token: null }); }

  async function authHeaders(extra) {
    const headers = Object.assign({ "Content-Type": "application/json" }, extra || {});
    headers["X-Device-Id"] = await getDeviceId();
    const token = await getToken();
    if (token) headers["Authorization"] = "Bearer " + token;
    return headers;
  }

  async function sendCode(email) {
    const resp = await fetch(API_BASE + "/auth/send-code", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email }),
    });
    if (!resp.ok) throw new Error("Could not send code. Check the email and try again.");
    return resp.json();
  }

  async function verifyCode(email, code) {
    const deviceId = await getDeviceId();
    const resp = await fetch(API_BASE + "/auth/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, code, device_id: deviceId, timezone: getTimezone() }),
    });
    if (!resp.ok) throw new Error("Invalid or expired code.");
    const data = await resp.json();
    if (data.token) await setToken(data.token);
    return data; // { token, user: {...} }
  }

  async function getMe() {
    const resp = await fetch(API_BASE + "/auth/me", { headers: await authHeaders() });
    if (!resp.ok) return null;
    return resp.json(); // { id, email, plan, free_used, free_limit, free_remaining }
  }

  async function getStats() {
    try {
      const resp = await fetch(API_BASE + "/api/stats", { headers: await authHeaders() });
      if (!resp.ok) return null;
      return resp.json(); // { lookups, tokens, days_active, streak, member_since, plan }
    } catch (_) { return null; }
  }

  async function sendFeedback(rating, text) {
    try {
      const resp = await fetch(API_BASE + "/api/feedback", {
        method: "POST",
        headers: await authHeaders(),
        body: JSON.stringify({ rating: rating || null, text: text || null }),
      });
      return resp.ok;
    } catch (_) { return false; }
  }

  async function logout() { await clearToken(); }

  function getTimezone() {
    try { return Intl.DateTimeFormat().resolvedOptions().timeZone || null; }
    catch (_) { return null; }
  }

  // POST a conversation and return the raw streaming Response.
  // opts: { sessionId, pageUrl, pageTitle, purpose, tabAction }
  // Throws { paywall: true, ... } when the free tier is exhausted (HTTP 402).
  async function chat(messages, systemPrompt, opts) {
    opts = opts || {};
    const body = {
      messages,
      system_prompt: systemPrompt,
      session_id: opts.sessionId || null,
      timezone: getTimezone(),
      page_url: opts.pageUrl || null,
      page_title: opts.pageTitle || null,
    };
    if (opts.purpose) body.purpose = opts.purpose;
    if (opts.tabAction) body.tab_action = opts.tabAction;

    const resp = await fetch(API_BASE + "/api/chat", {
      method: "POST",
      headers: await authHeaders(),
      body: JSON.stringify(body),
    });
    if (resp.status === 402) {
      const info = await resp.json().catch(() => ({}));
      const err = new Error(info.message || "Free queries used up.");
      err.paywall = true;
      err.info = info;
      throw err;
    }
    if (!resp.ok) {
      const txt = await resp.text().catch(() => "");
      throw new Error(`Server error ${resp.status}. ${txt.slice(0, 160)}`);
    }
    return resp;
  }

  // Convenience helper that collects the full streamed text from /api/chat.
  async function complete(messages, systemPrompt, opts) {
    const resp = await chat(messages, systemPrompt, opts);
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let fullText = "";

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
          if (delta) fullText += delta;
        } catch (_) {}
      }
    }
    return fullText;
  }

  function checkoutUrl(email, uid) {
    const params = new URLSearchParams();
    params.set("checkout", "1");
    if (email) params.set("email", email);
    if (uid) params.set("uid", uid);
    return LANDING + "#" + params.toString();
  }

  function openCheckout(email, uid) {
    const url = checkoutUrl(email, uid);
    if (chrome.tabs && chrome.tabs.create) chrome.tabs.create({ url });
    else if (typeof window !== "undefined") window.open(url, "_blank");
  }

  globalThis.DiaAPI = {
    API_BASE, LANDING,
    getDeviceId, getToken, setToken, clearToken,
    sendCode, verifyCode, getMe, getStats, sendFeedback, logout, chat, complete, openCheckout, checkoutUrl,
  };
})();
