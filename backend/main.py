"""Dia backend — slim FastAPI app.

Endpoints:
  GET  /health                 liveness
  GET  /api/config             public client config (Paddle token, price id, limits)
  POST /auth/send-code         email a login code
  POST /auth/verify            verify code -> JWT
  GET  /auth/me                account state (plan, free usage)
  POST /api/chat               streaming LLM proxy (OpenRouter), gated + metered
  POST /webhooks/paddle        Paddle subscription lifecycle (signature-verified)
"""

import logging
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

import auth
import history
import llm
import paddle
from config import settings
from database import init_db

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(levelname)s %(message)s")
logger = logging.getLogger("dia.main")


@asynccontextmanager
async def lifespan(app: FastAPI):
    await init_db()
    logger.info("Dia backend up. model=%s free_limit=%d db=%s",
                settings.model, settings.free_query_limit, settings.db_path)
    yield


app = FastAPI(title="Dia Backend", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origins,
    allow_origin_regex=r"chrome-extension://.*",
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(auth.router)
app.include_router(llm.router)
app.include_router(history.router)
app.include_router(paddle.router)


@app.get("/health")
async def health():
    return {"ok": True}


@app.get("/api/config")
async def public_config():
    """Public, non-secret config the extension + landing page need."""
    return {
        "paddle_client_token": settings.paddle_client_token,
        "paddle_price_id": settings.paddle_price_id,
        "paddle_environment": settings.paddle_environment,
        "free_query_limit": settings.free_query_limit,
        "model": settings.model,
    }
