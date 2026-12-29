"""Full-flow tests for Paddle webhook handling (real temp SQLite DB, signed requests)."""

import asyncio
import hashlib
import hmac
import json
import os
import sqlite3
import sys
import tempfile
import time
import unittest
from unittest.mock import AsyncMock, patch

import httpx

BACKEND_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if BACKEND_DIR not in sys.path:
    sys.path.insert(0, BACKEND_DIR)

import auth  # noqa: E402
import database  # noqa: E402
import main  # noqa: E402
import paddle  # noqa: E402
from config import settings  # noqa: E402

TEST_SECRET = "test_paddle_webhook_secret_unit_only"
TEST_API_KEY = "test_paddle_api_key_unit_only"


def sign_body(raw_body: bytes, secret: str = TEST_SECRET, ts: int | None = None) -> str:
    stamp = str(int(time.time()) if ts is None else ts)
    digest = hmac.new(secret.encode(), f"{stamp}:".encode() + raw_body, hashlib.sha256).hexdigest()
    return f"ts={stamp};h1={digest}"


def make_event(
    event_id: str,
    event_type: str,
    occurred_at: str,
    data: dict,
) -> dict:
    return {
        "event_id": event_id,
        "event_type": event_type,
        "occurred_at": occurred_at,
        "data": data,
    }


def make_sub_data(
    sub_id: str = "sub_1",
    customer_id: str = "ctm_1",
    status: str = "active",
    *,
    email: str | None = None,
    user_id: str | None = None,
    price_id: str = "pri_monthly",
    period_end: str = "2026-06-01T00:00:00Z",
    trial_end: str | None = None,
    scheduled_change: dict | None = None,
) -> dict:
    item: dict = {"price": {"id": price_id}}
    if trial_end is not None:
        item["trial_dates"] = {"starts_at": "2026-05-01T00:00:00Z", "ends_at": trial_end}
    custom_data: dict = {}
    if email is not None:
        custom_data["email"] = email
    if user_id is not None:
        custom_data["user_id"] = user_id
    payload: dict = {
        "id": sub_id,
        "customer_id": customer_id,
        "status": status,
        "items": [item],
        "current_billing_period": {"starts_at": "2026-05-01T00:00:00Z", "ends_at": period_end},
    }
    if custom_data:
        payload["custom_data"] = custom_data
    if scheduled_change is not None:
        payload["scheduled_change"] = scheduled_change
    return payload


def make_txn_data(
    txn_id: str,
    sub_id: str,
    customer_id: str = "ctm_1",
    total: str = "749",
    billed_at: str = "2026-05-01T00:00:05Z",
    origin: str = "subscription_recurring",
    custom_data: dict | None = None,
) -> dict:
    payload: dict = {
        "id": txn_id,
        "subscription_id": sub_id,
        "customer_id": customer_id,
        "status": "completed",
        "origin": origin,
        "billed_at": billed_at,
        "currency_code": "USD",
        "details": {
            "totals": {
                "subtotal": total,
                "tax": "0",
                "total": total,
                "grand_total": total,
                "currency_code": "USD",
            }
        },
    }
    if custom_data is not None:
        payload["custom_data"] = custom_data
    return payload


def make_adj_data(
    adj_id: str,
    txn_id: str,
    sub_id: str | None,
    action: str,
    status: str,
    *,
    adj_type: str | None = None,
    total: str | None = None,
    items: list[dict] | None = None,
    customer_id: str = "ctm_1",
) -> dict:
    payload: dict = {
        "id": adj_id,
        "transaction_id": txn_id,
        "subscription_id": sub_id,
        "customer_id": customer_id,
        "action": action,
        "status": status,
        "currency_code": "USD",
    }
    if adj_type is not None:
        payload["type"] = adj_type
    if total is not None:
        payload["totals"] = {"total": total, "currency_code": "USD"}
    if items is not None:
        payload["items"] = items
    return payload


class PaddleWebhookFullFlowTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self._tmpdir = tempfile.TemporaryDirectory()
        self.db_path = os.path.join(self._tmpdir.name, "test_dia.db")
        self._orig_db_path = settings.db_path
        self._orig_secret = settings.paddle_webhook_secret
        self._orig_api_key = settings.paddle_api_key
        self._orig_env = settings.paddle_environment

        settings.db_path = self.db_path
        settings.paddle_webhook_secret = TEST_SECRET
        settings.paddle_api_key = TEST_API_KEY
        settings.paddle_environment = "sandbox"

        await database.init_db()
        transport = httpx.ASGITransport(app=main.app)
        self.client = httpx.AsyncClient(transport=transport, base_url="http://test")

    async def asyncTearDown(self):
        await self.client.aclose()
        settings.db_path = self._orig_db_path
        settings.paddle_webhook_secret = self._orig_secret
        settings.paddle_api_key = self._orig_api_key
        settings.paddle_environment = self._orig_env
        self._tmpdir.cleanup()

    async def post_signed(self, payload: dict, *, secret: str = TEST_SECRET) -> httpx.Response:
        raw = json.dumps(payload).encode()
        return await self.client.post(
            "/webhooks/paddle",
            content=raw,
            headers={
                "Content-Type": "application/json",
                "Paddle-Signature": sign_body(raw, secret=secret),
            },
        )

    def db_fetchall(self, sql: str, params: tuple = ()) -> list[sqlite3.Row]:
        conn = sqlite3.connect(self.db_path)
        conn.row_factory = sqlite3.Row
        try:
            return conn.execute(sql, params).fetchall()
        finally:
            conn.close()

    def db_fetchone(self, sql: str, params: tuple = ()) -> sqlite3.Row | None:
        rows = self.db_fetchall(sql, params)
        return rows[0] if rows else None

    async def get_plan_via_api(self, email: str) -> str:
        row = self.db_fetchone("SELECT id FROM users WHERE email = ?", (email.lower(),))
        self.assertIsNotNone(row, f"Expected user {email} to exist")
        token = auth.make_token(row["id"])
        resp = await self.client.get("/auth/me", headers={"Authorization": f"Bearer {token}"})
        self.assertEqual(resp.status_code, 200)
        body = resp.json()
        # Extension response contract stays intact.
        for key in ("id", "email", "email_verified", "plan", "free_used", "free_limit", "free_remaining"):
            self.assertIn(key, body)
        return body["plan"]

    # --- 1. Auth/validation boundaries stay unchanged ---

    async def test_signature_json_and_unknown_event_behavior(self):
        # Bad signature -> 403
        raw = json.dumps({"event_type": "subscription.created", "data": {}}).encode()
        r = await self.client.post(
            "/webhooks/paddle",
            content=raw,
            headers={"Paddle-Signature": "ts=1;h1=deadbeef"},
        )
        self.assertEqual(r.status_code, 403)

        # Bad JSON (with valid signature) -> 400
        bad = b"{not-json"
        r = await self.client.post(
            "/webhooks/paddle",
            content=bad,
            headers={"Paddle-Signature": sign_body(bad)},
        )
        self.assertEqual(r.status_code, 400)

        # Unknown event type -> 200
        r = await self.post_signed(
            make_event("evt_unk_1", "product.updated", "2026-05-01T00:00:00Z", {"id": "pro_1"})
        )
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.json(), {"ok": True})

    # --- 2. created + activated at once (concurrently) + duplicate event_id ---

    async def test_created_and_activated_at_once(self):
        ev_created = make_event(
            "evt_ca_1",
            "subscription.created",
            "2026-05-01T00:00:00.000000Z",
            make_sub_data(
                "sub_ca",
                "ctm_ca",
                "trialing",
                email="race@example.com",
                trial_end="2026-05-08T00:00:00Z",
            ),
        )
        ev_activated = make_event(
            "evt_ca_2",
            "subscription.activated",
            "2026-05-01T00:00:00.000000Z",
            make_sub_data("sub_ca", "ctm_ca", "active", email="race@example.com"),
        )

        # Fire created + activated simultaneously before either user or sub exists.
        r1, r2 = await asyncio.gather(
            self.post_signed(ev_created),
            self.post_signed(ev_activated),
        )
        self.assertEqual(r1.status_code, 200)
        self.assertEqual(r2.status_code, 200)
        self.assertEqual(r1.json(), {"ok": True})
        self.assertEqual(r2.json(), {"ok": True})

        users = self.db_fetchall("SELECT * FROM users WHERE email = ?", ("race@example.com",))
        subs = self.db_fetchall("SELECT * FROM subscriptions WHERE paddle_subscription_id = ?", ("sub_ca",))
        self.assertEqual(len(users), 1)
        self.assertEqual(len(subs), 1)
        # Same-timestamp tie-breaker prefers activated over created regardless of arrival order.
        self.assertEqual(subs[0]["status"], "active")
        self.assertEqual(subs[0]["trial_end"], "2026-05-08T00:00:00Z")
        self.assertEqual(len(self.db_fetchall("SELECT * FROM paddle_events")), 2)
        self.assertEqual(await self.get_plan_via_api("race@example.com"), "pro")

        # Replaying an already-processed event_id is a safe 200 no-op.
        r_dup = await self.post_signed(ev_activated)
        self.assertEqual(r_dup.status_code, 200)
        self.assertEqual(len(self.db_fetchall("SELECT * FROM subscriptions")), 1)

    # --- 3. Cancel arrives BEFORE created ---

    async def test_cancel_first_then_created(self):
        ev_cancel = make_event(
            "evt_cf_cancel",
            "subscription.canceled",
            "2026-05-01T00:05:00Z",
            make_sub_data("sub_cf", "ctm_cf", "canceled", email="cancel-first@example.com"),
        )
        ev_created = make_event(
            "evt_cf_create",
            "subscription.created",
            "2026-05-01T00:00:00Z",
            make_sub_data("sub_cf", "ctm_cf", "active", email="cancel-first@example.com"),
        )

        r1 = await self.post_signed(ev_cancel)
        self.assertEqual(r1.status_code, 200)
        r2 = await self.post_signed(ev_created)
        self.assertEqual(r2.status_code, 200)

        sub = self.db_fetchone("SELECT * FROM subscriptions WHERE paddle_subscription_id = ?", ("sub_cf",))
        self.assertIsNotNone(sub)
        self.assertEqual(sub["status"], "canceled")
        self.assertEqual(await self.get_plan_via_api("cancel-first@example.com"), "free")

    # --- 4. Old update after cancel (+ cancel at period end keeps Pro until canceled) ---

    async def test_old_update_after_cancel_and_scheduled_cancel(self):
        r = await self.post_signed(
            make_event(
                "evt_ou_1",
                "subscription.activated",
                "2026-05-01T00:00:00Z",
                make_sub_data("sub_ou", "ctm_ou", "active", email="order@example.com"),
            )
        )
        self.assertEqual(r.status_code, 200)
        self.assertEqual(await self.get_plan_via_api("order@example.com"), "pro")

        # Cancel at period end: Paddle sends subscription.updated with status=active + scheduled_change.
        r = await self.post_signed(
            make_event(
                "evt_ou_sched",
                "subscription.updated",
                "2026-05-02T00:00:00Z",
                make_sub_data(
                    "sub_ou",
                    "ctm_ou",
                    "active",
                    email="order@example.com",
                    scheduled_change={"action": "cancel", "effective_at": "2026-06-01T00:00:00Z", "resume_at": None},
                ),
            )
        )
        self.assertEqual(r.status_code, 200)
        self.assertEqual(await self.get_plan_via_api("order@example.com"), "pro")

        # Period ends -> subscription.canceled at T=10.
        r = await self.post_signed(
            make_event(
                "evt_ou_cancel",
                "subscription.canceled",
                "2026-06-01T00:00:00Z",
                make_sub_data("sub_ou", "ctm_ou", "canceled", email="order@example.com"),
            )
        )
        self.assertEqual(r.status_code, 200)
        self.assertEqual(await self.get_plan_via_api("order@example.com"), "free")

        # Out-of-order older subscription.updated (T=5, status=active) arrives AFTER cancel -> must not restore Pro.
        r = await self.post_signed(
            make_event(
                "evt_ou_stale",
                "subscription.updated",
                "2026-05-15T00:00:00Z",
                make_sub_data("sub_ou", "ctm_ou", "active", email="order@example.com"),
            )
        )
        self.assertEqual(r.status_code, 200)
        sub = self.db_fetchone("SELECT status FROM subscriptions WHERE paddle_subscription_id = ?", ("sub_ou",))
        self.assertEqual(sub["status"], "canceled")
        self.assertEqual(await self.get_plan_via_api("order@example.com"), "free")

    # --- 5. Handler failure answers 500 (generic body, rolled back), then retry succeeds ---

    async def test_handler_failure_then_retry(self):
        # Inject a real DB failure inside subscription insert without coupling to internals.
        conn = sqlite3.connect(self.db_path)
        conn.execute(
            "CREATE TRIGGER fail_sub_insert BEFORE INSERT ON subscriptions "
            "BEGIN SELECT RAISE(ABORT, 'secret_db_crash_marker'); END;"
        )
        conn.commit()
        conn.close()

        ev = make_event(
            "evt_fail_1",
            "subscription.activated",
            "2026-05-01T00:00:00Z",
            make_sub_data("sub_fail", "ctm_fail", "active", email="retry-db@example.com"),
        )
        r_fail = await self.post_signed(ev)
        self.assertEqual(r_fail.status_code, 500)
        # Generic body only — no internal exception text leaked.
        self.assertNotIn("secret_db_crash_marker", r_fail.text)

        # Atomic rollback: neither the user nor the event_id should be committed.
        self.assertIsNone(self.db_fetchone("SELECT id FROM users WHERE email = ?", ("retry-db@example.com",)))
        self.assertIsNone(self.db_fetchone("SELECT event_id FROM paddle_events WHERE event_id = ?", ("evt_fail_1",)))

        # Remove failure condition and retry the exact same signed event.
        conn = sqlite3.connect(self.db_path)
        conn.execute("DROP TRIGGER fail_sub_insert;")
        conn.commit()
        conn.close()

        r_ok = await self.post_signed(ev)
        self.assertEqual(r_ok.status_code, 200)
        self.assertEqual(await self.get_plan_via_api("retry-db@example.com"), "pro")
        self.assertIsNotNone(self.db_fetchone("SELECT event_id FROM paddle_events WHERE event_id = ?", ("evt_fail_1",)))

    # --- 6. E-mail fetch failing (transient) then working + existing placeholder merge ---

    async def test_email_fetch_failing_then_working(self):
        ev = make_event(
            "evt_em_1",
            "subscription.activated",
            "2026-05-01T00:00:00Z",
            make_sub_data("sub_em", "ctm_em", "active"),  # no email in payload
        )

        # Simulate transient 503, 429, and network error from Paddle Customers API.
        mock_get = AsyncMock(
            side_effect=[
                httpx.Response(503, text="Service Unavailable"),
                httpx.Response(429, text="Rate Limited"),
                httpx.ConnectError("connection reset"),
                httpx.Response(200, json={"data": {"email": "fetched@example.com"}}),
            ]
        )

        with patch("httpx.AsyncClient.get", mock_get):
            for expected_attempt in range(3):
                r = await self.post_signed(ev)
                self.assertEqual(r.status_code, 500, f"attempt {expected_attempt} should answer 500")
                # Must NOT create a paddle_<id>@unknown placeholder on transient errors.
                placeholders = self.db_fetchall("SELECT * FROM users WHERE email LIKE 'paddle_%@unknown'")
                self.assertEqual(len(placeholders), 0)
                self.assertEqual(len(self.db_fetchall("SELECT * FROM subscriptions")), 0)

            # 4th delivery succeeds when Customers API responds 200.
            r_ok = await self.post_signed(ev)
            self.assertEqual(r_ok.status_code, 200)

        self.assertEqual(await self.get_plan_via_api("fetched@example.com"), "pro")
        self.assertEqual(len(self.db_fetchall("SELECT * FROM users WHERE email LIKE 'paddle_%@unknown'")), 0)

    async def test_existing_placeholder_joined_to_real_email_without_data_loss(self):
        # Seed a real user with existing data + an orphaned paddle_<id>@unknown row owning a sub.
        conn = sqlite3.connect(self.db_path)
        conn.execute(
            "INSERT INTO users (id, email, email_verified, device_id, timezone, welcome_sent) "
            "VALUES ('u_real', 'alice@example.com', 1, 'dev_alice', 'America/New_York', 1)"
        )
        conn.execute(
            "INSERT INTO users (id, email, email_verified) "
            "VALUES ('u_ph', 'paddle_ctm_ph@unknown', 0)"
        )
        conn.execute(
            "INSERT INTO subscriptions (id, user_id, paddle_subscription_id, paddle_customer_id, status, plan) "
            "VALUES ('s_ph', 'u_ph', 'sub_ph', 'ctm_ph', 'active', 'monthly')"
        )
        conn.execute(
            "INSERT INTO messages (user_id, device_id, session_id, role, content) "
            "VALUES ('u_real', 'dev_alice', 'sess_1', 'user', 'Alice saved note')"
        )
        conn.execute(
            "INSERT INTO digests (user_id, cover_date, summary, html) "
            "VALUES ('u_real', '2026-05-01', 'Alice digest', '<p>ok</p>')"
        )
        conn.execute(
            "INSERT INTO usage_daily (user_id, date, queries) VALUES ('u_real', '2026-05-01', 5)"
        )
        conn.execute(
            "INSERT INTO free_usage (subject, count) VALUES ('user:u_real', 2)"
        )
        conn.execute(
            "INSERT INTO feedback (user_id, rating, text) VALUES ('u_real', 5, 'Great')"
        )
        conn.commit()
        conn.close()

        self.assertEqual(await self.get_plan_via_api("alice@example.com"), "free")

        mock_get = AsyncMock(return_value=httpx.Response(200, json={"data": {"email": "alice@example.com"}}))
        with patch("httpx.AsyncClient.get", mock_get):
            r = await self.post_signed(
                make_event(
                    "evt_merge_1",
                    "subscription.updated",
                    "2026-05-02T00:00:00Z",
                    make_sub_data("sub_ph", "ctm_ph", "active"),
                )
            )
        self.assertEqual(r.status_code, 200)
        self.assertEqual(await self.get_plan_via_api("alice@example.com"), "pro")

        # Placeholder row removed; real user and all of Alice's data preserved intact.
        self.assertIsNone(self.db_fetchone("SELECT id FROM users WHERE id = 'u_ph'"))
        real_u = self.db_fetchone("SELECT * FROM users WHERE id = 'u_real'")
        self.assertEqual(real_u["device_id"], "dev_alice")
        self.assertEqual(real_u["timezone"], "America/New_York")
        self.assertEqual(
            self.db_fetchone("SELECT content FROM messages WHERE user_id = 'u_real'")["content"],
            "Alice saved note",
        )
        self.assertEqual(
            self.db_fetchone("SELECT summary FROM digests WHERE user_id = 'u_real'")["summary"],
            "Alice digest",
        )
        self.assertEqual(
            self.db_fetchone("SELECT queries FROM usage_daily WHERE user_id = 'u_real'")["queries"],
            5,
        )
        self.assertEqual(
            self.db_fetchone("SELECT count FROM free_usage WHERE subject = 'user:u_real'")["count"],
            2,
        )
        self.assertEqual(
            self.db_fetchone("SELECT text FROM feedback WHERE user_id = 'u_real'")["text"],
            "Great",
        )

    # --- 7. Full refund (latest vs older txn, pending/rejected/credit ignored) ---

    async def test_full_refund_rules(self):
        # Activate sub + pay txn_1, then renew with txn_2.
        for ev in (
            make_event(
                "evt_fr_sub",
                "subscription.activated",
                "2026-05-01T00:00:00Z",
                make_sub_data("sub_fr", "ctm_fr", "active", email="refund@example.com"),
            ),
            make_event(
                "evt_fr_txn1",
                "transaction.completed",
                "2026-05-01T00:00:05Z",
                make_txn_data("txn_fr_1", "sub_fr", "ctm_fr", "749", "2026-05-01T00:00:05Z"),
            ),
            make_event(
                "evt_fr_txn2",
                "transaction.completed",
                "2026-06-01T00:00:05Z",
                make_txn_data("txn_fr_2", "sub_fr", "ctm_fr", "749", "2026-06-01T00:00:05Z"),
            ),
        ):
            self.assertEqual((await self.post_signed(ev)).status_code, 200)
        self.assertEqual(await self.get_plan_via_api("refund@example.com"), "pro")

        # Approved full refund of OLDER txn_1 -> Pro stays.
        r = await self.post_signed(
            make_event(
                "evt_fr_old",
                "adjustment.created",
                "2026-06-02T00:00:00Z",
                make_adj_data("adj_fr_old", "txn_fr_1", "sub_fr", "refund", "approved", adj_type="full", total="749"),
            )
        )
        self.assertEqual(r.status_code, 200)
        self.assertEqual(await self.get_plan_via_api("refund@example.com"), "pro")

        # Credit on latest txn_2 -> Pro stays.
        r = await self.post_signed(
            make_event(
                "evt_fr_credit",
                "adjustment.created",
                "2026-06-03T00:00:00Z",
                make_adj_data("adj_fr_cred", "txn_fr_2", "sub_fr", "credit", "approved", adj_type="full", total="749"),
            )
        )
        self.assertEqual(r.status_code, 200)
        self.assertEqual(await self.get_plan_via_api("refund@example.com"), "pro")

        # Pending full refund on latest txn_2 -> Pro stays until approved.
        r = await self.post_signed(
            make_event(
                "evt_fr_pend",
                "adjustment.created",
                "2026-06-04T00:00:00Z",
                make_adj_data(
                    "adj_fr_2", "txn_fr_2", "sub_fr", "refund", "pending_approval", adj_type="full", total="749"
                ),
            )
        )
        self.assertEqual(r.status_code, 200)
        self.assertEqual(await self.get_plan_via_api("refund@example.com"), "pro")

        # Rejected refund on latest txn_2 -> Pro stays.
        r = await self.post_signed(
            make_event(
                "evt_fr_rej",
                "adjustment.created",
                "2026-06-04T01:00:00Z",
                make_adj_data("adj_fr_rej", "txn_fr_2", "sub_fr", "refund", "rejected", adj_type="full", total="749"),
            )
        )
        self.assertEqual(r.status_code, 200)
        self.assertEqual(await self.get_plan_via_api("refund@example.com"), "pro")

        # Now adj_fr_2 is approved via adjustment.updated -> Pro ends!
        r = await self.post_signed(
            make_event(
                "evt_fr_appr",
                "adjustment.updated",
                "2026-06-05T00:00:00Z",
                make_adj_data("adj_fr_2", "txn_fr_2", "sub_fr", "refund", "approved", adj_type="full", total="749"),
            )
        )
        self.assertEqual(r.status_code, 200)
        self.assertEqual(await self.get_plan_via_api("refund@example.com"), "free")

    # --- 8. Partial refund & ambiguous refund keep Pro ---

    async def test_partial_and_ambiguous_refund_keep_pro(self):
        for ev in (
            make_event(
                "evt_pr_sub",
                "subscription.activated",
                "2026-05-01T00:00:00Z",
                make_sub_data("sub_pr", "ctm_pr", "active", email="partial@example.com"),
            ),
            make_event(
                "evt_pr_txn",
                "transaction.completed",
                "2026-05-01T00:00:05Z",
                make_txn_data("txn_pr_1", "sub_pr", "ctm_pr", "749", "2026-05-01T00:00:05Z"),
            ),
        ):
            self.assertEqual((await self.post_signed(ev)).status_code, 200)

        # Explicit partial refund -> Pro stays.
        r = await self.post_signed(
            make_event(
                "evt_pr_part",
                "adjustment.created",
                "2026-05-02T00:00:00Z",
                make_adj_data("adj_pr_1", "txn_pr_1", "sub_pr", "refund", "approved", adj_type="partial", total="250"),
            )
        )
        self.assertEqual(r.status_code, 200)
        self.assertEqual(await self.get_plan_via_api("partial@example.com"), "pro")

        # Ambiguous refund (no type, no totals) -> Pro stays and warning is logged.
        with self.assertLogs("dia.paddle", level="WARNING") as logs:
            r = await self.post_signed(
                make_event(
                    "evt_pr_ambig",
                    "adjustment.created",
                    "2026-05-03T00:00:00Z",
                    make_adj_data("adj_pr_2", "txn_pr_1", "sub_pr", "refund", "approved"),
                )
            )
        self.assertEqual(r.status_code, 200)
        self.assertEqual(await self.get_plan_via_api("partial@example.com"), "pro")
        self.assertTrue(any("full vs partial" in line for line in logs.output))

        # Refund without top-level type whose amount < transaction total -> partial, Pro stays.
        r = await self.post_signed(
            make_event(
                "evt_pr_amt_part",
                "adjustment.created",
                "2026-05-04T00:00:00Z",
                make_adj_data("adj_pr_3", "txn_pr_1", "sub_pr", "refund", "approved", total="300"),
            )
        )
        self.assertEqual(r.status_code, 200)
        self.assertEqual(await self.get_plan_via_api("partial@example.com"), "pro")

    # --- 9. Chargeback ends Pro; reversed chargeback restores Pro only if still active ---

    async def test_chargeback_and_reversal(self):
        for ev in (
            make_event(
                "evt_cb_sub",
                "subscription.activated",
                "2026-05-01T00:00:00Z",
                make_sub_data("sub_cb", "ctm_cb", "active", email="cb@example.com"),
            ),
            make_event(
                "evt_cb_txn",
                "transaction.completed",
                "2026-05-01T00:00:05Z",
                make_txn_data("txn_cb_1", "sub_cb", "ctm_cb", "749", "2026-05-01T00:00:05Z"),
            ),
        ):
            self.assertEqual((await self.post_signed(ev)).status_code, 200)
        self.assertEqual(await self.get_plan_via_api("cb@example.com"), "pro")

        # Chargeback approved -> Pro ends.
        r = await self.post_signed(
            make_event(
                "evt_cb_1",
                "adjustment.created",
                "2026-05-05T00:00:00Z",
                make_adj_data("adj_cb_1", "txn_cb_1", "sub_cb", "chargeback", "approved", adj_type="full", total="749"),
            )
        )
        self.assertEqual(r.status_code, 200)
        self.assertEqual(await self.get_plan_via_api("cb@example.com"), "free")

        # Chargeback reversed via adjustment.updated (status=reversed) while sub active -> Pro returns!
        r = await self.post_signed(
            make_event(
                "evt_cb_2",
                "adjustment.updated",
                "2026-05-10T00:00:00Z",
                make_adj_data("adj_cb_1", "txn_cb_1", "sub_cb", "chargeback", "reversed", adj_type="full", total="749"),
            )
        )
        self.assertEqual(r.status_code, 200)
        self.assertEqual(await self.get_plan_via_api("cb@example.com"), "pro")

        # Second chargeback -> canceled sub -> chargeback_reverse must NOT restore Pro on canceled sub.
        for ev in (
            make_event(
                "evt_cb_3",
                "adjustment.created",
                "2026-05-11T00:00:00Z",
                make_adj_data("adj_cb_2", "txn_cb_1", "sub_cb", "chargeback", "approved", adj_type="full", total="749"),
            ),
            make_event(
                "evt_cb_cancel",
                "subscription.canceled",
                "2026-05-12T00:00:00Z",
                make_sub_data("sub_cb", "ctm_cb", "canceled", email="cb@example.com"),
            ),
            make_event(
                "evt_cb_rev2",
                "adjustment.created",
                "2026-05-13T00:00:00Z",
                make_adj_data(
                    "adj_cb_rev2", "txn_cb_1", "sub_cb", "chargeback_reverse", "approved", adj_type="full", total="749"
                ),
            ),
        ):
            self.assertEqual((await self.post_signed(ev)).status_code, 200)
        self.assertEqual(await self.get_plan_via_api("cb@example.com"), "free")

    # --- 10. subscription.past_due keeps Pro; paused/canceled ends Pro ---

    async def test_past_due_keeps_pro_until_paused_or_canceled(self):
        r = await self.post_signed(
            make_event(
                "evt_pd_1",
                "subscription.activated",
                "2026-05-01T00:00:00Z",
                make_sub_data("sub_pd", "ctm_pd", "active", email="pastdue@example.com"),
            )
        )
        self.assertEqual(r.status_code, 200)
        self.assertEqual(await self.get_plan_via_api("pastdue@example.com"), "pro")

        # subscription.past_due updates DB status to past_due AND keeps Pro.
        r = await self.post_signed(
            make_event(
                "evt_pd_2",
                "subscription.past_due",
                "2026-06-01T00:00:00Z",
                make_sub_data("sub_pd", "ctm_pd", "past_due", email="pastdue@example.com"),
            )
        )
        self.assertEqual(r.status_code, 200)
        sub = self.db_fetchone("SELECT status FROM subscriptions WHERE paddle_subscription_id = ?", ("sub_pd",))
        self.assertEqual(sub["status"], "past_due")
        self.assertEqual(await self.get_plan_via_api("pastdue@example.com"), "pro")

        # Paused ends Pro; resumed brings Pro back; canceled ends Pro.
        r = await self.post_signed(
            make_event(
                "evt_pd_3",
                "subscription.paused",
                "2026-06-05T00:00:00Z",
                make_sub_data("sub_pd", "ctm_pd", "paused", email="pastdue@example.com"),
            )
        )
        self.assertEqual(r.status_code, 200)
        self.assertEqual(await self.get_plan_via_api("pastdue@example.com"), "free")

        r = await self.post_signed(
            make_event(
                "evt_pd_4",
                "subscription.resumed",
                "2026-06-06T00:00:00Z",
                make_sub_data("sub_pd", "ctm_pd", "active", email="pastdue@example.com"),
            )
        )
        self.assertEqual(r.status_code, 200)
        self.assertEqual(await self.get_plan_via_api("pastdue@example.com"), "pro")

        r = await self.post_signed(
            make_event(
                "evt_pd_5",
                "subscription.canceled",
                "2026-06-10T00:00:00Z",
                make_sub_data("sub_pd", "ctm_pd", "canceled", email="pastdue@example.com"),
            )
        )
        self.assertEqual(r.status_code, 200)
        self.assertEqual(await self.get_plan_via_api("pastdue@example.com"), "free")

    # --- 11. Additive migration on pre-existing live DB + rollback safety ---

    async def test_other_products_on_the_same_paddle_account_give_nothing(self):
        orig = settings.paddle_product_id, settings.paddle_price_id
        settings.paddle_product_id, settings.paddle_price_id = "pro_dia", "pri_dia"
        try:
            for product, plan in (("pro_other", "free"), ("pro_dia", "pro")):
                data = make_sub_data(sub_id=f"sub_{product}", customer_id=f"ctm_{product}")
                data["items"] = [{"price": {"id": f"pri_of_{product}", "product_id": product}}]
                data["custom_data"] = {"email": f"{product}@example.com"}
                resp = await self.post_signed(make_event(f"evt_{product}", "subscription.activated", "2026-05-01T00:00:00Z", data))
                self.assertEqual((resp.status_code, resp.json()), (200, {"ok": True}))
                self.assertEqual(len(self.db_fetchall("SELECT 1 FROM subscriptions WHERE paddle_subscription_id = ?",
                                                      (f"sub_{product}",))), 1 if plan == "pro" else 0)
            self.assertIsNone(self.db_fetchone("SELECT 1 FROM users WHERE email = 'pro_other@example.com'"))
            self.assertEqual(await self.get_plan_via_api("pro_dia@example.com"), "pro")
            # A subscription we already hold is still followed, whatever product its event names.
            data = make_sub_data(sub_id="sub_pro_dia", customer_id="ctm_pro_dia", status="canceled")
            data["items"] = [{"price": {"id": "pri_new", "product_id": "pro_new"}}]
            await self.post_signed(make_event("evt_cancel_dia", "subscription.canceled", "2026-05-02T00:00:00Z", data))
            self.assertEqual(await self.get_plan_via_api("pro_dia@example.com"), "free")
        finally:
            settings.paddle_product_id, settings.paddle_price_id = orig

    async def test_live_migration_and_rollback_safety(self):
        legacy_db = os.path.join(self._tmpdir.name, "legacy.db")
        conn = sqlite3.connect(legacy_db)
        conn.executescript(
            """
            CREATE TABLE users (
                id TEXT PRIMARY KEY,
                email TEXT UNIQUE,
                email_verified INTEGER NOT NULL DEFAULT 0,
                device_id TEXT,
                created_at TEXT NOT NULL DEFAULT (datetime('now')),
                updated_at TEXT NOT NULL DEFAULT (datetime('now'))
            );
            CREATE TABLE subscriptions (
                id TEXT PRIMARY KEY,
                user_id TEXT NOT NULL,
                paddle_subscription_id TEXT UNIQUE,
                paddle_customer_id TEXT,
                status TEXT NOT NULL DEFAULT 'none',
                plan TEXT,
                price_id TEXT,
                current_period_end TEXT,
                trial_end TEXT,
                created_at TEXT NOT NULL DEFAULT (datetime('now')),
                updated_at TEXT NOT NULL DEFAULT (datetime('now')),
                FOREIGN KEY (user_id) REFERENCES users(id)
            );
            INSERT INTO users (id, email, email_verified) VALUES ('u_old', 'old@example.com', 1);
            INSERT INTO subscriptions (id, user_id, paddle_subscription_id, paddle_customer_id, status, plan)
            VALUES ('s_old', 'u_old', 'sub_old', 'ctm_old', 'active', 'monthly');
            """
        )
        conn.commit()
        conn.close()

        settings.db_path = legacy_db
        self.db_path = legacy_db
        await database.init_db()

        # Existing Pro user stays Pro after migration.
        self.assertEqual(await self.get_plan_via_api("old@example.com"), "pro")

        # Anonymous / free-tier response & limits remain unchanged.
        anon = await self.client.get("/auth/me", headers={"X-Device-Id": "dev_anon_1"})
        self.assertEqual(anon.status_code, 200)
        self.assertEqual(
            anon.json(),
            {
                "id": None,
                "email": "",
                "email_verified": False,
                "plan": "free",
                "free_used": 0,
                "free_limit": settings.free_query_limit,
                "free_remaining": settings.free_query_limit,
            },
        )

        # Old code INSERT omitting new columns still succeeds after rollback.
        conn = sqlite3.connect(legacy_db)
        conn.execute(
            "INSERT INTO subscriptions (id, user_id, paddle_subscription_id, paddle_customer_id, "
            "status, plan, price_id, current_period_end, trial_end) "
            "VALUES ('s_rb', 'u_old', 'sub_rb', 'ctm_old', 'active', 'monthly', 'pri_1', NULL, NULL)"
        )
        conn.commit()
        conn.close()


if __name__ == "__main__":
    unittest.main()
