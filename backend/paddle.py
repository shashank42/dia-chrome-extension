"""Paddle billing webhook + signature verification.

Unlike the superlawyer original, this verifies the ``Paddle-Signature`` header
(HMAC-SHA256 over ``"{ts}:{raw_body}"``) before trusting any event, so a forged
POST can't grant someone a subscription.
"""

import hashlib
import hmac
import logging
import time
import uuid

import httpx
from fastapi import APIRouter, HTTPException, Request

from config import settings
from database import get_db

router = APIRouter()
logger = logging.getLogger("dia.paddle")

# Reject events whose signed timestamp is older than this (replay protection).
_MAX_SIGNATURE_AGE_S = 300


async def _fetch_customer_email(customer_id: str) -> str:
    """Look up a Paddle customer's email via the API (best-effort)."""
    if not settings.paddle_api_key:
        return ""
    base = "https://sandbox-api.paddle.com" if settings.paddle_environment == "sandbox" else "https://api.paddle.com"
    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            resp = await client.get(
                f"{base}/customers/{customer_id}",
                headers={"Authorization": f"Bearer {settings.paddle_api_key}"},
            )
        if resp.status_code == 200:
            return ((resp.json().get("data") or {}).get("email") or "")
        logger.warning("Paddle customers API %d for %s", resp.status_code, customer_id)
    except Exception as e:  # noqa: BLE001
        logger.warning("Paddle customers API error for %s: %s", customer_id, e)
    return ""


def verify_signature(raw_body: bytes, signature_header: str, secret: str) -> bool:
    """Validate a Paddle ``Paddle-Signature: ts=...;h1=...`` header."""
    if not signature_header:
        return False
    parts = {}
    for seg in signature_header.split(";"):
        if ":" in seg:  # tolerate "k:v" just in case
            k, _, v = seg.partition(":")
        else:
            k, _, v = seg.partition("=")
        parts[k.strip()] = v.strip()
    ts, h1 = parts.get("ts"), parts.get("h1")
    if not ts or not h1:
        return False
    try:
        if abs(time.time() - int(ts)) > _MAX_SIGNATURE_AGE_S:
            logger.warning("Paddle signature timestamp outside allowed window")
            return False
    except ValueError:
        return False
    signed = f"{ts}:".encode() + raw_body
    expected = hmac.new(secret.encode(), signed, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, h1)


@router.post("/webhooks/paddle")
async def paddle_webhook(request: Request):
    raw = await request.body()

    # Fail CLOSED: never apply subscription changes from an unverified webhook.
    # A missing secret is a misconfiguration, not a reason to trust the caller.
    if not settings.paddle_webhook_secret:
        logger.error("PADDLE_WEBHOOK_SECRET not set — refusing to process Paddle webhook")
        raise HTTPException(status_code=503, detail="Webhook verification not configured")
    sig = request.headers.get("paddle-signature", "")
    if not verify_signature(raw, sig, settings.paddle_webhook_secret):
        logger.warning("Rejected Paddle webhook: bad signature")
        raise HTTPException(status_code=403, detail="Invalid signature")

    try:
        body = await request.json()
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid JSON")

    event_type = body.get("event_type", "")
    data = body.get("data", {}) or {}
    logger.info("Paddle webhook: %s", event_type)

    db = await get_db()
    try:
        if event_type in (
            "subscription.created",
            "subscription.updated",
            "subscription.activated",
            "subscription.resumed",
        ):
            await _upsert_subscription(data, db)
        elif event_type in ("subscription.canceled", "subscription.paused"):
            await _cancel_subscription(data, db)
        elif event_type == "transaction.completed":
            sub_id = data.get("subscription_id")
            if sub_id:
                logger.info("Transaction completed for subscription %s", sub_id)
        else:
            logger.debug("Unhandled Paddle event: %s", event_type)
        return {"ok": True}
    except Exception as e:  # noqa: BLE001
        # Log full detail server-side; never echo internal error text to the caller.
        logger.error("Paddle webhook handler error (%s): %s", event_type, e, exc_info=True)
        return {"ok": False}
    finally:
        await db.close()


async def _upsert_subscription(data: dict, db) -> None:
    paddle_sub_id = data.get("id", "")
    paddle_customer_id = data.get("customer_id", "")
    status = data.get("status", "active")
    items = data.get("items") or []
    price_id = None
    if items and isinstance(items[0], dict):
        price_id = (items[0].get("price") or {}).get("id")
    current_period_end = (data.get("current_billing_period") or {}).get("ends_at")
    trial_end = (data.get("trial_dates") or {}).get("ends_at") if data.get("trial_dates") else None

    user_id = await _resolve_user(data, paddle_customer_id, db)

    cursor = await db.execute(
        "SELECT id FROM subscriptions WHERE paddle_subscription_id = ?", (paddle_sub_id,)
    )
    if await cursor.fetchone():
        await db.execute(
            "UPDATE subscriptions SET user_id = ?, status = ?, price_id = ?, "
            "current_period_end = ?, trial_end = ?, updated_at = datetime('now') "
            "WHERE paddle_subscription_id = ?",
            (user_id, status, price_id, current_period_end, trial_end, paddle_sub_id),
        )
    else:
        await db.execute(
            "INSERT INTO subscriptions (id, user_id, paddle_subscription_id, paddle_customer_id, "
            "status, plan, price_id, current_period_end, trial_end) "
            "VALUES (?, ?, ?, ?, ?, 'monthly', ?, ?, ?)",
            (str(uuid.uuid4()), user_id, paddle_sub_id, paddle_customer_id,
             status, price_id, current_period_end, trial_end),
        )
    await db.commit()
    logger.info("Subscription upserted: sub=%s user=%s status=%s", paddle_sub_id, user_id, status)


async def _cancel_subscription(data: dict, db) -> None:
    paddle_sub_id = data.get("id", "")
    status = data.get("status", "canceled")
    await db.execute(
        "UPDATE subscriptions SET status = ?, updated_at = datetime('now') "
        "WHERE paddle_subscription_id = ?",
        (status, paddle_sub_id),
    )
    await db.commit()
    logger.info("Subscription %s -> %s", paddle_sub_id, status)


async def _resolve_user(data: dict, paddle_customer_id: str, db) -> str:
    """Link a Paddle event to a Dia user.

    Priority: custom_data.user_id (passed at checkout) -> existing subscription
    for this customer -> user by checkout email -> create placeholder user.
    """
    custom = data.get("custom_data") or {}
    uid = custom.get("user_id")
    if uid:
        cursor = await db.execute("SELECT id FROM users WHERE id = ?", (uid,))
        if await cursor.fetchone():
            return uid

    cursor = await db.execute(
        "SELECT user_id FROM subscriptions WHERE paddle_customer_id = ? LIMIT 1",
        (paddle_customer_id,),
    )
    row = await cursor.fetchone()
    if row:
        return row["user_id"]

    # custom_data.email (set at checkout) first; Paddle Billing subscription
    # webhooks do NOT embed customer.email, so fall back to the Customers API.
    email = (custom.get("email") or (data.get("customer") or {}).get("email") or "").lower()
    if not email and paddle_customer_id:
        email = (await _fetch_customer_email(paddle_customer_id)).lower()

    if email:
        cursor = await db.execute("SELECT id FROM users WHERE email = ?", (email,))
        urow = await cursor.fetchone()
        if urow:
            return urow["id"]
        new_id = str(uuid.uuid4())
        await db.execute(
            "INSERT INTO users (id, email, email_verified) VALUES (?, ?, 1)", (new_id, email)
        )
        await db.commit()
        logger.info("Created user from Paddle checkout email: %s", email)
        return new_id

    placeholder = str(uuid.uuid4())
    await db.execute(
        "INSERT INTO users (id, email, email_verified) VALUES (?, ?, 0)",
        (placeholder, f"paddle_{paddle_customer_id}@unknown"),
    )
    await db.commit()
    logger.warning("Created placeholder user for Paddle customer %s", paddle_customer_id)
    return placeholder
