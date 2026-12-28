"""Configuration for the Dia backend.

All secrets come from environment variables (loaded from a .env file that is
written fresh on deploy and NEVER committed). Nothing sensitive is hardcoded.
"""

import os
from dataclasses import dataclass, field

from dotenv import load_dotenv

# Load .env sitting next to this file. In production deploy-backend.sh writes this
# .env next to the app; the systemd unit sets NO EnvironmentFile and relies on this
# load_dotenv (one source of truth). No-op if the file is absent (e.g. local dev).
load_dotenv(os.path.join(os.path.dirname(__file__), ".env"))


def _bool(name: str, default: bool) -> bool:
    v = os.getenv(name)
    if v is None:
        return default
    return v.strip().lower() in ("1", "true", "yes", "on")


def _csv(name: str, default: list[str]) -> list[str]:
    v = os.getenv(name)
    if not v:
        return default
    return [x.strip() for x in v.split(",") if x.strip()]


@dataclass
class Settings:
    # --- Server ---
    port: int = int(os.getenv("PORT", "4130"))
    db_path: str = os.getenv("DIA_DB_PATH", os.path.join(os.path.dirname(__file__), "dia.db"))

    # --- Auth ---
    jwt_secret: str = os.getenv("JWT_SECRET", "change-me-in-production")
    resend_api_key: str = os.getenv("RESEND_API_KEY", "")
    auth_from_email: str = os.getenv("AUTH_FROM_EMAIL", "Dia <noreply@superlei.app>")
    auth_code_expiry_minutes: int = int(os.getenv("AUTH_CODE_EXPIRY_MINUTES", "10"))

    # --- LLM (OpenRouter, OpenAI-compatible) ---
    openrouter_api_key: str = os.getenv("OPENROUTER_API_KEY", "")
    openrouter_api_key_2: str = os.getenv("OPENROUTER_API_KEY_2", "")
    openrouter_base_url: str = os.getenv("OPENROUTER_BASE_URL", "https://openrouter.ai/api/v1")
    model: str = os.getenv("DIA_MODEL", "google/gemini-2.5-flash-lite")
    http_referer: str = os.getenv("DIA_HTTP_REFERER", "https://www.naturaldevs.com/dia-reader")
    x_title: str = os.getenv("DIA_X_TITLE", "Dia Reader")
    max_output_tokens: int = int(os.getenv("DIA_MAX_OUTPUT_TOKENS", "2048"))
    request_timeout_s: float = float(os.getenv("DIA_REQUEST_TIMEOUT_S", "120"))

    # --- Billing (Paddle) ---
    paddle_api_key: str = os.getenv("PADDLE_API_KEY", "")
    paddle_webhook_secret: str = os.getenv("PADDLE_WEBHOOK_SECRET", "")
    paddle_client_token: str = os.getenv("PADDLE_CLIENT_TOKEN", "")
    paddle_price_id: str = os.getenv("PADDLE_PRICE_ID", "")
    paddle_product_id: str = os.getenv("PADDLE_PRODUCT_ID", "")
    paddle_environment: str = os.getenv("PADDLE_ENVIRONMENT", "production")

    # --- Daily conversation digest ---
    # Store conversation content for signed-in users, email a grouped digest at
    # this local hour each day, and delete content older than the retention window.
    digest_hour_local: int = int(os.getenv("DIGEST_HOUR_LOCAL", "9"))
    content_retention_days: int = int(os.getenv("CONTENT_RETENTION_DAYS", "7"))
    journal_url: str = os.getenv("DIA_JOURNAL_URL", "https://www.naturaldevs.com/dia-reader/journal/")

    # --- Free tier ---
    free_query_limit: int = int(os.getenv("FREE_QUERY_LIMIT", "2"))
    # Per-IP daily backstop against device_id rotation (the per-device/user free
    # cap is the primary gate; this only bounds scripted abuse). Generous so
    # shared NATs aren't blocked for normal use.
    ip_daily_free_limit: int = int(os.getenv("IP_DAILY_FREE_LIMIT", "20"))
    # Daily rate limits for automatic tab-group naming (never consumes free_usage).
    tabs_auto_daily_limit: int = int(os.getenv("TABS_AUTO_DAILY_LIMIT", "20"))
    tabs_auto_pro_daily_limit: int = int(os.getenv("TABS_AUTO_PRO_DAILY_LIMIT", "100"))
    tabs_auto_ip_daily_limit: int = int(os.getenv("TABS_AUTO_IP_DAILY_LIMIT", "40"))

    # JWT lifetime (days). Tokens carry an exp claim; expired tokens are rejected.
    jwt_ttl_days: int = int(os.getenv("JWT_TTL_DAYS", "30"))

    # --- CORS ---
    cors_origins: list[str] = field(
        default_factory=lambda: _csv(
            "CORS_ORIGINS",
            ["https://www.naturaldevs.com", "https://naturaldevs.com"],
        )
    )

    default_system_prompt: str = os.getenv(
        "DIA_SYSTEM_PROMPT",
        "You are Dia, a reading companion. The user highlights text on web pages to "
        "understand it. Explain meanings, define terms, and clarify passages in clear, "
        "plain language. Be concise and accurate, and reference the highlighted text "
        "directly.",
    )


settings = Settings()
