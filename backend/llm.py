"""Backend LLM proxy.

The extension no longer talks to any model directly. It POSTs a conversation to
``/api/chat``; this module enforces the free-tier gate, calls OpenRouter with a
server-held key, streams the OpenAI-style SSE straight back to the client, and
records token usage + USD spend once the stream ends.
"""

import itertools
import json
import logging
from urllib.parse import urlsplit

import httpx
from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, Field

import history
from auth import resolve_identity
from config import settings
from database import get_db
from usage import (
    get_plan,
    record_llm_usage,
    refund_query,
    refund_tabs_autoname,
    reserve_query,
    reserve_tabs_autoname,
)

router = APIRouter()
logger = logging.getLogger("dia.llm")

# Limits to keep a single request bounded (defense against abuse / runaway cost).
_MAX_MESSAGES = 60
_MAX_CONTENT_CHARS = 24000
_MAX_SYSTEM_CHARS = 8000

# Strict caps + server-owned prompts for purpose="tabs" (prevents abuse as free chat).
_TABS_AUTO_MAX_INPUT_CHARS = 1200
_TABS_AUTO_MAX_OUTPUT_TOKENS = 120
_TABS_REORG_MAX_INPUT_CHARS = 60000
_TABS_REORG_MAX_TABS = 200
_TABS_REORG_MAX_OUTPUT_TOKENS = 8192

_TABS_AUTONAME_SYSTEM_PROMPT = """You name a browser tab group and tab in an ultra-concise, scannable sidebar style.
Given a single web page's title, host+path URL, and existing tab group names in the window, return ONLY valid JSON:
{
  "groupName": "1-word (or short 2-word) group name matching existing workspace style (e.g. Personal, Dev, Research, Tools, Shopping, Entertainment, Assets, or a project name)",
  "color": "one of: blue, purple, cyan, green, orange, pink, yellow, red, grey",
  "tabTitle": "ultra-short 1-3 word tab name (e.g. 'Analytics', 'Drama Series', 'BERT', 'budget', 'cloud billing', 'Theme Kit')"
}
Rules:
- Output ONLY raw JSON, no markdown fences, no commentary.
- Strip all site/platform fluff ("- Season 3", "Paper", "- Google Sheets", "| Site Name").
- For arXiv PDFs, ONLY replace the ID with the paper's short name if you are 100% certain of the exact arXiv ID; otherwise keep the short ID."""

_TABS_REORGANIZE_SYSTEM_PROMPT = """You organize browser tabs into clean, scannable Chrome tab groups with ultra-terse sidebar-style tab names.

Return ONLY valid JSON matching this exact schema:
{
  "groups": [
    {
      "name": "Group Name",
      "color": "blue",
      "tabs": [
        { "id": 123, "title": "Short Title" }
      ]
    }
  ]
}

GROUPING GUIDELINES:
- Organize into clean, practical workspace groups (typically 4-8 groups for 20+ tabs; fewer when fewer tabs are open).
- Group by PROJECT & WORKFLOW using each tab's domain, path, and title:
  1. **Named Project / Product group** (e.g. "Acme App"): put live product operations together across domains — admin dashboards, campaign/analytics pages, and app store listings for that product.
  2. **"Assets"** (only when 2+ design/mock/theme/creative tabs exist): group UI themes, mocks, creative asset kits, and visual prototypes together (e.g. Theme Kit, Mocks, Assets, visual demos).
  3. **"Research"**: academic papers, arXiv PDFs, textbooks, chapters, study material.
  4. **"Dev"**: code repos (GitHub), local benchmarks/evals, dev docs.
  5. **"Tools"**: third-party developer/ops SaaS, device testing, telephony, API consoles & cloud billing (e.g. CloudConsole, TestLab, API billing). Do NOT create a separate "Finance" group for API billing.
  6. **"Personal"**: combine ALL personal comms and personal life in ONE group — email, messaging, personal budget sheets. NEVER split "Mail" and "Messaging" into separate groups!
  7. **"Shopping"**: e-commerce, orders, rentals/real estate (ShopMart, HomeFinder, etc.).
  8. **"Entertainment"**: streaming shows, movies, video.
  9. **Browser utility tabs** (e.g. chrome://extensions, New Tab): put in "New" (never call it "Meta").
- Only create a group if tabs actually belong in it — omit empty/unneeded categories.
- Include EVERY tab ID from the input exactly once. Never omit or invent IDs.
- Colors: pick distinct colors from ["blue", "purple", "cyan", "green", "orange", "pink", "yellow", "red", "grey"].

TAB NAMING GUIDELINES (ultra-terse, 1-3 words max!):
- Make titles radically short and scannable — strip ALL filler words ("Paper", "Spreadsheet", "- Season X", "- Google Sheets", "| Site", redundant group prefix):
  - "acmeapp.example/admin/analytics" -> "Analytics"
  - "Jane Controls - Acme App" -> "Jane Controls"
  - "Acme App Theme Kit" (in Assets) -> "Theme Kit"
  - "StreamBox: Starfall - Season 2" -> "Starfall"
  - "Chapter 16 - Deep Learning..." -> "Chapter 16"
  - "Budget - Google Sheets" -> "budget"
  - "Billing | Cloud Console" -> "cloud billing"
  - "Inbox (42) - alex@example.com" -> "inbox"
  - "ChatApp" -> "ChatApp"
  - "HomeFinder - 2 BR Apartment..." -> "homefinder"
  - "ShopMart : Headphones Order Details" -> "ShopMart : headphones"
  - "SampleModel 2.0 - Local Eval" -> "sample-eval"
- For arXiv PDF URLs/IDs: use the paper's ultra-short canonical name ONLY if you are 100% sure of that exact arXiv ID (e.g. 1810.04805 -> "BERT", 1706.03762 -> "Attention is all you need", 2005.08100 -> "Conformer"). NEVER guess a paper name if unsure — keep the arXiv ID instead.
- If a tab in the input has "lockedTitle": true, preserve its existing title unchanged.
- Output ONLY raw JSON with no markdown fences or explanation."""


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
    purpose: str | None = None
    tab_action: str | None = None


def _api_keys() -> list[str]:
    keys = [k for k in (settings.openrouter_api_key, settings.openrouter_api_key_2) if k]
    return keys


_key_cycle = itertools.cycle(_api_keys()) if _api_keys() else None


def _next_key() -> str | None:
    return next(_key_cycle) if _key_cycle else None


def _strip_url_query_hash(raw_url: str) -> str:
    """Keep only host + path (or scheme://host for non-http URLs); drop query & hash."""
    s = str(raw_url or "").strip()
    if not s:
        return ""
    if "://" in s:
        parts = urlsplit(s)
        scheme = (parts.scheme or "").lower()
        host = parts.hostname or ""
        if scheme in ("http", "https"):
            path = (parts.path or "")[:90]
            return f"{host}{path}"[:160]
        return f"{scheme}://{host}"[:90]
    return s.split("?", 1)[0].split("#", 1)[0][:160]


def _sanitize_tabs_request(req: ChatRequest) -> tuple[str, list[dict], str, int]:
    """Validate and strictly bound a ``purpose='tabs'`` request.

    Returns ``(purpose_key, messages, fixed_system_prompt, max_output_tokens)``.
    Raises ``ValueError`` if the payload does not match the expected structured
    tab metadata schema (preventing general-purpose chat abuse).
    """
    action = (req.tab_action or "").strip().lower()
    if req.purpose == "tabs_autoname" or action == "autoname":
        mode = "autoname"
    elif req.purpose in ("tabs", "tabs_reorganize") and action in ("", "reorganize"):
        mode = "reorganize"
    else:
        raise ValueError("invalid_tab_action")

    user_msgs = [m for m in req.messages if m.role == "user" and (m.content or "").strip()]
    if len(user_msgs) != 1:
        raise ValueError("expected_single_user_message")
    raw = user_msgs[0].content.strip()

    if mode == "autoname":
        if len(raw) > _TABS_AUTO_MAX_INPUT_CHARS * 2:
            raise ValueError("payload_too_large")
        try:
            data = json.loads(raw)
        except Exception as e:
            raise ValueError("invalid_json") from e
        if not isinstance(data, dict):
            raise ValueError("invalid_autoname_payload")
        title = str(data.get("title") or "").strip()[:120]
        url = _strip_url_query_hash(data.get("url") or "")
        if not title and not url:
            raise ValueError("empty_tab")
        raw_groups = data.get("existingGroups")
        groups = [
            str(g).strip()[:32]
            for g in (raw_groups if isinstance(raw_groups, list) else [])[:20]
            if str(g).strip()
        ]
        clean = json.dumps(
            {"title": title, "url": url, "existingGroups": groups},
            separators=(",", ":"),
        )[:_TABS_AUTO_MAX_INPUT_CHARS]
        return (
            "tabs_autoname",
            [{"role": "user", "content": clean}],
            _TABS_AUTONAME_SYSTEM_PROMPT,
            _TABS_AUTO_MAX_OUTPUT_TOKENS,
        )

    # Reorganize mode
    if len(raw) > _TABS_REORG_MAX_INPUT_CHARS * 2:
        raise ValueError("payload_too_large")
    try:
        data = json.loads(raw)
    except Exception as e:
        raise ValueError("invalid_json") from e
    raw_tabs = data.get("tabs") if isinstance(data, dict) else data
    if not isinstance(raw_tabs, list) or not raw_tabs:
        raise ValueError("invalid_reorganize_payload")
    clean_tabs: list[dict] = []
    for item in raw_tabs[:_TABS_REORG_MAX_TABS]:
        if not isinstance(item, dict) or not isinstance(item.get("id"), int) or isinstance(item.get("id"), bool):
            continue
        entry: dict = {
            "id": item["id"],
            "title": str(item.get("title") or "").strip()[:120],
            "url": _strip_url_query_hash(item.get("url") or ""),
        }
        if item.get("lockedTitle") is True:
            entry["lockedTitle"] = True
        grp = str(item.get("group") or "").strip()[:32]
        if grp:
            entry["group"] = grp
        clean_tabs.append(entry)
    if not clean_tabs:
        raise ValueError("no_valid_tabs")
    clean = json.dumps(clean_tabs, separators=(",", ":"))
    if len(clean) > _TABS_REORG_MAX_INPUT_CHARS:
        raise ValueError("payload_too_large")
    prompt = f"Organize these {len(clean_tabs)} tabs into clean workspace groups with ultra-short 1-3 word tab titles:\n{clean}"
    return (
        "tabs_reorganize",
        [{"role": "user", "content": prompt}],
        _TABS_REORGANIZE_SYSTEM_PROMPT,
        _TABS_REORG_MAX_OUTPUT_TOKENS,
    )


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

        raw_purpose = (body.purpose or "chat").strip().lower()
        if raw_purpose not in ("chat", "tabs", "tabs_reorganize", "tabs_autoname"):
            return JSONResponse(status_code=400, content={"error": "invalid_purpose"})

        is_tabs = raw_purpose != "chat"

        # Validate the request before reserving anything (cheap, no external call).
        if is_tabs:
            try:
                usage_purpose, messages, system, max_output_tokens = _sanitize_tabs_request(body)
            except ValueError as e:
                return JSONResponse(status_code=400, content={"error": "invalid_tabs_payload", "detail": str(e)})
        else:
            usage_purpose = "chat"
            messages, system = _sanitize(body)
            max_output_tokens = settings.max_output_tokens
            if not any(m["role"] == "user" for m in messages):
                return JSONResponse(status_code=400, content={"error": "no_user_message"})

        key = _next_key()
        if not key:
            return JSONResponse(status_code=503, content={"error": "llm_unconfigured"})

        # Quota + rate limits:
        # - Automatic tab naming never uses a free query, but is always rate-limited.
        # - User-clicked Reorganize and ordinary chat consume a free query for non-pro users.
        is_autoname = usage_purpose == "tabs_autoname"
        if is_autoname:
            block = await reserve_tabs_autoname(user_id, device_id, ip, plan, db)
            if block:
                return JSONResponse(
                    status_code=429,
                    content={"error": "rate_limited",
                             "message": "Too many requests. Please try again later."},
                )
        elif plan != "pro":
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

        # Persist the new user message for the daily digest (ordinary chat ONLY).
        # Tab operations never write to messages.
        session_id = body.session_id
        if not is_tabs:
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
            "max_tokens": max_output_tokens,
        }

        async def _refund(target_db) -> None:
            if is_autoname:
                await refund_tabs_autoname(user_id, device_id, ip, target_db)
            elif plan != "pro":
                await refund_query(user_id, device_id, ip, target_db)

        client = httpx.AsyncClient(timeout=httpx.Timeout(settings.request_timeout_s, connect=15.0))
        try:
            req = client.build_request("POST", url, headers=headers, json=payload)
            resp = await client.send(req, stream=True)
        except Exception as e:
            await client.aclose()
            await _refund(db)
            logger.error("OpenRouter connect error: %s", e)
            return JSONResponse(status_code=502, content={"error": "upstream_unreachable"})

        if resp.status_code != 200:
            detail = (await resp.aread()).decode("utf-8", "replace")[:300]
            await resp.aclose()
            await client.aclose()
            await _refund(db)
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
                    # A query that delivered nothing usable shouldn't cost a slot.
                    if status in ("empty", "stream_error"):
                        await _refund(rec_db)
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
                        purpose=usage_purpose,
                    )
                    logger.info(
                        "chat done purpose=%s user=%s device=%s in=%d out=%d cost=$%.6f status=%s",
                        usage_purpose, user_id, device_id, input_tokens, output_tokens, cost, status,
                    )
                    # Store the assistant reply for the daily digest (ordinary chat only).
                    if not is_tabs and (user_id or device_id) and status == "ok":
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
