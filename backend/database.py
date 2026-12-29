"""SQLite (aiosqlite) persistence for the Dia backend.

Slim schema lifted from superlawyer: users, auth_codes, subscriptions,
usage_daily — plus two Dia-specific tables: free_usage (lifetime free-query
gating per device/user) and llm_usage (per-request token + spend ledger).
"""

import aiosqlite

from config import settings

SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT UNIQUE,
    email_verified INTEGER NOT NULL DEFAULT 0,
    device_id TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS auth_codes (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    code TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    used INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_auth_codes_email ON auth_codes(email);

CREATE TABLE IF NOT EXISTS subscriptions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    paddle_subscription_id TEXT UNIQUE,
    paddle_customer_id TEXT,
    status TEXT NOT NULL DEFAULT 'none',
    plan TEXT,
    price_id TEXT,
    current_period_end TEXT,
    trial_end TEXT,
    last_event_at TEXT,
    last_event_type TEXT,
    latest_paid_transaction_id TEXT,
    latest_paid_at TEXT,
    access_revoked INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (user_id) REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_subscriptions_user ON subscriptions(user_id);
CREATE INDEX IF NOT EXISTS idx_subscriptions_customer ON subscriptions(paddle_customer_id);

-- Idempotency log for verified Paddle webhook events (committed atomically
-- with the event's state change).
CREATE TABLE IF NOT EXISTS paddle_events (
    event_id TEXT PRIMARY KEY,
    event_type TEXT NOT NULL,
    occurred_at TEXT,
    processed_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Paid Paddle transactions tied to subscriptions (used to identify the latest
-- paid transaction and its amount when evaluating refund/chargeback adjustments).
CREATE TABLE IF NOT EXISTS paddle_transactions (
    paddle_transaction_id TEXT PRIMARY KEY,
    paddle_subscription_id TEXT,
    paddle_customer_id TEXT,
    amount_total INTEGER,
    currency_code TEXT,
    paid_at TEXT,
    status TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_paddle_transactions_sub ON paddle_transactions(paddle_subscription_id);

-- Paddle refund/chargeback/credit adjustments tracked with occurred_at ordering.
CREATE TABLE IF NOT EXISTS paddle_adjustments (
    paddle_adjustment_id TEXT PRIMARY KEY,
    paddle_transaction_id TEXT NOT NULL,
    paddle_subscription_id TEXT,
    action TEXT NOT NULL,
    adj_type TEXT,
    status TEXT,
    amount_total INTEGER,
    currency_code TEXT,
    has_partial_item INTEGER NOT NULL DEFAULT 0,
    last_event_at TEXT,
    last_event_type TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_paddle_adjustments_txn ON paddle_adjustments(paddle_transaction_id);
CREATE INDEX IF NOT EXISTS idx_paddle_adjustments_sub ON paddle_adjustments(paddle_subscription_id);

CREATE TABLE IF NOT EXISTS usage_daily (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    date TEXT NOT NULL,
    queries INTEGER NOT NULL DEFAULT 0,
    UNIQUE(user_id, date)
);

-- Lifetime free-query counter. ``subject`` is "device:<id>" or "user:<id>".
-- A request's effective free usage is the MAX across its device + user
-- subjects, so neither clearing local storage nor signing in resets it
-- (signing in instead carries forward whichever count is higher).
CREATE TABLE IF NOT EXISTS free_usage (
    subject TEXT PRIMARY KEY,
    count INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Per-IP daily counter — abuse backstop against device_id rotation.
CREATE TABLE IF NOT EXISTS ip_daily (
    ip TEXT NOT NULL,
    date TEXT NOT NULL,
    count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (ip, date)
);

-- Per-request token + spend ledger for actual cost accounting.
CREATE TABLE IF NOT EXISTS llm_usage (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL DEFAULT (datetime('now')),
    user_id TEXT,
    device_id TEXT,
    model TEXT,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cached_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL NOT NULL DEFAULT 0.0,
    plan TEXT,
    status TEXT,
    purpose TEXT NOT NULL DEFAULT 'chat'
);
CREATE INDEX IF NOT EXISTS idx_llm_usage_user ON llm_usage(user_id);
CREATE INDEX IF NOT EXISTS idx_llm_usage_ts ON llm_usage(ts);

-- Conversation content for signed-in users only. Auto-deleted after the
-- retention window (see digest.py cleanup). Grouped into "sub-conversations"
-- by session_id (the extension starts a new session on Clear).
CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT,
    device_id TEXT,
    session_id TEXT,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    page_url TEXT,
    page_title TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_messages_user_ts ON messages(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id);

-- One rendered daily digest per user per covered local date (dedup + web view).
CREATE TABLE IF NOT EXISTS digests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL,
    cover_date TEXT NOT NULL,
    summary TEXT,
    html TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(user_id, cover_date)
);
CREATE INDEX IF NOT EXISTS idx_digests_user ON digests(user_id, cover_date);

CREATE TABLE IF NOT EXISTS feedback (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT,
    device_id TEXT,
    rating INTEGER,
    text TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
"""


async def init_db() -> None:
    async with aiosqlite.connect(settings.db_path) as db:
        await db.execute("PRAGMA journal_mode=WAL;")
        await db.executescript(SCHEMA)
        # Idempotent migration: add auth_codes.attempts to pre-existing DBs.
        cursor = await db.execute("PRAGMA table_info(auth_codes)")
        cols = {row[1] for row in await cursor.fetchall()}
        if "attempts" not in cols:
            await db.execute("ALTER TABLE auth_codes ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0")
        cursor = await db.execute("PRAGMA table_info(users)")
        ucols = {row[1] for row in await cursor.fetchall()}
        if "timezone" not in ucols:
            await db.execute("ALTER TABLE users ADD COLUMN timezone TEXT")
        if "welcome_sent" not in ucols:
            await db.execute("ALTER TABLE users ADD COLUMN welcome_sent INTEGER NOT NULL DEFAULT 0")

        # messages predates anonymous storage: make user_id nullable + add device_id
        # by rebuilding the table (preserves existing rows).
        cursor = await db.execute("PRAGMA table_info(messages)")
        mcols = {row[1]: row for row in await cursor.fetchall()}
        need_rebuild = ("device_id" not in mcols) or (bool(mcols.get("user_id")) and mcols["user_id"][3] == 1)
        if need_rebuild:
            await db.commit()
            await db.executescript(
                "CREATE TABLE messages_new (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT, "
                "device_id TEXT, session_id TEXT, role TEXT NOT NULL, content TEXT NOT NULL, "
                "page_url TEXT, page_title TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')));"
            )
            keep = ",".join(c for c in ("id", "user_id", "session_id", "role", "content",
                                        "page_url", "page_title", "created_at") if c in mcols)
            await db.execute(f"INSERT INTO messages_new ({keep}) SELECT {keep} FROM messages")
            await db.executescript(
                "DROP TABLE messages;"
                "ALTER TABLE messages_new RENAME TO messages;"
                "CREATE INDEX IF NOT EXISTS idx_messages_user_ts ON messages(user_id, created_at);"
                "CREATE INDEX IF NOT EXISTS idx_messages_device ON messages(device_id);"
                "CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id);"
            )
        # device_id index lives here (not in SCHEMA) so it's only created after the
        # column is guaranteed to exist — both fresh installs and migrated tables.
        await db.execute("CREATE INDEX IF NOT EXISTS idx_messages_device ON messages(device_id)")
        cursor = await db.execute("PRAGMA table_info(llm_usage)")
        lcols = {row[1] for row in await cursor.fetchall()}
        if "purpose" not in lcols:
            await db.execute("ALTER TABLE llm_usage ADD COLUMN purpose TEXT NOT NULL DEFAULT 'chat'")
        cursor = await db.execute("PRAGMA table_info(subscriptions)")
        scols = {row[1] for row in await cursor.fetchall()}
        if "last_event_at" not in scols:
            await db.execute("ALTER TABLE subscriptions ADD COLUMN last_event_at TEXT")
        if "last_event_type" not in scols:
            await db.execute("ALTER TABLE subscriptions ADD COLUMN last_event_type TEXT")
        if "latest_paid_transaction_id" not in scols:
            await db.execute("ALTER TABLE subscriptions ADD COLUMN latest_paid_transaction_id TEXT")
        if "latest_paid_at" not in scols:
            await db.execute("ALTER TABLE subscriptions ADD COLUMN latest_paid_at TEXT")
        if "access_revoked" not in scols:
            await db.execute("ALTER TABLE subscriptions ADD COLUMN access_revoked INTEGER NOT NULL DEFAULT 0")
        await db.commit()


async def get_db() -> aiosqlite.Connection:
    # Autocommit (isolation_level=None) so we can drive explicit BEGIN IMMEDIATE
    # transactions for the atomic free-query reservation; busy_timeout makes
    # concurrent writers wait for the lock instead of erroring.
    db = await aiosqlite.connect(settings.db_path, isolation_level=None)
    db.row_factory = aiosqlite.Row
    await db.execute("PRAGMA foreign_keys=ON;")
    await db.execute("PRAGMA busy_timeout=5000;")
    return db
