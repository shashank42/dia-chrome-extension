const form = document.getElementById("settings-form");
const systemPromptEl = document.getElementById("systemPrompt");
const statusEl = document.getElementById("status");

const DEFAULT_SYSTEM_PROMPT = "You are Dia, a reading companion. The user highlights text on web pages to understand it. Explain meanings, define terms, and clarify passages in clear, plain language. Be concise and accurate, and reference the highlighted text directly.";

chrome.storage.sync.get({ systemPrompt: DEFAULT_SYSTEM_PROMPT }, (items) => {
  systemPromptEl.value = items.systemPrompt;
});

form.addEventListener("submit", (e) => {
  e.preventDefault();
  chrome.storage.sync.set({ systemPrompt: systemPromptEl.value }, () => {
    if (window.Analytics) Analytics.track("settings_saved");
    statusEl.textContent = "Saved!";
    statusEl.classList.add("visible");
    setTimeout(() => statusEl.classList.remove("visible"), 2000);
  });
});
