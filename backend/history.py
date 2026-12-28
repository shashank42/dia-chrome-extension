"""Conversation storage (signed-in users) + the login-gated /api/history view.

Content is stored only for authenticated users and auto-deleted after
settings.content_retention_days (see digest.py cleanup).
"""

import logging
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from auth import resolve_identity
from config import settings
from database import get_db
from usage import get_plan

router = APIRouter()
logger = logging.getLogger("dia.history")

_MAX_STORED_CHARS = 20000


def _streak(dates: list[str]) -> int:
    """Current consecutive-day streak (UTC) ending today or yesterday."""
    if not dates:
        return 0
    have = set(dates)
    today = datetime.now(timezone.utc).date()
    d = today if today.isoformat() in have else today - timedelta(days=1)
    if d.isoformat() not in have:
        return 0
    n = 0
    while d.isoformat() in have:
        n += 1
        d -= timedelta(days=1)
    return n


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


@router.get("/api/stats")
async def get_stats(request: Request):
    """Lifetime usage stats for the current identity (user or device)."""
    db = await get_db()
    try:
        user_id, device_id = await resolve_identity(request, db)
        conds, params = [], []
        if user_id:
            conds.append("user_id = ?"); params.append(user_id)
        if device_id:
            conds.append("device_id = ?"); params.append(device_id)
        if not conds:
            return {"lookups": 0, "tokens": 0, "tokens_in": 0, "tokens_out": 0,
                    "days_active": 0, "streak": 0, "member_since": None, "plan": "free"}

        where = "(" + " OR ".join(conds) + ") AND status = 'ok' AND (purpose IS NULL OR purpose = 'chat')"
        cur = await db.execute(
            f"SELECT COUNT(*) AS n, COALESCE(SUM(input_tokens),0) AS ti, "
            f"COALESCE(SUM(output_tokens),0) AS too, MIN(ts) AS first FROM llm_usage WHERE {where}",
            params,
        )
        row = await cur.fetchone()
        cur = await db.execute(
            f"SELECT DISTINCT substr(ts,1,10) AS d FROM llm_usage WHERE {where} ORDER BY d", params
        )
        dates = [r["d"] for r in await cur.fetchall()]

        return {
            "lookups": row["n"],
            "tokens": row["ti"] + row["too"],
            "tokens_in": row["ti"],
            "tokens_out": row["too"],
            "days_active": len(dates),
            "streak": _streak(dates),
            "member_since": (row["first"] or "")[:10] or None,
            "plan": await get_plan(user_id, db),
        }
    finally:
        await db.close()


class FeedbackRequest(BaseModel):
    rating: int | None = None
    text: str | None = None


@router.post("/api/feedback")
async def post_feedback(request: Request, body: FeedbackRequest):
    db = await get_db()
    try:
        user_id, device_id = await resolve_identity(request, db)
        rating = body.rating if (body.rating and 1 <= body.rating <= 5) else None
        text = (body.text or "").strip()[:4000]
        if not rating and not text:
            return JSONResponse(status_code=400, content={"error": "empty_feedback"})
        await db.execute(
            "INSERT INTO feedback (user_id, device_id, rating, text) VALUES (?, ?, ?, ?)",
            (user_id, device_id, rating, text or None),
        )
        await db.commit()
        logger.info("feedback rating=%s user=%s chars=%d", rating, user_id, len(text))
        return {"ok": True}
    finally:
        await db.close()
