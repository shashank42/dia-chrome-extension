"""Daily conversation digest job.

Run hourly (systemd timer). For each signed-in user whose local time is
DIGEST_HOUR_LOCAL (9 AM), email a grouped digest of YESTERDAY's conversations —
sub-conversations with headers, a summary report, and the full log — then post it
to the web journal. Also deletes content older than the retention window.

  python digest.py                 # hourly pass (cron entry)
  python digest.py test <email> [days_back]   # force-send a digest now (testing)
"""

import html as _html
import json
import logging
import sqlite3
import sys
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import httpx

from config import settings

logging.basicConfig(level=logging.INFO, format="%(asctime)s dia.digest %(levelname)s %(message)s")
log = logging.getLogger("dia.digest")


def db_conn() -> sqlite3.Connection:
    c = sqlite3.connect(settings.db_path)
    c.row_factory = sqlite3.Row
    return c


# ---------- summarization ----------

def _extract_json(s: str) -> str:
    a, b = s.find("{"), s.rfind("}")
    return s[a:b + 1] if a >= 0 and b > a else s


def _openrouter(prompt: str) -> str:
    key = settings.openrouter_api_key
    if not key:
        return ""
    try:
        r = httpx.post(
            settings.openrouter_base_url.rstrip("/") + "/chat/completions",
            headers={
                "Authorization": f"Bearer {key}",
                "Content-Type": "application/json",
                "HTTP-Referer": settings.http_referer,
                "X-Title": settings.x_title,
            },
            json={
                "model": settings.model,
                "messages": [{"role": "user", "content": prompt}],
                "response_format": {"type": "json_object"},
                "max_tokens": 1400,
                "temperature": 0.3,
            },
            timeout=120,
        )
        if r.status_code == 200:
            return r.json()["choices"][0]["message"]["content"]
        log.warning("summarize HTTP %d: %s", r.status_code, r.text[:200])
    except Exception as e:  # noqa: BLE001
        log.warning("summarize error: %s", e)
    return ""


def summarize_day(sessions: list[dict]) -> tuple[str, list[dict], str]:
    """One LLM call → (overall_summary, [{title, summary} per session], subject)."""
    blocks = []
    for i, s in enumerate(sessions):
        lines = [f"{m['role'].upper()}: {m['content'][:1200]}" for m in s["messages"][:40]]
        blocks.append(f"### Conversation {i + 1}\n" + "\n".join(lines))
    transcript = "\n\n".join(blocks)[:18000]
    prompt = (
        "You are creating a daily reading digest for a user of a reading-lookup tool. "
        "Return ONLY JSON of the form "
        '{"subject": "<a 4-7 word email subject describing what the user looked up '
        "today; convey the actual topics, sentence case, no date, no quotes>\", "
        '"overall": "<2-3 sentence summary of the day\'s themes>", '
        '"sessions": [{"title": "<3-6 word title>", "summary": "<1-2 sentence summary>"}]} '
        "with exactly one sessions entry per conversation, in order. "
        f"Conversations:\n\n{transcript}"
    )
    raw = _openrouter(prompt)
    try:
        data = json.loads(_extract_json(raw))
    except Exception:
        data = {}
    return (
        (data.get("overall") or "").strip(),
        (data.get("sessions") or []),
        (data.get("subject") or "").strip().strip('"')[:80],
    )


# ---------- rendering ----------

def render_email(cover_date: str, overall: str, sessions: list[dict], meta: list[dict],
                 welcome: bool = False) -> str:
    """Light-mode digest email. Each conversation is its own card with generous
    spacing so chats read as distinct, structured blocks."""
    def esc(t):
        return _html.escape(t or "")

    PAGE = "#f3f4f6"; CARD = "#ffffff"; BORDER = "#e6e8eb"
    INK = "#111827"; MUTED = "#6b7280"; SUBTLE = "#9ca3af"; ACCENT = "#4f6bf6"
    YOU_BG = "#eef1ff"; DIA_BG = "#f7f8fa"
    FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif"

    eyebrow = "Welcome to Dia 👋" if welcome else "Your reading digest"
    intro = (overall or (
        "Here's a recap of what you've looked up so far. You'll get a digest like this "
        "each morning you use Dia." if welcome else "Here are your conversations."))

    out = [f"""\
<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:{PAGE};font-family:{FONT};">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:{PAGE};">
<tr><td align="center" style="padding:32px 16px;">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;">

  <tr><td style="padding:0 4px 18px;">
    <table role="presentation" cellpadding="0" cellspacing="0" width="100%"><tr>
      <td style="vertical-align:middle;">
        <span style="display:inline-block;width:30px;height:30px;border-radius:9px;background:{ACCENT};color:#fff;font-weight:800;font-size:17px;text-align:center;line-height:30px;vertical-align:middle;">D</span>
        <span style="color:{INK};font-size:17px;font-weight:700;vertical-align:middle;margin-left:9px;">Dia</span>
      </td>
      <td align="right" style="vertical-align:middle;color:{SUBTLE};font-size:13px;">{esc(cover_date)}</td>
    </tr></table>
  </td></tr>

  <tr><td style="background:{CARD};border:1px solid {BORDER};border-radius:14px;padding:22px 22px;">
    <div style="color:{ACCENT};font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.6px;margin-bottom:8px;">{esc(eyebrow)}</div>
    <div style="color:{INK};font-size:15px;line-height:1.6;">{esc(intro)}</div>
  </td></tr>
"""]

    for i, s in enumerate(sessions):
        m = meta[i] if i < len(meta) else {}
        title = esc(m.get("title") or f"Conversation {i + 1}")
        summ = esc(m.get("summary") or "")
        src = ""
        if s.get("page_url"):
            label = esc(s.get("page_title") or s["page_url"])
            if len(label) > 64:
                label = label[:61] + "…"
            src = (f'<a href="{esc(s["page_url"])}" style="display:inline-block;background:#f1f3f9;'
                   f'color:{ACCENT};font-size:12px;text-decoration:none;padding:5px 10px;border-radius:8px;">'
                   f'🔗 {label}</a>')

        turns = []
        for msg in s["messages"]:
            you = msg["role"] == "user"
            who = "You" if you else "Dia"
            wcol = ACCENT if you else MUTED
            bg = YOU_BG if you else DIA_BG
            turns.append(f"""\
      <tr><td style="padding-bottom:8px;">
        <div style="color:{wcol};font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.5px;margin-bottom:4px;">{who}</div>
        <div style="background:{bg};border-radius:10px;padding:11px 13px;color:{INK};font-size:13.5px;line-height:1.55;white-space:pre-wrap;">{esc(msg["content"])}</div>
      </td></tr>""")

        out.append(f"""\
  <tr><td style="height:14px;line-height:14px;font-size:0;">&nbsp;</td></tr>
  <tr><td style="background:{CARD};border:1px solid {BORDER};border-radius:14px;padding:20px 22px;">
    <div style="color:{INK};font-size:16px;font-weight:700;line-height:1.3;">{title}</div>
    {f'<div style="color:{MUTED};font-size:13.5px;line-height:1.5;margin-top:5px;">{summ}</div>' if summ else ''}
    {f'<div style="margin-top:10px;">{src}</div>' if src else ''}
    <div style="height:1px;background:{BORDER};margin:14px 0;"></div>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
{''.join(turns)}
    </table>
  </td></tr>""")

    out.append(f"""\
  <tr><td style="padding:26px 8px 8px;text-align:center;">
    <a href="{esc(settings.journal_url)}" style="display:inline-block;background:{ACCENT};color:#fff;font-size:14px;font-weight:600;text-decoration:none;padding:11px 20px;border-radius:10px;">Open your journal</a>
    <div style="color:{SUBTLE};font-size:12px;margin-top:16px;line-height:1.5;">Conversations are kept for {settings.content_retention_days} days, then deleted.<br>You receive this only on days you use Dia.</div>
  </td></tr>

</table>
</td></tr></table></body></html>""")
    return "".join(out)


def _group_rows(rows) -> list[dict]:
    """Group ordered message rows into sub-conversations by session_id."""
    sessions: list[dict] = []
    idx: dict[str, int] = {}
    for r in rows:
        sid = r["session_id"] or "default"
        if sid not in idx:
            idx[sid] = len(sessions)
            sessions.append({"session_id": sid, "messages": [], "page_url": None, "page_title": None})
        s = sessions[idx[sid]]
        if r["page_url"] and not s["page_url"]:
            s["page_url"], s["page_title"] = r["page_url"], r["page_title"]
        s["messages"].append({"role": r["role"], "content": r["content"]})
    return sessions


def send_welcome_digest(email: str) -> None:
    """First-sign-in welcome + an immediate digest of conversations so far."""
    conn = db_conn()
    try:
        u = conn.execute("SELECT id, email FROM users WHERE email=?", (email.lower(),)).fetchone()
        if not u:
            return
        now = datetime.now(timezone.utc)
        rows = conn.execute(
            "SELECT session_id, role, content, page_url, page_title, created_at FROM messages "
            "WHERE user_id=? AND created_at>=? ORDER BY created_at ASC",
            (u["id"], (now - timedelta(days=2)).strftime("%Y-%m-%d %H:%M:%S")),
        ).fetchall()
        sessions = _group_rows(rows)
        overall, meta, subject = summarize_day(sessions) if sessions else ("", [], "")
        html = render_email(now.date().isoformat(), overall, sessions, meta, welcome=True)
        subj = f"Welcome to Dia 👋 — {subject}" if subject else "Welcome to Dia 👋"
        send_email(u["email"], subj, html)
        log.info("welcome digest sent to %s (%d conversations)", email, len(sessions))
    finally:
        conn.close()


def send_email(to: str, subject: str, html: str) -> None:
    if not settings.resend_api_key:
        log.warning("RESEND_API_KEY not set — skipping email to %s", to)
        return
    r = httpx.post(
        "https://api.resend.com/emails",
        headers={"Authorization": f"Bearer {settings.resend_api_key}"},
        json={"from": settings.auth_from_email, "to": [to], "subject": subject, "html": html},
        timeout=25,
    )
    if r.status_code not in (200, 201):
        log.error("Resend %d for %s: %s", r.status_code, to, r.text[:200])


# ---------- pass ----------

def process_user(conn, user, cover_date: str, utc_start: str, utc_end: str, force=False) -> str:
    if not force:
        if conn.execute(
            "SELECT 1 FROM digests WHERE user_id=? AND cover_date=?", (user["id"], cover_date)
        ).fetchone():
            return "exists"

    rows = conn.execute(
        "SELECT session_id, role, content, page_url, page_title, created_at FROM messages "
        "WHERE user_id=? AND created_at>=? AND created_at<? ORDER BY created_at ASC",
        (user["id"], utc_start, utc_end),
    ).fetchall()
    if not rows:
        return "empty"

    sessions = _group_rows(rows)
    overall, meta, subject = summarize_day(sessions)
    html = render_email(cover_date, overall, sessions, meta)
    send_email(user["email"], f"Your Dia digest — {subject or cover_date}", html)
    conn.execute(
        "INSERT OR REPLACE INTO digests (user_id, cover_date, summary, html) VALUES (?, ?, ?, ?)",
        (user["id"], cover_date, overall, html),
    )
    conn.commit()
    return "sent"


def cleanup(conn) -> None:
    cut = (datetime.now(timezone.utc) - timedelta(days=settings.content_retention_days)).strftime("%Y-%m-%d %H:%M:%S")
    conn.execute("DELETE FROM messages WHERE created_at < ?", (cut,))
    cutd = (datetime.now(timezone.utc) - timedelta(days=settings.content_retention_days)).date().isoformat()
    conn.execute("DELETE FROM digests WHERE cover_date < ?", (cutd,))
    conn.commit()


def hourly_pass() -> None:
    conn = db_conn()
    users = conn.execute(
        "SELECT id, email, timezone FROM users "
        "WHERE timezone IS NOT NULL AND email_verified=1 AND email NOT LIKE 'paddle_%'"
    ).fetchall()
    now_utc = datetime.now(timezone.utc)
    for u in users:
        try:
            tz = ZoneInfo(u["timezone"])
        except Exception:
            continue
        local = now_utc.astimezone(tz)
        if local.hour != settings.digest_hour_local:
            continue
        cover = local.date() - timedelta(days=1)
        start_local = datetime(cover.year, cover.month, cover.day, tzinfo=tz)
        end_local = start_local + timedelta(days=1)
        res = process_user(
            conn, u, cover.isoformat(),
            start_local.astimezone(timezone.utc).strftime("%Y-%m-%d %H:%M:%S"),
            end_local.astimezone(timezone.utc).strftime("%Y-%m-%d %H:%M:%S"),
        )
        log.info("digest user=%s date=%s -> %s", u["email"], cover, res)
    cleanup(conn)
    conn.close()


def test_send(email: str, days_back: int = 1) -> None:
    conn = db_conn()
    u = conn.execute("SELECT id, email, timezone FROM users WHERE email=?", (email.lower(),)).fetchone()
    if not u:
        print(f"No user with email {email}")
        return
    now = datetime.now(timezone.utc)
    start = now - timedelta(days=days_back)
    end = now + timedelta(minutes=1)  # include messages from the current moment
    res = process_user(
        conn, u, now.date().isoformat(),
        start.strftime("%Y-%m-%d %H:%M:%S"), end.strftime("%Y-%m-%d %H:%M:%S"),
        force=True,
    )
    print(f"Digest for {email} (last {days_back}d) -> {res}")
    conn.close()


if __name__ == "__main__":
    if len(sys.argv) >= 3 and sys.argv[1] == "test":
        test_send(sys.argv[2], int(sys.argv[3]) if len(sys.argv) > 3 else 1)
    else:
        hourly_pass()
