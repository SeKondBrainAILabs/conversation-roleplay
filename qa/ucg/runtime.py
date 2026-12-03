"""Run the actual Core UCG webhook, worker and Twilio adapter in a QA-only process."""
from __future__ import annotations

import argparse
import asyncio
import importlib.util
import json
import os
import re
import runpy
import secrets
import socket
import sys
from pathlib import Path
from urllib.parse import urlsplit

import httpx
from fastapi import Request

from bridge import ACCOUNT, BUSINESS, Actor, Bridge, install_egress_guard, require


def read_fixture(path):
    require(path.is_file() and not path.is_symlink() and path.stat().st_mode & 0o077 == 0
            and path.parent.stat().st_mode & 0o077 == 0, "private QA fixture file required")
    cfg = json.loads(path.read_text())
    db = urlsplit(cfg["database_url"])
    require(db.scheme == "postgresql+asyncpg" and db.hostname == "127.0.0.1"
            and db.username == "ucg_qa" and db.port not in (None, 5432)
            and re.fullmatch(r"/ucg_qa_[a-z0-9_]+", db.path) and not db.query and not db.fragment
            and re.fullmatch(r"[0-9a-f]{48,96}", db.password or ""), "owned loopback QA database required")
    require(db.port >= 1024, "fixture port must be nonprivileged")
    allowed = {"database_url", "actors", "listen_port", "peer_ports", "consumer_routes", "address_scope"}
    require(set(cfg) <= allowed, "unknown fixture fields")
    require(type(cfg.get("listen_port", 0)) is int and 0 <= cfg.get("listen_port", 0) <= 65535,
            "invalid local listener port")
    require(not cfg.get("consumer_routes") or cfg.get("peer_ports"), "consumer routes require explicit QA peers")
    return cfg, db


async def make_bridge(cfg, root, profile):
    from sqlalchemy import select
    from src import comms_router
    from src.comms_main import app as core_app
    from src.database import AsyncSessionLocal
    from src.models.comms import CommsInboundJob, CommsMessage, CommsOutbox
    from src.services.comms.channel_secrets import ChannelCredentials
    from src.services.comms.channels.twilio_whatsapp import TwilioWhatsAppAdapter
    from src.services.comms.core.registry import AgentRegistry, ChannelRegistry
    from src.workers.comms_worker import CommsWorker

    actors = [Actor(**obj) for obj in cfg["actors"]]
    app_profile = await profile.bind(actors, AsyncSessionLocal)
    async with AsyncSessionLocal() as db:
        require((await db.scalar(select(CommsMessage.id).limit(1))) is None,
                "UCG QA message log must start empty")
        require((await db.scalar(select(CommsOutbox.id).limit(1))) is None,
                "UCG QA outbox must start empty")

    class ChannelSecrets:
        async def credentials(self, channel, *, db=None, now=None):
            return ChannelCredentials(channel=channel, configured=(channel == "whatsapp"),
                                      signing_secrets=(bridge.key,))

    async def tick():
        async with AsyncSessionLocal() as db:
            return await worker.process_once(db)

    async def inspect_inbound(sid):
        async with AsyncSessionLocal() as db:
            row = (await db.execute(select(CommsMessage.canonical, CommsInboundJob.status)
                   .join(CommsInboundJob, CommsInboundJob.message_id == CommsMessage.id)
                   .where(CommsMessage.channel == "whatsapp", CommsMessage.external_id == sid,
                          CommsMessage.direction == "inbound"))).one_or_none()
            return row.canonical if row and row.status == "done" else None

    async def inspect_delivery(sid, recipient):
        async with AsyncSessionLocal() as db:
            return await db.scalar(select(CommsOutbox.payload)
                .join(CommsMessage, CommsMessage.id == CommsOutbox.message_id)
                .where(CommsOutbox.status == "sent", CommsOutbox.channel == "whatsapp",
                       CommsOutbox.recipient_ref == recipient, CommsMessage.direction == "outbound",
                       CommsMessage.external_id == sid))

    bridge = Bridge(actors, root / "bridge.sqlite3", core_app, tick, inspect_inbound, inspect_delivery,
                    app_profile.get("templates"), app_profile.get("validate_choice"))
    channel_secrets = ChannelSecrets()
    channel = TwilioWhatsAppAdapter(account_sid=ACCOUNT, from_number=BUSINESS,
        secrets=channel_secrets, typing_indicators_enabled=False, trust_forwarded_headers=False,
        provisioned_content=app_profile.get("provisioned_content", {}),
        http_client=httpx.AsyncClient(transport=httpx.MockTransport(bridge.provider), trust_env=False))
    channels = ChannelRegistry()
    channels.register(channel)
    agents = AgentRegistry()
    agents.register(app_profile["agent"])
    comms_router.get_channel_registry = lambda: channels
    comms_router.get_channel_secret_resolver = lambda: channel_secrets
    worker = CommsWorker(channels=channels, agents=agents, identity=app_profile["identity"])
    if app_profile.get("wire_consumer"):
        await app_profile["wire_consumer"](worker, core_app)
    for name, observer in app_profile.get("observers", {}).items():
        require(re.fullmatch(r"[a-z][a-z0-9_-]{0,63}", name), "invalid observer name")

        def mount(reader):
            async def observe(request: Request):
                actor = bridge.authenticate(request)
                return await reader(actor)
            return observe

        bridge.app.add_api_route("/qa/observe/" + name, mount(observer), methods=["GET"])
    return bridge


def load_profile(path):
    spec = importlib.util.spec_from_file_location("reviewed_qa_profile", path)
    require(spec and spec.loader, "reviewed QA profile required")
    profile = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(profile)
    return profile


async def verify_fresh_database(db):
    import asyncpg
    conn = await asyncpg.connect(host=db.hostname, port=db.port, user=db.username, password=db.password,
                                 database=db.path[1:], timeout=5)
    try:
        count = await conn.fetchval("SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace "
                                    "WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','f','S')")
        require(count == 0, "refusing to migrate a non-empty database")
    finally:
        await conn.close()


async def serve(cfg, root, profile_path):
    import uvicorn
    bridge = await make_bridge(cfg, root, load_profile(profile_path))
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", cfg.get("listen_port", 0)))
        listener.listen()
        fd = os.open(root / "origin", os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        with os.fdopen(fd, "w") as output:
            output.write(f"http://127.0.0.1:{listener.getsockname()[1]}\n")
        server = uvicorn.Server(uvicorn.Config(bridge.app, access_log=False, log_level="warning",
                                               loop="asyncio", lifespan="off"))
        await server.serve(sockets=[listener])


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--fixture", type=Path, required=True)
    parser.add_argument("--core", type=Path, required=True)
    parser.add_argument("--profile", type=Path)
    parser.add_argument("--migrate-empty", action="store_true")
    args = parser.parse_args()
    cfg, db = read_fixture(args.fixture)
    root = args.fixture.parent.resolve()
    require(not (root / "bridge.sqlite3").exists(), "fixture already used; preserve its evidence")
    home = root / "home"
    home.mkdir(mode=0o700, exist_ok=True)
    core = args.core.resolve(strict=True)
    sys.path.insert(0, str(core))
    os.chdir(core)
    # Do not inherit .env or production service credentials. Settings still
    # load dotenv if present, so a fixture checkout with one is not accepted.
    require(not (core / ".env").exists(), "do not use a dotenv-enabled Core checkout")
    os.environ.clear()
    os.environ.update({
        "HOME": str(home), "PATH": "/usr/bin:/bin",
        "DATABASE_URL": cfg["database_url"], "COMMS_GATEWAY_ENABLED": "true",
        "KAFKA_ENABLED": "false", "COMMS_VOICE_GATEWAY_ENABLED": "false",
        "COMMS_CONSUMER_VOICE_ENABLED": "false", "COMMS_CONSUMER_ALLOW_LOOPBACK_HTTP": "true",
        "COMMS_CONSUMER_ROUTES": json.dumps(cfg.get("consumer_routes", [])),
        "COMMS_ADDRESS_CONSENT_SCOPES": json.dumps({"whatsapp": cfg["address_scope"]}) if cfg.get("address_scope") else "{}",
        "COMMS_IDENTITY_HASH_KEY": secrets.token_urlsafe(48), "JWT_SECRET": secrets.token_urlsafe(48),
        "KEYCLOAK_URL": "http://127.0.0.1:1", "KEYCLOAK_PUBLIC_URL": "http://127.0.0.1:1",
    })
    install_egress_guard([db.port, *cfg.get("peer_ports", [])])
    if args.migrate_empty:
        asyncio.run(verify_fresh_database(db))
        sys.argv = ["alembic", "upgrade", "head"]
        runpy.run_module("alembic", run_name="__main__", alter_sys=True)
    else:
        require(args.profile is not None and args.profile.is_absolute(), "explicit reviewed QA agent profile required")
        asyncio.run(serve(cfg, root, args.profile))


if __name__ == "__main__":
    main()
