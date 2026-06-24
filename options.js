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
