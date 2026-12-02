import json
import tempfile
import unittest
from pathlib import Path
from urllib.parse import urlencode
from uuid import uuid4

import httpx
from fastapi import FastAPI

from bridge import BUSINESS, PROVIDER_PATH, Actor, Bridge


class BridgeGuards(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.root = tempfile.TemporaryDirectory()
        self.addCleanup(self.root.cleanup)
        self.actor, self.same, self.foreign = [
            Actor(str(uuid4()), world, f"+1202555010{i}", chr(64 + i) * 35)
            for i, world in enumerate(("a", "a", "b"), 1)
        ]

        async def unused(*_):
            self.fail("this test must not invoke a Core worker")

        self.bridge = Bridge((self.actor, self.same, self.foreign),
                             Path(self.root.name) / "db.sqlite", FastAPI(), unused, unused, unused)
        self.addCleanup(self.bridge.db.close)
        self.run, self.thread = str(uuid4()), str(uuid4())
        self.client = httpx.AsyncClient(transport=httpx.ASGITransport(app=self.bridge.app),
                                       base_url="http://qa.invalid")
        self.addAsyncCleanup(self.client.aclose)

    async def test_provider_capture_does_not_accept_cross_world_or_unowned_requests(self):
        def request(recipient, path=PROVIDER_PATH):
            return httpx.Request("POST", "https://api.twilio.com" + path, content=urlencode({
                "From": "whatsapp:" + BUSINESS, "To": "whatsapp:" + recipient.address, "Body": "fixture",
            }))
        with self.assertRaisesRegex(ValueError, "unowned"):
            await self.bridge.provider(request(self.same))
        self.bridge.active = (str(uuid4()), self.actor)
        with self.assertRaisesRegex(ValueError, "foreign"):
            await self.bridge.provider(request(self.foreign))
        with self.assertRaisesRegex(ValueError, "route blocked"):
            await self.bridge.provider(request(self.same, "/different-route"))
        self.assertEqual(self.bridge.db.execute("SELECT count(*) FROM deliveries").fetchone()[0], 0)
        self.assertEqual((await self.bridge.provider(request(self.same))).status_code, 201)
        self.assertEqual(self.bridge.messages(self.same), [])  # no UCG DB receipt, not visible

    async def test_other_message_does_not_consume_grounded_card(self):
        card_sid, plain_sid = ("SM" + x * 32 for x in ("a", "b"))
        for sid, visible in (
            (card_sid, {"id": card_sid, "text": "Friday?", "buttons": [
                {"id": "known", "label": "Confirm", "effect": "write"}]}),
            (plain_sid, {"id": plain_sid, "text": "Unrelated"}),
        ):
            self.bridge.db.execute("INSERT INTO deliveries VALUES(?,?,?,?,?)",
                                   (sid, str(uuid4()), self.actor.address, "{}", json.dumps(visible)))
        headers = {"Authorization": "Bearer " + self.actor.token}
        inbox = await self.client.get("/qa/whatsapp/inbox",
                    params={"runId": self.run, "conversationId": self.thread}, headers=headers)
        self.assertEqual(inbox.status_code, 200)
        self.assertEqual(inbox.json()["messages"][0]["buttons"][0]["id"], "known")
        declined = await self.client.post("/qa/whatsapp/turn",
            json={"actorId": self.actor.id, "runId": self.run, "conversationId": self.thread,
                  "messageId": str(uuid4()), "effect": "read",
                  "action": {"kind": "button", "replyToMessageId": card_sid, "choiceId": "known"}},
            headers=headers)
        self.assertEqual(declined.status_code, 403)
        self.assertEqual(self.bridge.db.execute("SELECT count(*) FROM turns").fetchone()[0], 0)

    async def test_bad_acceptance_after_post_quarantines_and_latches_turn(self):
        # A real ASGI request occurs, but the Core fixture refuses it. No silent
        # downgrade or retry. The full smoke independently covers actual Core.
        headers = {"Authorization": "Bearer " + self.actor.token}
        await self.client.get("/qa/whatsapp/inbox",
                              params={"runId": self.run, "conversationId": self.thread}, headers=headers)
        turn = {"actorId": self.actor.id, "runId": self.run, "conversationId": self.thread,
                "messageId": str(uuid4()), "effect": "write", "action": {"kind": "text", "text": "yes"}}
        self.assertEqual((await self.client.post("/qa/whatsapp/turn", json=turn, headers=headers)).status_code, 502)
        self.assertEqual((await self.client.post("/qa/whatsapp/turn", json=turn, headers=headers)).status_code, 503)
        self.assertEqual(self.bridge.db.execute("SELECT outcome FROM turns").fetchall(), [("unknown",)])
        with self.assertRaises(FileExistsError):
            Bridge((self.actor,), Path(self.root.name) / "db.sqlite", FastAPI(), None, None, None)
