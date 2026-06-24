"""Plan resolution, free-tier gating (atomic), and spend accounting."""

import logging
from datetime import datetime, timezone

from config import settings
from pricing import MODEL_PRICING, estimate_cost

logger = logging.getLogger("dia.usage")


def _today() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%d")


async def get_plan(user_id: str | None, db) -> str:
    """"pro" if the user has ANY active/trialing/past_due subscription, else "free".

    Existence check over all rows (not just the latest by updated_at) so a
    more-recently-touched canceled row can't mask a still-active one. past_due
    is included so a transient failed renewal during Paddle dunning doesn't
    hard-cut a paying customer.
    """
    if not user_id:
        return "free"
    cursor = await db.execute(
        "SELECT 1 FROM subscriptions WHERE user_id = ? "
        "AND status IN ('active', 'trialing', 'past_due') LIMIT 1",
        (user_id,),
    )
    return "pro" if await cursor.fetchone() else "free"


def _free_subjects(user_id: str | None, device_id: str | None) -> list[str]:
    subs: list[str] = []
    if device_id:
        subs.append(f"device:{device_id}")
    if user_id:
        subs.append(f"user:{user_id}")
    return subs


async def get_free_used(user_id: str | None, device_id: str | None, db) -> int:
    """Lifetime free queries used = MAX across the device + user subjects."""
    subs = _free_subjects(user_id, device_id)
    if not subs:
        return 0
    placeholders = ",".join("?" for _ in subs)
    cursor = await db.execute(
        f"SELECT MAX(count) AS m FROM free_usage WHERE subject IN ({placeholders})",
        subs,
    )
    row = await cursor.fetchone()
    return (row["m"] or 0) if row else 0


async def _get_ip_daily(ip: str, db) -> int:
    cursor = await db.execute(
        "SELECT count FROM ip_daily WHERE ip = ? AND date = ?", (ip, _today())
    )
    row = await cursor.fetchone()
    return row["count"] if row else 0


async def reserve_query(
    user_id: str | None, device_id: str | None, ip: str | None, db
) -> dict | None:
    """Atomically check the free-tier gates and reserve one query.

    Returns None when allowed (and the counters are incremented), or a block
    dict ({"reason": "payment_required" | "rate_limited", ...}) when denied.
    Runs inside BEGIN IMMEDIATE so concurrent requests can't both pass the gate
    at the boundary (the check-then-increment is one atomic unit).
    """
    await db.execute("BEGIN IMMEDIATE")
    try:
        used = await get_free_used(user_id, device_id, db)
        if used >= settings.free_query_limit:
            await db.execute("ROLLBACK")
            return {"reason": "payment_required", "free_used": used,
                    "free_limit": settings.free_query_limit}

        ip_used = await _get_ip_daily(ip, db) if ip else 0
        if ip and ip_used >= settings.ip_daily_free_limit:
            await db.execute("ROLLBACK")
            return {"reason": "rate_limited"}

        for sub in _free_subjects(user_id, device_id):
            await db.execute(
                "INSERT INTO free_usage (subject, count) VALUES (?, 1) "
                "ON CONFLICT(subject) DO UPDATE SET count = count + 1, updated_at = datetime('now')",
                (sub,),
            )
        if ip:
            await db.execute(
                "INSERT INTO ip_daily (ip, date, count) VALUES (?, ?, 1) "
                "ON CONFLICT(ip, date) DO UPDATE SET count = count + 1",
                (ip, _today()),
            )
        await db.execute("COMMIT")
        return None
    except Exception:
        await db.execute("ROLLBACK")
        raise


async def refund_query(user_id: str | None, device_id: str | None, ip: str | None, db) -> None:
    """Give back a reserved query when the request didn't deliver a result."""
    for sub in _free_subjects(user_id, device_id):
        await db.execute(
            "UPDATE free_usage SET count = MAX(count - 1, 0), updated_at = datetime('now') "
            "WHERE subject = ?",
            (sub,),
        )
    if ip:
        await db.execute(
            "UPDATE ip_daily SET count = MAX(count - 1, 0) WHERE ip = ? AND date = ?",
            (ip, _today()),
        )


async def record_llm_usage(
    db,
    *,
    user_id: str | None,
    device_id: str | None,
    model: str,
    input_tokens: int,
    output_tokens: int,
    cached_tokens: int,
    plan: str,
    status: str,
) -> float:
    """Persist a per-request token + cost row. Returns the cost in USD."""
    cost = estimate_cost(model, input_tokens, output_tokens, cached_tokens)
    if model and model not in MODEL_PRICING:
        logger.warning("No pricing entry for model %s — cost recorded as 0.0", model)
    await db.execute(
        "INSERT INTO llm_usage (user_id, device_id, model, input_tokens, output_tokens, "
        "cached_tokens, cost_usd, plan, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (user_id, device_id, model, input_tokens, output_tokens, cached_tokens, cost, plan, status),
    )
    if status == "ok" and user_id:
        await db.execute(
            "INSERT INTO usage_daily (user_id, date, queries) VALUES (?, ?, 1) "
            "ON CONFLICT(user_id, date) DO UPDATE SET queries = queries + 1",
            (user_id, _today()),
        )
    return cost
