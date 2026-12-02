"""Contact-free WhatsApp QA bridge. Never import this from a serving UCG app."""
from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import ipaddress
import json
import os
import re
import secrets
import sqlite3
import sys
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import parse_qs, urlsplit
from uuid import UUID

import httpx
from fastapi import FastAPI, HTTPException, Request

ACCOUNT = "AC" + "0" * 32
BUSINESS = "+12025550100"
INGRESS = "http://qa-ucg.invalid/comms/webhook/whatsapp"
PROVIDER_PATH = f"/2010-04-01/Accounts/{ACCOUNT}/Messages.json"
NUMBER = re.compile(r"\+120255501(?:0[1-9]|[1-9][0-9])\Z")
SID = re.compile(r"HX[0-9a-f]{32}\Z")
MAX_BODY = 24_000


@dataclass(frozen=True)
class Actor:
    id: str
    world: str
    address: str
    token: str


def require(condition, error):
    if not condition:
        raise ValueError(error)


def uuid_string(value):
    try:
        return isinstance(value, str) and str(UUID(value)) == value
    except (ValueError, TypeError, AttributeError):
        return False


def bounded_text(value, limit):
    return isinstance(value, str) and bool(value.strip()) and len(value) <= limit


def sign(url, fields, key):
    message = url + "".join(k + fields[k] for k in sorted(fields))
    return base64.b64encode(hmac.digest(key.encode(), message.encode(), "sha1")).decode()


def install_egress_guard(ports):
    """Install before importing Core, migrations, product hooks, or running the server."""
    ports = frozenset(ports)
    require(all(type(port) is int and 1 <= port <= 65535 for port in ports), "invalid QA ports")

    def allowed(address):
        if not isinstance(address, tuple) or len(address) < 2:
            return False
        try:
            return ipaddress.ip_address(address[0]).is_loopback and address[1] in ports
        except (ValueError, TypeError):
            return False

    def guard(event, args):
        if event == "socket.connect" and not allowed(args[1]):
            raise PermissionError("QA egress denied")
        if event == "socket.getaddrinfo" and not allowed((args[0], args[1])):
            raise PermissionError("QA DNS/egress denied")
        if event in ("socket.gethostbyname", "socket.gethostbyaddr", "socket.sendto", "socket.sendmsg",
                     "subprocess.Popen", "os.system", "os.posix_spawn", "os.fork", "os.exec"):
            raise PermissionError("QA resolver, datagram, or subprocess denied")

    sys.addaudithook(guard)


class Bridge:
    """One owned deployment and campaign per instance. A restart requires a new fixture."""

    def __init__(self, actors, ledger_path, core_app, tick, inspect_inbound, inspect_delivery, templates=None, validate_choice=None):
        self.actors = tuple(actors)
        require(0 < len(self.actors) <= 99, "provide 1–99 contact-free actors")
        require(all(uuid_string(a.id) and bounded_text(a.world, 80) and NUMBER.fullmatch(a.address)
                    and isinstance(a.token, str) and re.fullmatch(r"[A-Za-z0-9_-]{32,250}", a.token) for a in self.actors),
                "invalid QA actor binding")
        for field in ("id", "address", "token"):
            require(len({getattr(a, field) for a in self.actors}) == len(self.actors), "duplicate actor binding")
        self.by_address = {a.address: a for a in self.actors}
        self.templates = templates or {}
        require(all(isinstance(k, str) and SID.fullmatch(k) and isinstance(v, dict)
                    for k, v in self.templates.items()), "only synthetic fixture content SIDs are allowed")
        self.key = secrets.token_urlsafe(48)
        path = Path(ledger_path)
        require(path.parent.is_dir() and path.parent.stat().st_mode & 0o077 == 0, "QA ledger needs a private directory")
        # O_EXCL is intentional. A restarted process may not reopen or silently discard
        # the crash evidence / accepted turns. Replacement requires a new owned fixture.
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        os.close(fd)
        self.db = sqlite3.connect(path)
        self.db.executescript("""
            CREATE TABLE turns (id TEXT PRIMARY KEY, actor TEXT NOT NULL, sid TEXT UNIQUE NOT NULL,
                                outcome TEXT NOT NULL CHECK(outcome IN ('pending','complete','unknown')));
            CREATE TABLE deliveries (sid TEXT PRIMARY KEY, turn TEXT NOT NULL, recipient TEXT NOT NULL,
                                    form TEXT NOT NULL, visible TEXT);
            CREATE TABLE consumed_controls (sid TEXT PRIMARY KEY, turn TEXT NOT NULL);
        """)
        self.run = None
        self.conversations = {}
        self.stopped = False
        self.active = None
        self.lock = asyncio.Lock()
        self.core = core_app
        self.tick = tick
        self.inspect_inbound = inspect_inbound
        self.inspect_delivery = inspect_delivery
        self.validate_choice = validate_choice
        self.app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
        self.app.add_api_route("/qa/whatsapp/me", self.me, methods=["GET"])
        self.app.add_api_route("/qa/whatsapp/inbox", self.inbox, methods=["GET"])
        self.app.add_api_route("/qa/whatsapp/turn", self.turn, methods=["POST"])

    def authenticate(self, request):
        auth = request.headers.get("authorization", "")
        if not auth.startswith("Bearer ") or len(auth) > 270 or not auth.isascii():
            raise HTTPException(403, "QA actor required")
        for actor in self.actors:
            if hmac.compare_digest(auth[7:], actor.token):
                return actor
        raise HTTPException(403, "QA actor required")

    def scope(self, actor, run, conversation, *, enroll=False):
        if self.stopped:
            raise HTTPException(503, "QA campaign quarantined after an unknown outcome")
        if not uuid_string(run) or not uuid_string(conversation):
            raise HTTPException(400, "invalid QA scope")
        if self.run is None and enroll:
            self.run = run
        if (run != self.run or any(owner != actor.id and thread == conversation
                                   for owner, thread in self.conversations.items())):
            raise HTTPException(403, "QA scope mismatch")
        if enroll:
            self.conversations.setdefault(actor.id, conversation)
        if self.conversations.get(actor.id) != conversation:
            raise HTTPException(403, "QA actor already bound to a different conversation")

    def messages(self, actor):
        rows = self.db.execute(
            "SELECT visible, EXISTS(SELECT 1 FROM consumed_controls c WHERE c.sid=d.sid) "
            "FROM deliveries d WHERE recipient=? AND visible IS NOT NULL "
            "ORDER BY rowid DESC LIMIT 20", (actor.address,),
        ).fetchall()
        messages = []
        for visible, consumed in reversed(rows):
            message = json.loads(visible)
            if consumed:
                message.pop("buttons", None)
            messages.append(message)
        return messages

    async def me(self, request: Request):
        actor = self.authenticate(request)
        return {"actorId": actor.id, "world": actor.world}

    async def inbox(self, request: Request, conversationId: str, runId: str):
        actor = self.authenticate(request)
        async with self.lock:
            self.scope(actor, runId, conversationId, enroll=True)
            return {"actorId": actor.id, "conversationId": conversationId, "messages": self.messages(actor)}

    async def fields(self, actor, sid, value):
        action = value.get("action")
        if not isinstance(action, dict) or value["effect"] not in ("read", "write", "none"):
            raise HTTPException(400, "invalid QA action")
        kind = action.get("kind")
        keys = {
            "text": {"kind", "text"},
            "quote": {"kind", "text", "replyToMessageId"},
            "button": {"kind", "replyToMessageId", "choiceId"},
        }
        if not isinstance(kind, str) or kind not in keys or set(action) != keys[kind]:
            raise HTTPException(400, "unsupported QA action; voice is not enabled")
        form = {"AccountSid": ACCOUNT, "MessageSid": sid, "From": "whatsapp:" + actor.address,
                "To": "whatsapp:" + BUSINESS, "NumMedia": "0"}
        if kind in ("quote", "button"):
            messages = self.messages(actor)
            source = next((m for m in messages if m["id"] == action["replyToMessageId"]), None)
            if not source:
                raise HTTPException(403, "quote or button not visible in this QA inbox")
            form["OriginalRepliedMessageSid"] = source["id"]
        if kind == "button":
            button = next((b for b in source.get("buttons", []) if b["id"] == action["choiceId"]), None)
            if not button or (button["effect"] == "write" and value["effect"] != "write"):
                raise HTTPException(403, "button stale or outside allowed effect")
            if self.validate_choice is not None:
                async with asyncio.timeout(5):
                    active = await self.validate_choice(actor, source["id"], button["id"])
                if active is not True:
                    raise HTTPException(403, "native proposal no longer current")
            form.update(ButtonText=button["label"], ButtonPayload=button["id"])
        else:
            if not bounded_text(action["text"], 4000):
                raise HTTPException(400, "invalid QA text")
            form["Body"] = action["text"]
        return form

    async def provider(self, request):
        """Terminal transport: no proxy, sockets, credentials or forward path."""
        require(request.method == "POST" and str(request.url) == "https://api.twilio.com" + PROVIDER_PATH,
                "provider route blocked")
        require(len(request.content) <= MAX_BODY and self.active is not None, "unowned provider send")
        pairs = parse_qs(request.content.decode("ascii"), strict_parsing=True, keep_blank_values=True)
        require(all(len(x) == 1 for x in pairs.values()), "duplicate provider fields")
        form = {key: values[0] for key, values in pairs.items()}
        to = form.get("To", "")
        recipient = self.by_address.get(to.removeprefix("whatsapp:"))
        turn_id, initiator = self.active
        require(recipient and to == "whatsapp:" + recipient.address and recipient.world == initiator.world
                and form.get("From") == "whatsapp:" + BUSINESS, "foreign provider recipient or sender blocked")
        require(set(form) in ({"From", "To", "Body"}, {"From", "To", "ContentSid", "ContentVariables"}),
                "unsupported provider message (media, status callbacks and external services are disabled)")
        if "ContentSid" in form:
            require(form["ContentSid"] in self.templates, "unregistered synthetic content SID")
        sid = "SM" + secrets.token_hex(16)
        with self.db:
            self.db.execute("INSERT INTO deliveries(sid,turn,recipient,form) VALUES(?,?,?,?)",
                            (sid, turn_id, recipient.address, json.dumps(form)))
        return httpx.Response(201, json={"sid": sid, "status": "accepted"})

    def render(self, sid, form, outbound):
        if "Body" in form:
            require(bounded_text(form["Body"], 4000), "invalid provider text")
            return {"id": sid, "text": form["Body"]}
        template = self.templates[form["ContentSid"]]
        variables = json.loads(form["ContentVariables"])
        require(isinstance(variables, dict) and all(isinstance(v, str) for v in variables.values()),
                "invalid provider content variables")
        interactive = outbound.get("interactive") or {}
        require(interactive.get("content_sid") == form["ContentSid"] and interactive.get("variables") == variables,
                "wire content did not match persisted UCG message")
        def substitute(text):
            return re.sub(r"\{\{([a-z_][a-z_0-9]*|[1-9][0-9]*)\}\}", lambda m: variables[m[1]], text)
        text = substitute(template["body"])
        buttons = []
        for item in template["buttons"]:
            button = {"id": substitute(item["id"]), "label": substitute(item["label"]), "effect": item["effect"]}
            require(bounded_text(button["id"], 256) and bounded_text(button["label"], 120)
                    and button["effect"] in ("read", "write"), "bad fixture content action")
            buttons.append(button)
        require(1 <= len(buttons) <= 8 and bounded_text(text, 4000)
                and len({b["id"] for b in buttons}) == len(buttons), "bad fixture content rendition")
        # Simulated provider rendering cannot invent choices that were not persisted.
        require([(b["id"], b["label"]) for b in buttons] ==
                [(c["id"], c["label"]) for c in interactive.get("choices", ())],
                "fixture template choices differ from persisted UCG choices")
        return {"id": sid, "text": text, "buttons": buttons}

    async def turn(self, request: Request):
        actor = self.authenticate(request)
        raw = bytearray()
        async for chunk in request.stream():
            raw.extend(chunk)
            if len(raw) > MAX_BODY:
                raise HTTPException(413, "QA request too large")
        try:
            value = json.loads(raw)
        except (ValueError, UnicodeError):
            raise HTTPException(400, "invalid QA JSON") from None
        if not isinstance(value, dict) or set(value) != {
            "runId", "conversationId", "messageId", "actorId", "effect", "action",
        } or not uuid_string(value["messageId"]):
            raise HTTPException(400, "invalid QA turn")
        if value["actorId"] != actor.id:
            raise HTTPException(403, "QA actor mismatch")
        async with self.lock:
            self.scope(actor, value["runId"], value["conversationId"])
            turn_id = value["messageId"]
            if self.db.execute("SELECT 1 FROM turns WHERE id=?", (turn_id,)).fetchone():
                raise HTTPException(409, "QA turn already attempted; not replayed")
            sid = "SM" + secrets.token_hex(16)
            form = await self.fields(actor, sid, value)
            with self.db:
                self.db.execute("INSERT INTO turns VALUES(?,?,?,'pending')", (turn_id, actor.id, sid))
                if "ButtonPayload" in form:
                    self.db.execute("INSERT INTO consumed_controls VALUES(?,?)",
                                    (form["OriginalRepliedMessageSid"], turn_id))
            try:
                async with asyncio.timeout(55):
                    self.active = (turn_id, actor)
                    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=self.core), trust_env=False) as client:
                        accepted = await client.post(INGRESS, data=form, headers={"X-Twilio-Signature": sign(INGRESS, form, self.key)})
                    require(accepted.status_code == 200, "signed UCG ingress refused")
                    for _ in range(60):
                        if not await self.tick():
                            break
                        await asyncio.sleep(0.05)
                    else:
                        raise ValueError("UCG worker drain did not settle")
                    inbound = await self.inspect_inbound(sid)
                    require(inbound and inbound["sender_ref"] == actor.address and inbound["recipient_ref"] == BUSINESS
                            and inbound.get("reply_to_external_id") == form.get("OriginalRepliedMessageSid")
                            and inbound.get("selected_choice_id") == form.get("ButtonPayload")
                            and inbound.get("text") == (form.get("Body") or form.get("ButtonText")),
                            "no matching processed UCG ingress")
                    replies = []
                    for capture_sid, recipient, wire in self.db.execute(
                        "SELECT sid,recipient,form FROM deliveries WHERE turn=? ORDER BY rowid", (turn_id,)).fetchall():
                        outbound = await self.inspect_delivery(capture_sid, recipient)
                        require(outbound is not None, "provider send has no persisted UCG outbox receipt")
                        visible = self.render(capture_sid, json.loads(wire), outbound)
                        with self.db:
                            self.db.execute("UPDATE deliveries SET visible=? WHERE sid=?", (json.dumps(visible), capture_sid))
                        if recipient == actor.address:
                            replies.append(visible)
                    require(replies and bounded_text("\n".join(x["text"] for x in replies), 4000), "no bounded delivered reply")
                    presentation = {"kind": "text"}
                    if replies[-1].get("buttons"):
                        presentation = {"kind": "buttons", "buttons": [b["label"] for b in replies[-1]["buttons"]]}
                    with self.db:
                        self.db.execute("UPDATE turns SET outcome='complete' WHERE id=?", (turn_id,))
                    return {"actorId": actor.id, "conversationId": value["conversationId"],
                            "text": "\n".join(x["text"] for x in replies), "presentation": presentation,
                            "delivered": {"messageId": turn_id, **{k: v for k, v in value["action"].items() if k != "text"}}}
            except BaseException as error:
                self.stopped = True
                with self.db:
                    self.db.execute("UPDATE turns SET outcome='unknown' WHERE id=?", (turn_id,))
                if not isinstance(error, Exception):
                    raise
                raise HTTPException(502, "UCG outcome unknown; campaign quarantined, never replay") from error
            finally:
                self.active = None
