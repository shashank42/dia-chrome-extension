# Dia — Privacy Policy

**Last updated:** December 28, 2026

## What Dia Does

Dia is a browser extension that lets you highlight text on any webpage to look
up its meaning in a side panel, organize open tabs into groups, rename tabs,
and quickly search your open tabs (plus optionally browsing history and synced
devices). Dia's lookup and tab-grouping features run on a hosted service we
operate — you do not need to provide your own API key.

## Data We Process

To provide the service, Dia processes the following:

- **Account** — If you sign in, we store your email address, timezone (for
  daily digest delivery), and a verification history so we can authenticate you.
  Sign-in uses a one-time emailed code; we do not store passwords.
- **Your lookups** — When you send a lookup message in the side panel, the
  highlighted text, your question, that session's conversation history, and the
  source page's URL and title are sent to Dia's backend, which forwards them to
  our processing provider (OpenRouter) to generate a response. Lookup
  conversations are kept for 7 days to power your journal and daily digest
  email, then automatically deleted. We log token counts and cost per request
  for billing and capacity planning; we do not sell your data.
- **Tab organization (only when you use it)** — When you click **Reorganize**
  (or turn on **Auto-name new tab groups**, which is **off by default**), Dia
  sends open tab titles, tab group names, and stripped page addresses (**host and path only —
  never query strings or URL fragments/hashes**) to Dia's backend and
  OpenRouter to generate group and tab names. Tab-organization requests are
  **not** stored in your conversation history, journal, or daily digest emails;
  only token counts and cost are logged.
- **Spotlight search, browsing history, and synced devices (optional, local
  only)** — Spotlight searches your open tabs locally in your browser.
  Searching browsing history (`history`) or recently closed tabs and tabs on
  your other signed-in Chrome devices (`sessions`) requires optional
  permissions that you explicitly enable by clicking inside the feature. When
  granted, history and synced-device data are queried locally in Chrome and are
  **never** sent to Dia's backend or any third party.
- **Local tab titles and undo state** — Custom tab titles, pending auto-group
  markers, and Reorganize undo snapshots are stored locally in your browser
  (`chrome.storage.local`).
- **Usage counts** — We keep per-device and per-account counters to enforce the
  free-lookup limit, rate limits, and your plan, plus daily request counts per
  IP address to prevent abuse.
- **Feedback** — If you send feedback, we store your rating and message with your
  account or device id.
- **Analytics** — Dia uses Mixpanel to record product-usage events
  (e.g. app opened, query sent, answer received, tabs reorganized, paywall
  shown). These events contain counts, sizes, and timings only — **never** your
  highlighted text, questions, tab titles, URLs, or responses. A random device
  identifier is used; once you sign in, events are associated with your account.
- **Payments** — Billing is handled by Paddle, our payment processor and
  merchant of record. Card details are entered on Paddle's checkout and are not
  seen or stored by Dia.

## Where Data Goes

- **Dia backend** (hosted by us) — receives your lookup queries, account/usage
  data, and (only when you trigger tab organization) tab titles and host+path
  addresses.
- **OpenRouter** — receives your lookup prompt or (when triggered) tab titles
  and host+path addresses to generate the response.
  See https://openrouter.ai/privacy
- **Resend** — sends your sign-in code and daily digest emails.
  See https://resend.com/legal/privacy-policy
- **Mixpanel** — receives anonymous usage events.
  See https://mixpanel.com/legal/privacy-policy
- **Paddle** — processes payments. See https://www.paddle.com/legal/privacy

Locally, Dia stores your settings, custom tab titles, undo snapshot, a device
id, and (if signed in) a session token in your browser via Chrome's storage
API.

## Your Choices

- You can use Dia without signing in until your free lookups are used up.
- Automatic tab-group naming is off by default; tab organization never sends
  tab data unless you click Reorganize or enable auto-naming.
- Optional permissions (`tabGroups`, `history`, `sessions`) are never requested
  at install time and can be revoked anytime in Chrome's extension settings.
- You can sign out at any time from the side panel, which clears your session.
- To request account or data deletion, contact us (see below).

## Permissions

| Permission | Required / Optional | Why |
|------------|---------------------|-----|
| `activeTab` | Required | To read selected text and the active tab when you interact with Dia |
| `sidePanel` | Required | To display Dia's lookup and tab-organization controls in the side panel |
| `storage` | Required | To save settings, device id, session token, custom tab titles, and undo state locally |
| `contextMenus` | Required | To add right-click actions for looking up selected text, renaming a tab, moving a tab, and reorganizing tabs |
| `scripting` | Required | To inject the text-selection listener, in-page overlays, and custom tab title updates |
| `tabs` | Required | To switch tabs, read open tab titles/addresses for Spotlight and (when triggered) Reorganize, and rename tabs |
| Host permission (`<all_urls>`) | Required | To run the selection listener and overlays on any webpage you read, and to reach Dia's backend |
| `tabGroups` | Optional | Requested on click when you use tab group features (Reorganize, Move tab to group, New Tab group picker, or auto-naming) |
| `history` | Optional | Requested on click inside Spotlight or Settings to search your local browsing history (never leaves your browser) |
| `sessions` | Optional | Requested on click inside Spotlight or Settings to search recently closed tabs and tabs from your other signed-in Chrome devices (never leaves your browser) |

## Contact

If you have questions or requests about this policy, open an issue on the GitHub
repository or email support@naturaldevs.com.
