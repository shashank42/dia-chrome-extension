"""Paddle billing webhook + signature verification.

Verifies the ``Paddle-Signature`` header (HMAC-SHA256 over ``"{ts}:{raw_body}"``)
before trusting any event, then processes subscription, transaction, and
adjustment events idempotently (``event_id``), in any arrival order
(``occurred_at``), and atomically inside ``BEGIN IMMEDIATE`` transactions.
"""

import hashlib
import hmac
import json
import logging
import re
import time
import uuid
from datetime import datetime, timezone

import httpx
from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse

from config import settings
from database import get_db

router = APIRouter()
logger = logging.getLogger("dia.paddle")

# Reject events whose signed timestamp is older than this (replay protection).
_MAX_SIGNATURE_AGE_S = 300

_FRAC_RE = re.compile(r"(\.\d{6})\d+")

_SUBSCRIPTION_EVENTS = frozenset({
    "subscription.created",
    "subscription.trialing",
    "subscription.activated",
    "subscription.updated",
    "subscription.resumed",
    "subscription.past_due",
    "subscription.paused",
    "subscription.canceled",
})

_SUBSCRIPTION_DEFAULT_STATUS = {
    "subscription.created": "active",
    "subscription.trialing": "trialing",
    "subscription.activated": "active",
    "subscription.updated": "active",
    "subscription.resumed": "active",
    "subscription.past_due": "past_due",
    "subscription.paused": "paused",
    "subscription.canceled": "canceled",
}

# Tie-breaker order ONLY when two different subscription events share the exact
# same occurred_at timestamp (e.g., created + activated emitted together).
_SUBSCRIPTION_EVENT_RANK = {
    "subscription.created": 1,
    "subscription.trialing": 2,
    "subscription.activated": 3,
    "subscription.updated": 4,
    "subscription.resumed": 5,
    "subscription.past_due": 6,
    "subscription.paused": 7,
    "subscription.canceled": 8,
}

_TRANSACTION_EVENTS = frozenset({
    "transaction.completed",
    "transaction.paid",
})

_ADJUSTMENT_EVENTS = frozenset({
    "adjustment.created",
    "adjustment.updated",
})

_ADJUSTMENT_EVENT_RANK = {
    "adjustment.created": 1,
    "adjustment.updated": 2,
}

_ADJUSTMENT_STATUS_RANK = {
    "pending_approval": 1,
    "approved": 2,
    "rejected": 3,
    "reversed": 4,
}

_HANDLED_EVENTS = _SUBSCRIPTION_EVENTS | _TRANSACTION_EVENTS | _ADJUSTMENT_EVENTS


class PaddleTransientError(Exception):
    """Retryable upstream failure (network, 408, 429, 5xx) — respond 500."""


def _normalize_ts(raw: str | None) -> str | None:
    """Parse an ISO-8601/RFC-3339 timestamp to fixed-width UTC for safe ordering."""
    if not raw or not isinstance(raw, str):
        return None
    s = raw.strip()
    if not s:
        return None
    s = _FRAC_RE.sub(r"\1", s)
    try:
        dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")
    except ValueError:
        logger.warning("Unparseable Paddle timestamp: %r", raw)
        return None


def _parse_amount(val) -> int | None:
    """Parse Paddle minor-unit string/int amount (e.g. '749' or '-749') -> abs int."""
    if val is None or isinstance(val, bool):
        return None
    try:
        return abs(int(str(val).strip()))
    except (ValueError, TypeError):
        return None


def _is_newer_event(
    incoming_at: str | None,
    incoming_rank: int,
    existing_at: str | None,
    existing_rank: int,
) -> bool:
    """Return True if an incoming event should supersede the stored state."""
    if not existing_at:
        return True
    if not incoming_at:
        return False
    if incoming_at > existing_at:
        return True
    if incoming_at < existing_at:
        return False
    return incoming_rank >= existing_rank


def _is_placeholder_email(email: str | None) -> bool:
    e = (email or "").strip().lower()
    return e.startswith("paddle_") and e.endswith("@unknown")


def _extract_payload_email(data: dict) -> str:
    custom = data.get("custom_data") if isinstance(data.get("custom_data"), dict) else {}
    customer = data.get("customer") if isinstance(data.get("customer"), dict) else {}
    raw = custom.get("email") or customer.get("email") or ""
    email = str(raw).strip().lower()
    if email and "@" in email and not _is_placeholder_email(email):
        return email
    return ""


async def _fetch_customer_email(customer_id: str) -> str:
    """Look up a Paddle customer's email via the Customers API.

    Raises PaddleTransientError on passing failures (network/timeout, 408, 429,
    5xx, malformed JSON) so the webhook answers 500 and Paddle retries instead
    of creating a placeholder user. Returns "" when no API key is set or on
    permanent 4xx (e.g. 404).
    """
    if not settings.paddle_api_key:
        return ""
    base = (
        "https://sandbox-api.paddle.com"
        if settings.paddle_environment == "sandbox"
        else "https://api.paddle.com"
    )
    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            resp = await client.get(
                f"{base}/customers/{customer_id}",
                headers={"Authorization": f"Bearer {settings.paddle_api_key}"},
            )
    except (httpx.HTTPError, OSError) as e:
        logger.warning("Paddle customers API transport error for %s: %s", customer_id, e)
        raise PaddleTransientError("Customer email fetch failed (network)") from e

    if resp.status_code == 200:
        try:
            payload = resp.json()
        except Exception as e:  # noqa: BLE001
            logger.warning("Paddle customers API invalid JSON for %s: %s", customer_id, e)
            raise PaddleTransientError("Customer email fetch returned invalid JSON") from e
        if not isinstance(payload, dict):
            raise PaddleTransientError("Customer email fetch returned non-object JSON")
        return str((payload.get("data") or {}).get("email") or "").strip().lower()

    if resp.status_code in (408, 429) or resp.status_code >= 500:
        logger.warning("Paddle customers API transient HTTP %d for %s", resp.status_code, customer_id)
        raise PaddleTransientError(f"Customer email fetch HTTP {resp.status_code}")

    logger.warning("Paddle customers API permanent HTTP %d for %s", resp.status_code, customer_id)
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


async def _is_for_dia(db, data: dict) -> bool:
    """The Paddle account sells other products too and sends every event to every destination.

    False only when the event names its products and none is Dia's, and the subscription is not one we already hold.
    """
    ours = {i for i in (settings.paddle_product_id, settings.paddle_price_id) if i}
    named: set[str] = set()
    for item in data.get("items") if isinstance(data.get("items"), list) else []:
        price = item.get("price") if isinstance(item, dict) else None
        if isinstance(price, dict):
            named.update(str(price[k]) for k in ("id", "product_id") if price.get(k))
    if not ours or not named or ours & named:
        return True
    cur = await db.execute(
        "SELECT 1 FROM subscriptions WHERE paddle_subscription_id IN (?, ?)",
        (str(data.get("id") or ""), str(data.get("subscription_id") or "")),
    )
    return await cur.fetchone() is not None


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
        body = json.loads(raw)
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid JSON")
    if not isinstance(body, dict):
        raise HTTPException(status_code=400, detail="Invalid JSON")

    event_id = str(body.get("event_id") or "").strip() or None
    event_type = str(body.get("event_type") or "").strip()
    occurred_at = _normalize_ts(body.get("occurred_at"))
    data = body.get("data")
    if data is None:
        data = {}
    if not isinstance(data, dict):
        raise HTTPException(status_code=400, detail="Invalid JSON")

    logger.info("Paddle webhook: type=%s id=%s occurred_at=%s", event_type, event_id, occurred_at)

    if event_type not in _HANDLED_EVENTS:
        logger.debug("Unhandled Paddle event: %s", event_type)
        return {"ok": True}

    db = None
    in_tx = False
    try:
        db = await get_db()
        # Fast-path dedup before any outbound API call or write lock.
        if event_id:
            cur = await db.execute("SELECT 1 FROM paddle_events WHERE event_id = ?", (event_id,))
            if await cur.fetchone():
                logger.info("Duplicate Paddle event skipped: %s (%s)", event_id, event_type)
                return {"ok": True}

        if not await _is_for_dia(db, data):
            logger.info("Paddle %s is for another product: ignored", event_type)
            return {"ok": True}

        # Fetch customer email outside BEGIN IMMEDIATE so SQLite write locks are
        # never held across network I/O.
        fetched_email = ""
        if event_type in _SUBSCRIPTION_EVENTS:
            paddle_sub_id = str(data.get("id") or "").strip()
            paddle_customer_id = str(data.get("customer_id") or "").strip()
            if paddle_sub_id and await _needs_email_fetch(db, data, paddle_sub_id, paddle_customer_id):
                fetched_email = await _fetch_customer_email(paddle_customer_id)
        elif event_type in _TRANSACTION_EVENTS:
            paddle_sub_id = str(data.get("subscription_id") or "").strip()
            paddle_customer_id = str(data.get("customer_id") or "").strip()
            if paddle_customer_id and await _transaction_needs_email_fetch(
                db, data, paddle_sub_id, paddle_customer_id
            ):
                fetched_email = await _fetch_customer_email(paddle_customer_id)

        # Apply the event effect and record event_id in one atomic transaction.
        await db.execute("BEGIN IMMEDIATE")
        in_tx = True

        if event_id:
            cur = await db.execute("SELECT 1 FROM paddle_events WHERE event_id = ?", (event_id,))
            if await cur.fetchone():
                await db.execute("ROLLBACK")
                in_tx = False
                logger.info("Duplicate Paddle event skipped in tx: %s (%s)", event_id, event_type)
                return {"ok": True}

        if event_type in _SUBSCRIPTION_EVENTS:
            await _apply_subscription_event_in_tx(db, event_type, data, occurred_at, fetched_email)
        elif event_type in _TRANSACTION_EVENTS:
            await _apply_transaction_event_in_tx(db, event_type, data, occurred_at, fetched_email)
        elif event_type in _ADJUSTMENT_EVENTS:
            await _apply_adjustment_event_in_tx(db, event_type, data, occurred_at)

        if event_id:
            await db.execute(
                "INSERT INTO paddle_events (event_id, event_type, occurred_at) VALUES (?, ?, ?)",
                (event_id, event_type, occurred_at),
            )

        await db.execute("COMMIT")
        in_tx = False
        return {"ok": True}
    except Exception as e:  # noqa: BLE001
        if in_tx:
            try:
                await db.execute("ROLLBACK")
            except Exception:
                pass
        # Log full detail server-side; return 500 with a generic body so Paddle retries.
        logger.error("Paddle webhook handler error (%s, id=%s): %s", event_type, event_id, e, exc_info=True)
        return JSONResponse(status_code=500, content={"ok": False, "error": "internal_error"})
    finally:
        if db is not None:
            await db.close()


async def _find_placeholder_user_ids(
    db, paddle_sub_id: str, paddle_customer_id: str
) -> list[str]:
    """Return user IDs of any paddle_*@unknown placeholder rows tied to this customer/sub."""
    found: list[str] = []
    seen: set[str] = set()

    def _add(uid: str | None) -> None:
        if uid and uid not in seen:
            seen.add(uid)
            found.append(uid)

    if paddle_customer_id:
        cur = await db.execute(
            "SELECT id FROM users WHERE email = ?",
            (f"paddle_{paddle_customer_id}@unknown",),
        )
        row = await cur.fetchone()
        if row:
            _add(row["id"])

        cur = await db.execute(
            "SELECT DISTINCT u.id FROM subscriptions s JOIN users u ON u.id = s.user_id "
            "WHERE s.paddle_customer_id = ? AND u.email LIKE 'paddle_%@unknown'",
            (paddle_customer_id,),
        )
        for r in await cur.fetchall():
            _add(r["id"])

    if paddle_sub_id:
        cur = await db.execute(
            "SELECT id FROM users WHERE email = ?",
            (f"paddle_sub_{paddle_sub_id}@unknown",),
        )
        row = await cur.fetchone()
        if row:
            _add(row["id"])

        cur = await db.execute(
            "SELECT u.id FROM subscriptions s JOIN users u ON u.id = s.user_id "
            "WHERE s.paddle_subscription_id = ? AND u.email LIKE 'paddle_%@unknown'",
            (paddle_sub_id,),
        )
        row = await cur.fetchone()
        if row:
            _add(row["id"])

    return found


async def _find_real_user_by_custom_id(db, data: dict) -> str | None:
    custom = data.get("custom_data") if isinstance(data.get("custom_data"), dict) else {}
    uid = custom.get("user_id")
    if not uid:
        return None
    cur = await db.execute("SELECT id, email FROM users WHERE id = ?", (uid,))
    row = await cur.fetchone()
    if row and not _is_placeholder_email(row["email"]):
        return row["id"]
    return None


async def _find_existing_real_user(
    db, data: dict, paddle_sub_id: str, paddle_customer_id: str
) -> str | None:
    """Return an existing non-placeholder user_id matching custom_data, sub, or customer."""
    uid = await _find_real_user_by_custom_id(db, data)
    if uid:
        return uid

    if paddle_sub_id:
        cur = await db.execute(
            "SELECT u.id, u.email FROM subscriptions s JOIN users u ON u.id = s.user_id "
            "WHERE s.paddle_subscription_id = ?",
            (paddle_sub_id,),
        )
        row = await cur.fetchone()
        if row and not _is_placeholder_email(row["email"]):
            return row["id"]

    if paddle_customer_id:
        cur = await db.execute(
            "SELECT u.id FROM subscriptions s JOIN users u ON u.id = s.user_id "
            "WHERE s.paddle_customer_id = ? "
            "AND (u.email IS NULL OR u.email NOT LIKE 'paddle_%@unknown') LIMIT 1",
            (paddle_customer_id,),
        )
        row = await cur.fetchone()
        if row:
            return row["id"]

    return None


async def _needs_email_fetch(
    db, data: dict, paddle_sub_id: str, paddle_customer_id: str
) -> bool:
    """Return True if we should fetch customer email from Paddle API before the tx."""
    if not paddle_customer_id or _extract_payload_email(data):
        return False
    return (await _find_existing_real_user(db, data, paddle_sub_id, paddle_customer_id)) is None


async def _transaction_needs_email_fetch(
    db, data: dict, paddle_sub_id: str, paddle_customer_id: str
) -> bool:
    """For transaction events, only fetch email if an existing placeholder needs merging."""
    if not paddle_customer_id or _extract_payload_email(data):
        return False
    if not await _find_placeholder_user_ids(db, paddle_sub_id, paddle_customer_id):
        return False
    return (await _find_real_user_by_custom_id(db, data)) is None


async def _merge_placeholder_user(db, placeholder_id: str, target_id: str) -> None:
    """Fold a paddle_*@unknown placeholder user into a real account without losing data."""
    if not placeholder_id or not target_id or placeholder_id == target_id:
        return

    cur = await db.execute(
        "SELECT email, device_id, timezone FROM users WHERE id = ?",
        (placeholder_id,),
    )
    prow = await cur.fetchone()
    if not prow or not _is_placeholder_email(prow["email"]):
        return

    await db.execute(
        "UPDATE users SET "
        "device_id = COALESCE(device_id, ?), "
        "timezone = COALESCE(timezone, ?), "
        "updated_at = datetime('now') "
        "WHERE id = ?",
        (prow["device_id"], prow["timezone"], target_id),
    )

    await db.execute(
        "UPDATE subscriptions SET user_id = ?, updated_at = datetime('now') WHERE user_id = ?",
        (target_id, placeholder_id),
    )

    await db.execute(
        "INSERT INTO usage_daily (user_id, date, queries) "
        "SELECT ?, date, queries FROM usage_daily WHERE user_id = ? "
        "ON CONFLICT(user_id, date) DO UPDATE SET queries = queries + excluded.queries",
        (target_id, placeholder_id),
    )
    await db.execute("DELETE FROM usage_daily WHERE user_id = ?", (placeholder_id,))

    ph_subject = f"user:{placeholder_id}"
    tgt_subject = f"user:{target_id}"
    await db.execute(
        "INSERT INTO free_usage (subject, count, updated_at) "
        "SELECT ?, count, updated_at FROM free_usage WHERE subject = ? "
        "ON CONFLICT(subject) DO UPDATE SET count = MAX(count, excluded.count), "
        "updated_at = datetime('now')",
        (tgt_subject, ph_subject),
    )
    await db.execute("DELETE FROM free_usage WHERE subject = ?", (ph_subject,))

    ph_tabs = f"tabs_auto:user:{placeholder_id}"
    tgt_tabs = f"tabs_auto:user:{target_id}"
    await db.execute(
        "INSERT INTO ip_daily (ip, date, count) "
        "SELECT ?, date, count FROM ip_daily WHERE ip = ? "
        "ON CONFLICT(ip, date) DO UPDATE SET count = count + excluded.count",
        (tgt_tabs, ph_tabs),
    )
    await db.execute("DELETE FROM ip_daily WHERE ip = ?", (ph_tabs,))

    await db.execute("UPDATE llm_usage SET user_id = ? WHERE user_id = ?", (target_id, placeholder_id))
    await db.execute("UPDATE messages SET user_id = ? WHERE user_id = ?", (target_id, placeholder_id))
    await db.execute("UPDATE feedback SET user_id = ? WHERE user_id = ?", (target_id, placeholder_id))

    await db.execute("UPDATE OR IGNORE digests SET user_id = ? WHERE user_id = ?", (target_id, placeholder_id))
    await db.execute("DELETE FROM digests WHERE user_id = ?", (placeholder_id,))

    await db.execute("DELETE FROM users WHERE id = ?", (placeholder_id,))
    logger.info("Merged placeholder user %s into %s", placeholder_id, target_id)


async def _resolve_user_in_tx(
    db,
    data: dict,
    paddle_sub_id: str,
    paddle_customer_id: str,
    fetched_email: str,
    *,
    create_placeholder: bool = True,
) -> str | None:
    """Link a Paddle event to a Dia user inside an active transaction.

    Priority: custom_data.user_id -> existing non-placeholder user on this
    subscription/customer -> user by email (promoting or merging any existing
    paddle_*@unknown placeholder) -> placeholder user (only when email is
    genuinely absent, never on transient API failures).
    """
    placeholders = await _find_placeholder_user_ids(db, paddle_sub_id, paddle_customer_id)

    async def _merge_all(target_id: str) -> str:
        for ph_id in placeholders:
            if ph_id != target_id:
                await _merge_placeholder_user(db, ph_id, target_id)
        return target_id

    existing_real = await _find_existing_real_user(db, data, paddle_sub_id, paddle_customer_id)
    if existing_real:
        return await _merge_all(existing_real)

    email = _extract_payload_email(data) or (fetched_email.strip().lower() if fetched_email else "")
    if email and _is_placeholder_email(email):
        email = ""

    if email:
        cur = await db.execute("SELECT id FROM users WHERE email = ?", (email,))
        urow = await cur.fetchone()
        if urow:
            return await _merge_all(urow["id"])

        if placeholders:
            keep_id = placeholders[0]
            await db.execute(
                "UPDATE users SET email = ?, email_verified = 1, updated_at = datetime('now') "
                "WHERE id = ?",
                (email, keep_id),
            )
            logger.info("Promoted placeholder user %s to email %s", keep_id, email)
            return await _merge_all(keep_id)

        new_id = str(uuid.uuid4())
        await db.execute(
            "INSERT INTO users (id, email, email_verified) VALUES (?, ?, 1) "
            "ON CONFLICT(email) DO NOTHING",
            (new_id, email),
        )
        cur = await db.execute("SELECT id FROM users WHERE email = ?", (email,))
        urow = await cur.fetchone()
        logger.info("Resolved/created user from Paddle checkout email: %s", email)
        return urow["id"]

    if not create_placeholder:
        return None

    if placeholders:
        return placeholders[0]

    ph_email = (
        f"paddle_{paddle_customer_id}@unknown"
        if paddle_customer_id
        else f"paddle_sub_{paddle_sub_id}@unknown"
    )
    placeholder_id = str(uuid.uuid4())
    await db.execute(
        "INSERT INTO users (id, email, email_verified) VALUES (?, ?, 0) "
        "ON CONFLICT(email) DO NOTHING",
        (placeholder_id, ph_email),
    )
    cur = await db.execute("SELECT id FROM users WHERE email = ?", (ph_email,))
    prow = await cur.fetchone()
    logger.warning(
        "Created/reused placeholder user %s for Paddle customer=%s sub=%s",
        ph_email, paddle_customer_id, paddle_sub_id,
    )
    return prow["id"]


def _extract_subscription_fields(data: dict, event_type: str) -> dict:
    items = data.get("items") if isinstance(data.get("items"), list) else []
    price_id = None
    trial_end = None
    for item in items:
        if not isinstance(item, dict):
            continue
        if price_id is None:
            price = item.get("price")
            if isinstance(price, dict) and price.get("id"):
                price_id = price.get("id")
        if trial_end is None:
            td = item.get("trial_dates")
            if isinstance(td, dict) and td.get("ends_at"):
                trial_end = td.get("ends_at")
    # Fallback for payloads that carry trial_dates at top level.
    if trial_end is None and isinstance(data.get("trial_dates"), dict):
        trial_end = data["trial_dates"].get("ends_at")

    cbp = data.get("current_billing_period")
    current_period_end = cbp.get("ends_at") if isinstance(cbp, dict) else None

    default_status = _SUBSCRIPTION_DEFAULT_STATUS.get(event_type, "active")
    raw_status = str(data.get("status") or "").strip().lower()
    status = raw_status or default_status

    return {
        "paddle_sub_id": str(data.get("id") or "").strip(),
        "paddle_customer_id": str(data.get("customer_id") or "").strip(),
        "status": status,
        "price_id": price_id,
        "current_period_end": current_period_end,
        "trial_end": trial_end,
    }


async def _apply_subscription_event_in_tx(
    db, event_type: str, data: dict, occurred_at: str | None, fetched_email: str
) -> None:
    fields = _extract_subscription_fields(data, event_type)
    paddle_sub_id = fields["paddle_sub_id"]
    if not paddle_sub_id:
        logger.warning("Paddle %s missing data.id — ignoring", event_type)
        return

    paddle_customer_id = fields["paddle_customer_id"]
    status = fields["status"]
    price_id = fields["price_id"]
    current_period_end = fields["current_period_end"]
    trial_end = fields["trial_end"]

    # Always resolve user first so an existing paddle_*@unknown placeholder is
    # joined to the real email account even if this subscription event is older.
    user_id = await _resolve_user_in_tx(
        db, data, paddle_sub_id, paddle_customer_id, fetched_email, create_placeholder=True
    )

    cur = await db.execute(
        "SELECT id, status, last_event_at, last_event_type "
        "FROM subscriptions WHERE paddle_subscription_id = ?",
        (paddle_sub_id,),
    )
    existing = await cur.fetchone()
    incoming_rank = _SUBSCRIPTION_EVENT_RANK.get(event_type, 4)

    if existing:
        existing_rank = _SUBSCRIPTION_EVENT_RANK.get(existing["last_event_type"] or "", 0)
        if not _is_newer_event(occurred_at, incoming_rank, existing["last_event_at"], existing_rank):
            # Older event: never overwrite status/last_event_at, only backfill NULL metadata.
            await db.execute(
                "UPDATE subscriptions SET "
                "paddle_customer_id = COALESCE(NULLIF(paddle_customer_id, ''), ?), "
                "price_id = COALESCE(price_id, ?), "
                "current_period_end = COALESCE(current_period_end, ?), "
                "trial_end = COALESCE(trial_end, ?), "
                "updated_at = datetime('now') "
                "WHERE paddle_subscription_id = ?",
                (paddle_customer_id or None, price_id, current_period_end, trial_end, paddle_sub_id),
            )
            await _sync_latest_transaction_and_revocation_in_tx(db, paddle_sub_id)
            logger.info(
                "Ignored stale Paddle %s (%s) for sub=%s (kept %s @ %s)",
                event_type, occurred_at, paddle_sub_id,
                existing["status"], existing["last_event_at"],
            )
            return

    await db.execute(
        "INSERT INTO subscriptions ("
        "    id, user_id, paddle_subscription_id, paddle_customer_id, "
        "    status, plan, price_id, current_period_end, trial_end, "
        "    last_event_at, last_event_type"
        ") VALUES (?, ?, ?, ?, ?, 'monthly', ?, ?, ?, ?, ?) "
        "ON CONFLICT(paddle_subscription_id) DO UPDATE SET "
        "    user_id = excluded.user_id, "
        "    paddle_customer_id = COALESCE(NULLIF(excluded.paddle_customer_id, ''), subscriptions.paddle_customer_id), "
        "    status = excluded.status, "
        "    price_id = COALESCE(excluded.price_id, subscriptions.price_id), "
        "    current_period_end = COALESCE(excluded.current_period_end, subscriptions.current_period_end), "
        "    trial_end = COALESCE(excluded.trial_end, subscriptions.trial_end), "
        "    last_event_at = COALESCE(excluded.last_event_at, subscriptions.last_event_at), "
        "    last_event_type = excluded.last_event_type, "
        "    updated_at = datetime('now')",
        (
            str(uuid.uuid4()),
            user_id,
            paddle_sub_id,
            paddle_customer_id or None,
            status,
            price_id,
            current_period_end,
            trial_end,
            occurred_at,
            event_type,
        ),
    )
    await _sync_latest_transaction_and_revocation_in_tx(db, paddle_sub_id)
    logger.info("Subscription upserted: sub=%s user=%s status=%s event=%s",
                paddle_sub_id, user_id, status, event_type)


async def _apply_transaction_event_in_tx(
    db, event_type: str, data: dict, occurred_at: str | None, fetched_email: str
) -> None:
    txn_id = str(data.get("id") or "").strip()
    if not txn_id:
        logger.warning("Paddle %s missing data.id — ignoring", event_type)
        return

    sub_id = str(data.get("subscription_id") or "").strip()
    customer_id = str(data.get("customer_id") or "").strip()
    origin = str(data.get("origin") or "").strip().lower()
    txn_status = str(data.get("status") or "").strip().lower() or "completed"
    paid_at = _normalize_ts(data.get("billed_at")) or occurred_at

    details = data.get("details") if isinstance(data.get("details"), dict) else {}
    totals = details.get("totals") if isinstance(details.get("totals"), dict) else {}
    amount_total = _parse_amount(totals.get("grand_total"))
    if amount_total is None:
        amount_total = _parse_amount(totals.get("total"))
    currency_code = str(totals.get("currency_code") or data.get("currency_code") or "").strip().upper() or None

    # If a placeholder user exists for this customer/sub and we now know the
    # real account, merge it (never create a new placeholder from a txn event).
    if (customer_id or sub_id) and await _find_placeholder_user_ids(db, sub_id, customer_id):
        await _resolve_user_in_tx(
            db, data, sub_id, customer_id, fetched_email, create_placeholder=False
        )

    # Payment-method-change transactions ($0) are not paid billing transactions.
    stored_amount = 0 if origin == "subscription_payment_method_change" else amount_total

    await db.execute(
        "INSERT INTO paddle_transactions ("
        "    paddle_transaction_id, paddle_subscription_id, paddle_customer_id, "
        "    amount_total, currency_code, paid_at, status"
        ") VALUES (?, ?, ?, ?, ?, ?, ?) "
        "ON CONFLICT(paddle_transaction_id) DO UPDATE SET "
        "    paddle_subscription_id = COALESCE(NULLIF(excluded.paddle_subscription_id, ''), paddle_transactions.paddle_subscription_id), "
        "    paddle_customer_id = COALESCE(NULLIF(excluded.paddle_customer_id, ''), paddle_transactions.paddle_customer_id), "
        "    amount_total = COALESCE(excluded.amount_total, paddle_transactions.amount_total), "
        "    currency_code = COALESCE(excluded.currency_code, paddle_transactions.currency_code), "
        "    paid_at = COALESCE(excluded.paid_at, paddle_transactions.paid_at), "
        "    status = COALESCE(NULLIF(excluded.status, ''), paddle_transactions.status), "
        "    updated_at = datetime('now')",
        (
            txn_id,
            sub_id or None,
            customer_id or None,
            stored_amount,
            currency_code,
            paid_at,
            txn_status,
        ),
    )

    if sub_id:
        await _sync_latest_transaction_and_revocation_in_tx(db, sub_id)
        logger.info("Transaction %s (%s) recorded for sub=%s amount=%s",
                    txn_id, event_type, sub_id, stored_amount)


async def _apply_adjustment_event_in_tx(
    db, event_type: str, data: dict, occurred_at: str | None
) -> None:
    adj_id = str(data.get("id") or "").strip()
    txn_id = str(data.get("transaction_id") or "").strip()
    action = str(data.get("action") or "").strip().lower()
    if not adj_id or not txn_id or not action:
        logger.warning("Paddle %s missing id/transaction_id/action — ignoring", event_type)
        return

    sub_id = str(data.get("subscription_id") or "").strip() or None
    if not sub_id:
        cur = await db.execute(
            "SELECT paddle_subscription_id FROM paddle_transactions WHERE paddle_transaction_id = ?",
            (txn_id,),
        )
        trow = await cur.fetchone()
        if trow and trow["paddle_subscription_id"]:
            sub_id = trow["paddle_subscription_id"]
    if not sub_id:
        cur = await db.execute(
            "SELECT paddle_subscription_id FROM subscriptions WHERE latest_paid_transaction_id = ? LIMIT 1",
            (txn_id,),
        )
        srow = await cur.fetchone()
        if srow and srow["paddle_subscription_id"]:
            sub_id = srow["paddle_subscription_id"]
    if not sub_id:
        cur = await db.execute(
            "SELECT paddle_subscription_id FROM paddle_adjustments "
            "WHERE paddle_transaction_id = ? AND paddle_subscription_id IS NOT NULL LIMIT 1",
            (txn_id,),
        )
        arow = await cur.fetchone()
        if arow and arow["paddle_subscription_id"]:
            sub_id = arow["paddle_subscription_id"]

    raw_type = str(data.get("type") or "").strip().lower()
    adj_type = raw_type if raw_type in ("full", "partial") else None
    status = str(data.get("status") or "").strip().lower() or None

    totals = data.get("totals") if isinstance(data.get("totals"), dict) else {}
    amount_total = _parse_amount(totals.get("total"))
    currency_code = str(totals.get("currency_code") or data.get("currency_code") or "").strip().upper() or None

    items = data.get("items") if isinstance(data.get("items"), list) else []
    has_partial_item = 1 if any(
        isinstance(it, dict) and str(it.get("type") or "").strip().lower() in ("partial", "tax", "proration")
        for it in items
    ) else 0

    incoming_rank = (
        _ADJUSTMENT_EVENT_RANK.get(event_type, 1) * 10
        + _ADJUSTMENT_STATUS_RANK.get(status or "", 0)
    )

    cur = await db.execute(
        "SELECT last_event_at, last_event_type, status FROM paddle_adjustments "
        "WHERE paddle_adjustment_id = ?",
        (adj_id,),
    )
    existing = await cur.fetchone()
    if existing:
        existing_rank = (
            _ADJUSTMENT_EVENT_RANK.get(existing["last_event_type"] or "", 1) * 10
            + _ADJUSTMENT_STATUS_RANK.get(existing["status"] or "", 0)
        )
        if not _is_newer_event(occurred_at, incoming_rank, existing["last_event_at"], existing_rank):
            if sub_id:
                await db.execute(
                    "UPDATE paddle_adjustments SET "
                    "paddle_subscription_id = COALESCE(paddle_subscription_id, ?), "
                    "updated_at = datetime('now') WHERE paddle_adjustment_id = ?",
                    (sub_id, adj_id),
                )
            logger.info("Ignored stale Paddle %s (%s) for adj=%s", event_type, occurred_at, adj_id)
            return

    await db.execute(
        "INSERT INTO paddle_adjustments ("
        "    paddle_adjustment_id, paddle_transaction_id, paddle_subscription_id, "
        "    action, adj_type, status, amount_total, currency_code, "
        "    has_partial_item, last_event_at, last_event_type"
        ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) "
        "ON CONFLICT(paddle_adjustment_id) DO UPDATE SET "
        "    paddle_transaction_id = excluded.paddle_transaction_id, "
        "    paddle_subscription_id = COALESCE(excluded.paddle_subscription_id, paddle_adjustments.paddle_subscription_id), "
        "    action = excluded.action, "
        "    adj_type = COALESCE(excluded.adj_type, paddle_adjustments.adj_type), "
        "    status = COALESCE(excluded.status, paddle_adjustments.status), "
        "    amount_total = COALESCE(excluded.amount_total, paddle_adjustments.amount_total), "
        "    currency_code = COALESCE(excluded.currency_code, paddle_adjustments.currency_code), "
        "    has_partial_item = MAX(excluded.has_partial_item, paddle_adjustments.has_partial_item), "
        "    last_event_at = COALESCE(excluded.last_event_at, paddle_adjustments.last_event_at), "
        "    last_event_type = excluded.last_event_type, "
        "    updated_at = datetime('now')",
        (
            adj_id,
            txn_id,
            sub_id,
            action,
            adj_type,
            status,
            amount_total,
            currency_code,
            has_partial_item,
            occurred_at,
            event_type,
        ),
    )

    affected_subs: set[str] = set()
    if sub_id:
        affected_subs.add(sub_id)
    cur = await db.execute(
        "SELECT paddle_subscription_id FROM subscriptions WHERE latest_paid_transaction_id = ?",
        (txn_id,),
    )
    for r in await cur.fetchall():
        if r["paddle_subscription_id"]:
            affected_subs.add(r["paddle_subscription_id"])

    if affected_subs:
        for sid in affected_subs:
            await _sync_latest_transaction_and_revocation_in_tx(db, sid)
    elif action == "refund" and status == "approved" and adj_type is None and not has_partial_item and amount_total is None:
        logger.warning(
            "Ambiguous approved refund %s (txn=%s, no linked subscription yet): "
            "cannot determine full vs partial; keeping Pro",
            adj_id, txn_id,
        )


async def _fetch_txn_totals(db, txn_id: str) -> tuple[int | None, str | None]:
    cur = await db.execute(
        "SELECT amount_total, currency_code FROM paddle_transactions "
        "WHERE paddle_transaction_id = ?",
        (txn_id,),
    )
    row = await cur.fetchone()
    if not row:
        return None, None
    return row["amount_total"], row["currency_code"]


async def _sync_latest_transaction_and_revocation_in_tx(db, paddle_sub_id: str) -> None:
    """Recompute latest_paid_transaction_id and access_revoked for a subscription."""
    if not paddle_sub_id:
        return

    cur = await db.execute(
        "SELECT id, status, latest_paid_transaction_id, latest_paid_at, access_revoked "
        "FROM subscriptions WHERE paddle_subscription_id = ?",
        (paddle_sub_id,),
    )
    sub = await cur.fetchone()
    if not sub:
        return

    # 1. Pick the latest paid transaction for this subscription (ignoring explicit $0 txns).
    cur = await db.execute(
        "SELECT paddle_transaction_id, amount_total, currency_code, paid_at "
        "FROM paddle_transactions "
        "WHERE paddle_subscription_id = ? "
        "AND (amount_total IS NULL OR amount_total > 0) "
        "ORDER BY (paid_at IS NULL) ASC, paid_at DESC, rowid DESC LIMIT 1",
        (paddle_sub_id,),
    )
    latest_txn = await cur.fetchone()

    latest_txn_id = sub["latest_paid_transaction_id"]
    latest_paid_at = sub["latest_paid_at"]
    txn_amount_total = None
    txn_currency = None

    if latest_txn:
        cand_id = latest_txn["paddle_transaction_id"]
        cand_at = latest_txn["paid_at"]
        if (
            not latest_txn_id
            or not latest_paid_at
            or (cand_at and cand_at >= latest_paid_at)
        ):
            latest_txn_id = cand_id
            latest_paid_at = cand_at or latest_paid_at
            txn_amount_total = latest_txn["amount_total"]
            txn_currency = latest_txn["currency_code"]
        else:
            txn_amount_total, txn_currency = await _fetch_txn_totals(db, latest_txn_id)
    elif latest_txn_id:
        txn_amount_total, txn_currency = await _fetch_txn_totals(db, latest_txn_id)

    # 2. Fetch adjustments for the subscription's latest paid transaction.
    if latest_txn_id:
        cur = await db.execute(
            "SELECT paddle_adjustment_id, paddle_transaction_id, action, adj_type, "
            "status, amount_total, currency_code, has_partial_item, last_event_at "
            "FROM paddle_adjustments WHERE paddle_transaction_id = ?",
            (latest_txn_id,),
        )
        adjs = await cur.fetchall()
    else:
        # Pre-existing subscription with no recorded transaction.completed yet:
        # evaluate adjustments on the most recent transaction referenced for this sub.
        cur = await db.execute(
            "SELECT paddle_transaction_id FROM paddle_adjustments "
            "WHERE paddle_subscription_id = ? "
            "ORDER BY (last_event_at IS NULL) ASC, last_event_at DESC, rowid DESC LIMIT 1",
            (paddle_sub_id,),
        )
        adj_txn = await cur.fetchone()
        if adj_txn:
            target_txn_id = adj_txn["paddle_transaction_id"]
            cur = await db.execute(
                "SELECT paddle_adjustment_id, paddle_transaction_id, action, adj_type, "
                "status, amount_total, currency_code, has_partial_item, last_event_at "
                "FROM paddle_adjustments WHERE paddle_transaction_id = ?",
                (target_txn_id,),
            )
            adjs = await cur.fetchall()
            txn_amount_total, txn_currency = await _fetch_txn_totals(db, target_txn_id)
        else:
            adjs = []

    # 3. Decide whether Pro is revoked on this transaction.
    full_refund_revoked = False
    approved_chargebacks: list[str | None] = []
    approved_cb_reversals: list[str | None] = []

    for adj in adjs:
        action = (adj["action"] or "").lower()
        status = (adj["status"] or "").lower()

        if action == "refund":
            if status != "approved":
                continue
            adj_type = adj["adj_type"]
            if adj_type == "full":
                full_refund_revoked = True
            elif adj_type == "partial" or adj["has_partial_item"]:
                continue
            else:
                adj_amt = adj["amount_total"]
                cur_ok = (
                    not adj["currency_code"]
                    or not txn_currency
                    or adj["currency_code"] == txn_currency
                )
                if adj_amt is not None and txn_amount_total is not None and txn_amount_total > 0 and cur_ok:
                    if adj_amt >= txn_amount_total:
                        full_refund_revoked = True
                else:
                    logger.warning(
                        "Cannot determine full vs partial for approved refund %s "
                        "(sub=%s txn=%s adj_amt=%s txn_amt=%s); keeping Pro",
                        adj["paddle_adjustment_id"],
                        paddle_sub_id,
                        adj["paddle_transaction_id"],
                        adj_amt,
                        txn_amount_total,
                    )

        elif action == "chargeback":
            if status == "approved":
                approved_chargebacks.append(adj["last_event_at"])

        elif action == "chargeback_reverse":
            if status == "approved":
                approved_cb_reversals.append(adj["last_event_at"])

    chargeback_revoked = False
    if approved_chargebacks:
        if len(approved_cb_reversals) < len(approved_chargebacks):
            chargeback_revoked = True
        else:
            cb_ts = [t for t in approved_chargebacks if t]
            rev_ts = [t for t in approved_cb_reversals if t]
            if cb_ts and rev_ts and max(cb_ts) > max(rev_ts):
                chargeback_revoked = True

    new_revoked = 1 if (full_refund_revoked or chargeback_revoked) else 0

    if (
        latest_txn_id != sub["latest_paid_transaction_id"]
        or latest_paid_at != sub["latest_paid_at"]
        or new_revoked != (sub["access_revoked"] or 0)
    ):
        await db.execute(
            "UPDATE subscriptions SET latest_paid_transaction_id = ?, latest_paid_at = ?, "
            "access_revoked = ?, updated_at = datetime('now') "
            "WHERE paddle_subscription_id = ?",
            (latest_txn_id, latest_paid_at, new_revoked, paddle_sub_id),
        )
        logger.info(
            "Subscription %s sync: latest_txn=%s access_revoked=%d (status=%s)",
            paddle_sub_id, latest_txn_id, new_revoked, sub["status"],
        )
