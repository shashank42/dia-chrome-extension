# Dia — Privacy Policy

**Last updated:** June 24, 2026

## What Dia Does

Dia is a browser extension that lets you highlight text on any webpage and ask
questions about it using AI. Dia runs on a hosted AI service we operate — you do
not need to provide your own API key.

## Data We Process

To provide the service, Dia processes the following:

- **Account** — If you sign in, we store your email address and a verification
  history so we can authenticate you. Sign-in uses a one-time emailed code; we
  do not store passwords.
- **Your queries** — When you send a message, the highlighted text, your
  question, and that session's conversation history are sent to Dia's backend,
  which forwards them to our AI provider (OpenRouter) to generate a response.
  The page URL/title may accompany a selection. We log token counts and cost per
  request for billing and capacity planning; we do not sell your data.
- **Usage counts** — We keep per-device and per-account counters to enforce the
  free-query limit and your plan.
- **Analytics** — Dia uses Mixpanel to record anonymous product-usage events
  (e.g. app opened, query sent, answer received, paywall shown). These events
  contain counts, sizes, and timings only — **never** your highlighted text,
  questions, or AI responses. A random device identifier is used; once you sign
  in, events are associated with your account.
- **Payments** — Billing is handled by Paddle, our payment processor and
  merchant of record. Card details are entered on Paddle's checkout and are not
  seen or stored by Dia.

## Where Data Goes

- **Dia backend** (hosted by us) — receives your queries and account/usage data.
- **OpenRouter** — receives your prompt to generate the AI response.
  See https://openrouter.ai/privacy
- **Resend** — sends your sign-in code email. See https://resend.com/legal/privacy-policy
- **Mixpanel** — receives anonymous usage events. See https://mixpanel.com/legal/privacy-policy
- **Paddle** — processes payments. See https://www.paddle.com/legal/privacy

Locally, Dia stores your settings, a device id, and (if signed in) a session
token in your browser via Chrome's storage API.

## Your Choices

- You can use Dia without signing in until your free queries are used up.
- You can sign out at any time from the side panel, which clears your session.
- To request account or data deletion, contact us (see below).

## Permissions

| Permission | Why |
|------------|-----|
| `activeTab` | To capture text you select on the current page |
| `sidePanel` | To display the chat interface as a side panel |
| `storage` | To save your settings, device id, and session token locally |
| `contextMenus` | To add a right-click "Ask Dia" option on selected text |
| Host permission (`<all_urls>`) | To inject the text selection listener on any webpage, and to reach Dia's backend |

## Contact

If you have questions or requests about this policy, open an issue on the GitHub
repository or email the address on the Dia listing.
