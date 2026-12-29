"""The sign-in code mails: a limit per email and one per internet address."""

import asyncio
import os
import sys
import tempfile
import unittest
from unittest.mock import AsyncMock, patch

import httpx

BACKEND_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if BACKEND_DIR not in sys.path:
    sys.path.insert(0, BACKEND_DIR)

import auth  # noqa: E402
import database  # noqa: E402
import main  # noqa: E402
from config import settings  # noqa: E402


class SendCodeLimits(unittest.TestCase):
    def test_limits(self):
        async def flow():
            transport = httpx.ASGITransport(app=main.app)
            async with httpx.AsyncClient(transport=transport, base_url="http://t") as c:
                async def ask(email, ip):
                    headers = {"X-Real-IP": ip} if ip else {}
                    return (await c.post(path, json={"email": email}, headers=headers)).status_code

                # 30 addresses at the same moment from one sender: 15 go out.
                many = await asyncio.gather(*[ask(f"a{i}@example.com", "203.0.113.7") for i in range(30)])
                self.assertEqual((many.count(200), many.count(429)), (15, 15))
                self.assertEqual(sent.await_count, 15)
                self.assertEqual(await ask("someone@example.com", "203.0.113.8"), 200)
                # One IPv6 home is one sender, however many addresses it uses.
                v6 = [await ask(f"b{i}@example.com", f"2001:db8:1:2::{i + 1:x}") for i in range(16)]
                self.assertEqual(v6, [200] * 15 + [429])
                # The limit per email stays, and its refusals don't use up the sender's own limit.
                same = [await ask("me@example.com", "203.0.113.9") for _ in range(12)]
                self.assertEqual(same, [200] * 5 + [429] * 7)
                self.assertEqual(await ask("other@example.com", "203.0.113.9"), 200)
                self.assertEqual(await ask("local@example.com", None), 200)

        path = "/auth/send-code"
        with tempfile.TemporaryDirectory() as d, patch.object(settings, "db_path", os.path.join(d, "t.db")), patch.object(
            auth, "send_verification_code", new=AsyncMock()
        ) as sent:
            asyncio.run(database.init_db())
            asyncio.run(flow())


if __name__ == "__main__":
    unittest.main()
