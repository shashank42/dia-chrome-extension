"""Conversation storage (signed-in users) + the login-gated /api/history view.

Content is stored only for authenticated users and auto-deleted after
settings.content_retention_days (see digest.py cleanup).
"""

import logging
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from auth import resolve_identity
from config import settings
from database import get_db

router = APIRouter()
logger = logging.getLogger("dia.history")

_MAX_STORED_CHARS = 20000


async def store_message(
    db, user_id: str | None, device_id: str | None, session_id: str | None, role: str, content: str,
    page_url: str | None = None, page_title: str | None = None,
) -> None:
    """Persist one message. Anonymous messages are kept by device_id so they can
    be claimed onto the account when the user later signs in."""
    if (not user_id and not device_id) or not content:
        return
    await db.execute(
        "INSERT INTO messages (user_id, device_id, session_id, role, content, page_url, page_title) "
        "VALUES (?, ?, ?, ?, ?, ?, ?)",
        (user_id, device_id, session_id, role, content[:_MAX_STORED_CHARS],
         (page_url or "")[:2000] or None, (page_title or "")[:500] or None),
    )


async def update_timezone(db, user_id: str | None, tz: str | None) -> None:
    """Record the user's IANA timezone (from the browser) for digest timing."""
    if not user_id or not tz or len(tz) > 64:
        return
    await db.execute("UPDATE users SET timezone = ? WHERE id = ?", (tz, user_id))


@router.get("/api/history")
async def get_history(request: Request):
    db = await get_db()
    try:
        user_id, _ = await resolve_identity(request, db)
        if not user_id:
            return JSONResponse(status_code=401, content={"error": "not_authenticated"})

        cutoff = (
            datetime.now(timezone.utc) - timedelta(days=settings.content_retention_days)
        ).strftime("%Y-%m-%d %H:%M:%S")

        cur = await db.execute(
            "SELECT session_id, role, content, page_url, page_title, created_at FROM messages "
            "WHERE user_id = ? AND created_at >= ? ORDER BY created_at ASC",
            (user_id, cutoff),
        )
        sessions: dict[str, dict] = {}
        order: list[str] = []
        for r in await cur.fetchall():
            sid = r["session_id"] or "default"
            if sid not in sessions:
                sessions[sid] = {"session_id": sid, "started_at": r["created_at"],
                                 "page_url": r["page_url"], "page_title": r["page_title"], "messages": []}
                order.append(sid)
            if r["page_url"] and not sessions[sid]["page_url"]:
                sessions[sid]["page_url"] = r["page_url"]
                sessions[sid]["page_title"] = r["page_title"]
            sessions[sid]["messages"].append(
                {"role": r["role"], "content": r["content"], "created_at": r["created_at"]}
            )

        cur = await db.execute(
            "SELECT cover_date, summary FROM digests WHERE user_id = ? ORDER BY cover_date DESC LIMIT 30",
            (user_id,),
        )
        digests = [{"date": d["cover_date"], "summary": d["summary"]} for d in await cur.fetchall()]

        # Newest sessions first for display.
        return {"sessions": [sessions[s] for s in reversed(order)], "digests": digests}
    finally:
        await db.close()
