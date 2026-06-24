chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });

function relay(message) {
  chrome.runtime.sendMessage(message).catch(() => {});
}

// Content scripts only auto-inject into pages loaded AFTER install. Inject into
// already-open tabs on install/update so select-to-look-up works without a manual
// refresh. content.js guards against double-binding.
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

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    id: "ask-dia",
    title: "Look up \"%s\" with Dia",
    contexts: ["selection"]
  });
  injectIntoOpenTabs();
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === "ask-dia") {
    chrome.sidePanel.open({ tabId: tab.id }).then(() => {
      setTimeout(() => {
        relay({
          type: "TEXT_SELECTED",
          text: info.selectionText,
          pageUrl: tab.url,
          pageTitle: tab.title,
          relayed: true
        });
      }, 300);
    });
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!sender.tab) return;

  if (message.type === "TEXT_SELECTED") {
    message.pageUrl = sender.tab.url;
    message.pageTitle = sender.tab.title;
    chrome.sidePanel.open({ tabId: sender.tab.id }).then(() => {
      relay({ ...message, relayed: true });
    });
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
