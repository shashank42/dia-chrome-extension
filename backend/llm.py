"""Backend LLM proxy.

The extension no longer talks to any model directly. It POSTs a conversation to
``/api/chat``; this module enforces the free-tier gate, calls OpenRouter with a
server-held key, streams the OpenAI-style SSE straight back to the client, and
records token usage + USD spend once the stream ends.
"""

import itertools
import json
import logging

import httpx
from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, Field

import history
from auth import resolve_identity
from config import settings
from database import get_db
from usage import get_plan, record_llm_usage, refund_query, reserve_query

router = APIRouter()
logger = logging.getLogger("dia.llm")

# Limits to keep a single request bounded (defense against abuse / runaway cost).
_MAX_MESSAGES = 60
_MAX_CONTENT_CHARS = 24000
_MAX_SYSTEM_CHARS = 8000


class ChatMessage(BaseModel):
    role: str
    content: str


class ChatRequest(BaseModel):
    messages: list[ChatMessage] = Field(default_factory=list)
    system_prompt: str | None = None
    session_id: str | None = None
    timezone: str | None = None
    page_url: str | None = None
    page_title: str | None = None


def _api_keys() -> list[str]:
    keys = [k for k in (settings.openrouter_api_key, settings.openrouter_api_key_2) if k]
    return keys


_key_cycle = itertools.cycle(_api_keys()) if _api_keys() else None


def _next_key() -> str | None:
    return next(_key_cycle) if _key_cycle else None


def _sanitize(req: ChatRequest) -> tuple[list[dict], str | None]:
    msgs: list[dict] = []
    for m in req.messages[-_MAX_MESSAGES:]:
        role = m.role if m.role in ("user", "assistant", "system") else "user"
        content = (m.content or "")[:_MAX_CONTENT_CHARS]
        if content:
            msgs.append({"role": role, "content": content})
    system = (req.system_prompt or settings.default_system_prompt)[:_MAX_SYSTEM_CHARS]
    return msgs, system


def _client_ip(request: Request) -> str | None:
    """Real client IP via nginx-set headers, falling back to the socket peer."""
    xreal = request.headers.get("x-real-ip")
    if xreal:
        return xreal.strip()
    xff = request.headers.get("x-forwarded-for")
    if xff:
        return xff.split(",")[0].strip()
    return request.client.host if request.client else None


def _extract_assistant_text(buffer: str) -> str:
    """Concatenate all streamed delta.content into the full assistant reply."""
    parts: list[str] = []
    for line in buffer.split("\n"):
        line = line.strip()
        if not line.startswith("data:"):
            continue
        payload = line[5:].strip()
        if payload in ("", "[DONE]"):
            continue
        try:
            obj = json.loads(payload)
        except Exception:
            continue
        c = ((obj.get("choices") or [{}])[0].get("delta") or {}).get("content")
        if c:
            parts.append(c)
    return "".join(parts)


def _extract_usage(buffer: str) -> tuple[dict | None, bool]:
    """Scan accumulated SSE text for the final usage object + any content delta."""
    usage = None
    got_content = False
    for line in buffer.split("\n"):
        line = line.strip()
        if not line.startswith("data:"):
            continue
        payload = line[5:].strip()
        if payload in ("", "[DONE]"):
            continue
        try:
            obj = json.loads(payload)
        except Exception:
            continue
        if obj.get("usage"):
            usage = obj["usage"]
        delta = (obj.get("choices") or [{}])[0].get("delta") or {}
        if delta.get("content"):
            got_content = True
    return usage, got_content


@router.post("/api/chat")
async def chat(request: Request, body: ChatRequest):
    db = await get_db()
    try:
        user_id, device_id = await resolve_identity(request, db)
        plan = await get_plan(user_id, db)
        ip = _client_ip(request)

        # Validate the request before reserving anything (cheap, no external call).
        messages, system = _sanitize(body)
        if not any(m["role"] == "user" for m in messages):
            return JSONResponse(status_code=400, content={"error": "no_user_message"})

        key = _next_key()
        if not key:
            return JSONResponse(status_code=503, content={"error": "llm_unconfigured"})

        # Atomically reserve one free query (pro users are unmetered). Refunded
        # below if the upstream never delivers a result.
        if plan != "pro":
            block = await reserve_query(user_id, device_id, ip, db)
            if block:
                if block.get("reason") == "rate_limited":
                    return JSONResponse(
                        status_code=429,
                        content={"error": "rate_limited",
                                 "message": "Too many requests. Please try again later."},
                    )
                return JSONResponse(
                    status_code=402,
                    content={
                        "error": "payment_required",
                        "free_used": block.get("free_used"),
                        "free_limit": block.get("free_limit"),
                        "message": "Free queries used up. Upgrade to keep using Dia.",
                    },
                )

        # Persist the new user message for the daily digest. Anonymous messages
        # are kept by device_id and claimed onto the account on sign-in.
        session_id = body.session_id
        if user_id:
            await history.update_timezone(db, user_id, body.timezone)
        if user_id or device_id:
            last_user = next((m["content"] for m in reversed(messages) if m["role"] == "user"), None)
            if last_user:
                await history.store_message(db, user_id, device_id, session_id, "user", last_user,
                                            page_url=body.page_url, page_title=body.page_title)

        url = f"{settings.openrouter_base_url.rstrip('/')}/chat/completions"
        headers = {
            "Authorization": f"Bearer {key}",
            "Content-Type": "application/json",
            "HTTP-Referer": settings.http_referer,
            "X-Title": settings.x_title,
        }
        payload = {
            "model": settings.model,
            "messages": [{"role": "system", "content": system}] + messages,
            "stream": True,
            "stream_options": {"include_usage": True},
            "max_tokens": settings.max_output_tokens,
        }

        client = httpx.AsyncClient(timeout=httpx.Timeout(settings.request_timeout_s, connect=15.0))
        try:
            req = client.build_request("POST", url, headers=headers, json=payload)
            resp = await client.send(req, stream=True)
        except Exception as e:
            await client.aclose()
            if plan != "pro":
                await refund_query(user_id, device_id, ip, db)
            logger.error("OpenRouter connect error: %s", e)
            return JSONResponse(status_code=502, content={"error": "upstream_unreachable"})

        if resp.status_code != 200:
            detail = (await resp.aread()).decode("utf-8", "replace")[:300]
            await resp.aclose()
            await client.aclose()
            if plan != "pro":
                await refund_query(user_id, device_id, ip, db)
            logger.error("OpenRouter %d: %s", resp.status_code, detail)
            return JSONResponse(status_code=502, content={"error": "upstream_error", "status": resp.status_code})

        async def event_stream():
            buffer_parts: list[str] = []
            status = "ok"
            try:
                async for chunk in resp.aiter_bytes():
                    if chunk:
                        buffer_parts.append(chunk.decode("utf-8", "replace"))
                        yield chunk
            except Exception as e:  # noqa: BLE001
                status = "stream_error"
                logger.error("OpenRouter stream error: %s", e)
            finally:
                await resp.aclose()
                await client.aclose()
                usage, got_content = _extract_usage("".join(buffer_parts))
                if status == "ok" and not got_content:
                    status = "empty"
                u = usage or {}
                input_tokens = int(u.get("prompt_tokens", 0) or 0)
                output_tokens = int(u.get("completion_tokens", 0) or 0)
                cached = int(((u.get("prompt_tokens_details") or {}).get("cached_tokens", 0)) or 0)
                rec_db = await get_db()
                try:
                    # A query that delivered nothing usable shouldn't cost a free slot.
                    if plan != "pro" and status in ("empty", "stream_error"):
                        await refund_query(user_id, device_id, ip, rec_db)
                    cost = await record_llm_usage(
                        rec_db,
                        user_id=user_id,
                        device_id=device_id,
                        model=settings.model,
                        input_tokens=input_tokens,
                        output_tokens=output_tokens,
                        cached_tokens=cached,
                        plan=plan,
                        status=status,
                    )
                    logger.info(
                        "chat done user=%s device=%s in=%d out=%d cost=$%.6f status=%s",
                        user_id, device_id, input_tokens, output_tokens, cost, status,
                    )
                    # Store the assistant reply for the daily digest (anon kept by device).
                    if (user_id or device_id) and status == "ok":
                        assistant_text = _extract_assistant_text("".join(buffer_parts))
                        if assistant_text:
                            await history.store_message(rec_db, user_id, device_id, session_id, "assistant", assistant_text)
                finally:
                    await rec_db.close()

        return StreamingResponse(
            event_stream(),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )
    finally:
        await db.close()
