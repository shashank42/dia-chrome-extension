"""Passwordless email-code auth (lifted + slimmed from superlawyer).

Token format: ``base64url(payload).hex_hmac_sha256(payload)`` — a stateless,
self-verifying bearer token. No org/alias machinery; Dia identity is just
email + a client device_id used for free-tier carry-forward.
"""

import base64
import hashlib
import hmac
import ipaddress
import json
import logging
import secrets
import uuid
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, BackgroundTasks, HTTPException, Request
from pydantic import BaseModel

import digest
from config import settings
from database import get_db
from emailer import send_verification_code
from usage import get_free_used, get_plan

router = APIRouter()
logger = logging.getLogger("dia.auth")

# Abuse limits for the email-code flow.
_MAX_CODES_PER_HOUR = 5      # per email — caps email-bombing / Resend spend
_MAX_CODES_PER_IP_HOUR = 15  # per internet address, whatever the emails: a script can't mail thousands
_MAX_VERIFY_ATTEMPTS = 5     # per live code — caps online brute force


class SendCodeRequest(BaseModel):
    email: str


class VerifyCodeRequest(BaseModel):
    email: str
    code: str
    device_id: str | None = None
    timezone: str | None = None


def _generate_code() -> str:
    return f"{secrets.randbelow(10**6):06d}"


def make_token(user_id: str) -> str:
    now = int(datetime.now(timezone.utc).timestamp())
    exp = now + settings.jwt_ttl_days * 86400
    payload = json.dumps({"uid": user_id, "iat": now, "exp": exp})
    sig = hmac.new(settings.jwt_secret.encode(), payload.encode(), hashlib.sha256).hexdigest()
    return base64.urlsafe_b64encode(payload.encode()).decode() + "." + sig


def verify_token(token: str) -> str | None:
    """Return user_id if the token's signature is valid and it hasn't expired."""
    try:
        payload_b64, sig = token.split(".", 1)
        payload = base64.urlsafe_b64decode(payload_b64).decode()
        expected = hmac.new(settings.jwt_secret.encode(), payload.encode(), hashlib.sha256).hexdigest()
        if not hmac.compare_digest(sig, expected):
            return None
        data = json.loads(payload)
        exp = data.get("exp")
        if exp is not None and datetime.now(timezone.utc).timestamp() > exp:
            return None
        return data.get("uid")
    except Exception:
        return None


async def resolve_identity(request: Request, db) -> tuple[str | None, str | None]:
    """Extract (user_id, device_id) from a request's auth header + X-Device-Id.

    user_id is returned only for a valid token that maps to a real user.
    """
    user_id = None
    auth_header = request.headers.get("authorization", "")
    if auth_header.startswith("Bearer "):
        candidate = verify_token(auth_header[7:])
        if candidate:
            cursor = await db.execute("SELECT id FROM users WHERE id = ?", (candidate,))
            if await cursor.fetchone():
                user_id = candidate
    device_id = request.headers.get("x-device-id") or None
    return user_id, device_id


async def _account_state(user_id: str | None, device_id: str | None, email: str, verified: bool, db) -> dict:
    plan = await get_plan(user_id, db)
    used = await get_free_used(user_id, device_id, db)
    return {
        "id": user_id,
        "email": email,
        "email_verified": verified,
        "plan": plan,
        "free_used": used,
        "free_limit": settings.free_query_limit,
        "free_remaining": max(0, settings.free_query_limit - used),
    }


def _ip_key(request: Request) -> str | None:
    """The caller's address from nginx (X-Real-IP). IPv6 counts per /64: one home or phone owns all of it."""
    try:
        ip = ipaddress.ip_address((request.headers.get("x-real-ip") or "").strip())
    except ValueError:
        return None
    return f"code:{ipaddress.ip_network((ip, 64), strict=False) if ip.version == 6 else ip}"


@router.post("/auth/send-code")
async def send_code(req: SendCodeRequest, request: Request):
    email = req.email.strip().lower()
    if not email or "@" not in email:
        raise HTTPException(status_code=400, detail="Invalid email")

    db = await get_db()
    try:
        # Throttle: cap codes per email per hour (email-bomb / Resend-spend guard).
        cursor = await db.execute(
            "SELECT COUNT(*) AS n FROM auth_codes WHERE email = ? "
            "AND created_at > datetime('now', '-1 hour')",
            (email,),
        )
        if (await cursor.fetchone())["n"] >= _MAX_CODES_PER_HOUR:
            raise HTTPException(status_code=429, detail="Too many codes requested. Try again later.")

        # One statement, so requests arriving together can't slip past the limit. Kept in ip_daily, one row per hour.
        ip_key = _ip_key(request)
        if ip_key:
            hour = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H")
            cursor = await db.execute(
                "INSERT INTO ip_daily (ip, date, count) VALUES (?, ?, 1) "
                "ON CONFLICT(ip, date) DO UPDATE SET count = count + 1 WHERE count < ?",
                (ip_key, hour, _MAX_CODES_PER_IP_HOUR),
            )
            if cursor.rowcount == 0:
                logger.warning("send-code: address limit reached")
                raise HTTPException(status_code=429, detail="Too many codes requested. Try again later.")

        # Keep only one live code per email — invalidate prior unused ones.
        await db.execute("UPDATE auth_codes SET used = 1 WHERE email = ? AND used = 0", (email,))

        code = _generate_code()
        expires_at = (
            datetime.now(timezone.utc) + timedelta(minutes=settings.auth_code_expiry_minutes)
        ).isoformat()
        await db.execute(
            "INSERT INTO auth_codes (id, email, code, expires_at) VALUES (?, ?, ?, ?)",
            (str(uuid.uuid4()), email, code, expires_at),
        )
        await db.commit()
        await send_verification_code(email, code)
        return {"ok": True}
    finally:
        await db.close()


@router.post("/auth/verify")
async def verify_code(req: VerifyCodeRequest, background_tasks: BackgroundTasks):
    email = req.email.strip().lower()
    db = await get_db()
    try:
        now = datetime.now(timezone.utc).isoformat()
        cursor = await db.execute(
            "SELECT id, code, attempts FROM auth_codes "
            "WHERE email = ? AND used = 0 AND expires_at > ? "
            "ORDER BY created_at DESC LIMIT 1",
            (email, now),
        )
        row = await cursor.fetchone()
        if not row:
            raise HTTPException(status_code=401, detail="Invalid or expired code")

        if not hmac.compare_digest(row["code"], req.code.strip()):
            # Burn the code after too many wrong guesses (caps online brute force).
            new_attempts = row["attempts"] + 1
            if new_attempts >= _MAX_VERIFY_ATTEMPTS:
                await db.execute("UPDATE auth_codes SET used = 1, attempts = ? WHERE id = ?",
                                 (new_attempts, row["id"]))
            else:
                await db.execute("UPDATE auth_codes SET attempts = ? WHERE id = ?",
                                 (new_attempts, row["id"]))
            await db.commit()
            raise HTTPException(status_code=401, detail="Invalid or expired code")

        await db.execute("UPDATE auth_codes SET used = 1 WHERE id = ?", (row["id"],))

        cursor = await db.execute("SELECT id, welcome_sent FROM users WHERE email = ?", (email,))
        user_row = await cursor.fetchone()
        if user_row:
            user_id = user_row["id"]
            first_time = not user_row["welcome_sent"]
            await db.execute(
                "UPDATE users SET email_verified = 1, device_id = COALESCE(?, device_id), "
                "timezone = COALESCE(?, timezone), updated_at = datetime('now') WHERE id = ?",
                (req.device_id, req.timezone, user_id),
            )
        else:
            user_id = str(uuid.uuid4())
            first_time = True
            await db.execute(
                "INSERT INTO users (id, email, email_verified, device_id, timezone) VALUES (?, ?, 1, ?, ?)",
                (user_id, email, req.device_id, req.timezone),
            )

        # Claim this device's anonymous conversations onto the account so chats
        # made before signing in aren't lost.
        if req.device_id:
            await db.execute(
                "UPDATE messages SET user_id = ? WHERE device_id = ? AND (user_id IS NULL OR user_id = '')",
                (user_id, req.device_id),
            )

        # Carry the device's prior free usage onto the account so signing in
        # never resets the allowance (and vice versa).
        if req.device_id:
            cursor = await db.execute(
                "SELECT count FROM free_usage WHERE subject = ?", (f"device:{req.device_id}",)
            )
            drow = await cursor.fetchone()
            if drow and drow["count"]:
                await db.execute(
                    "INSERT INTO free_usage (subject, count) VALUES (?, ?) "
                    "ON CONFLICT(subject) DO UPDATE SET count = MAX(count, excluded.count), "
                    "updated_at = datetime('now')",
                    (f"user:{user_id}", drow["count"]),
                )

        await db.commit()
        logger.info("User verified: %s (id=%s, first_time=%s)", email, user_id, first_time)

        # First sign-in → a Welcome email plus an immediate digest of conversations
        # so far (runs in the background so verify stays fast).
        if first_time:
            await db.execute("UPDATE users SET welcome_sent = 1 WHERE id = ?", (user_id,))
            await db.commit()
            background_tasks.add_task(digest.send_welcome_digest, email)

        token = make_token(user_id)
        state = await _account_state(user_id, req.device_id, email, True, db)
        return {"token": token, "user": state}
    finally:
        await db.close()


@router.get("/auth/me")
async def get_me(request: Request):
    db = await get_db()
    try:
        user_id, device_id = await resolve_identity(request, db)
        email, verified = "", False
        if user_id:
            cursor = await db.execute(
                "SELECT email, email_verified FROM users WHERE id = ?", (user_id,)
            )
            row = await cursor.fetchone()
            if row:
                email = row["email"] or ""
                verified = bool(row["email_verified"])
        return await _account_state(user_id, device_id, email, verified, db)
    finally:
        await db.close()
