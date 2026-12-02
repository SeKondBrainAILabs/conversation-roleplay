"""Synthetic transport probe, not a PiggyBank/Basanti implementation or DB."""
from __future__ import annotations

import sys
from pathlib import Path
from uuid import UUID, uuid5, NAMESPACE_DNS

# Only this repository's own presentation subagent, no external imports via env.
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "integrations" / "kora"))
from ux import Capabilities, Choice as UXChoice, KoraUX, ReplyBrief

CONTENT = "HX" + "1" * 32


async def bind(actors, sessions):
    from src.services.comms.core.models import AgentReply, Choice, ChoicesBlock, TextBlock
    from src.services.comms.identity import ResolvedIdentity, UnpairedSender

    roster = {actor.address: actor for actor in actors}
    state = {actor.id: {"booked": False, "writes": 0} for actor in actors}
    ux = KoraUX()

    class Identity:
        async def resolve(self, message):
            actor = roster.get(message.sender_ref)
            if not actor:
                return UnpairedSender()
            return ResolvedIdentity(org_id=uuid5(NAMESPACE_DNS, "roleplay-qa-" + actor.world),
                                    user_id=UUID(actor.id))

    class LessonProbe:
        name = "echo"

        def can_handle(self, intent):
            return True

        async def handle(self, msg, ctx):
            actor = roster[msg.sender_ref]
            if msg.selected_choice_id == "confirm-fixture-friday" and msg.reply_to_external_id:
                if not state[actor.id]["booked"]:
                    state[actor.id]["booked"] = True
                    state[actor.id]["writes"] += 1
                brief = ReplyBrief("Fixture booking saved for Friday 5:30.", scope="receipt")
            elif msg.reply_to_external_id and "confirm" in (msg.text or "").lower():
                if not state[actor.id]["booked"]:
                    state[actor.id]["booked"] = True
                    state[actor.id]["writes"] += 1
                brief = ReplyBrief("Fixture booking saved from your quoted reply.", scope="receipt")
            elif "friday" in (msg.text or "").lower():
                brief = ReplyBrief("Friday 5:30 is available. Reply to this proposal to confirm.",
                                   proposal="Friday 5:30 is available. Confirm?",
                                   choices=(UXChoice("confirm-fixture-friday", "Confirm Friday"),),
                                   scope="confirm", current_action=True)
            elif "tennis" in (msg.text or "").lower():
                brief = ReplyBrief("Which day do you mean for tennis?", scope="collect")
            else:
                brief = ReplyBrief("Fixture reply: " + (msg.text or ""))
            view = await ux.present(brief, Capabilities(confirmation_card=True))
            if view.format == "confirmation_card":
                blocks = (ChoicesBlock(prompt=view.text, choices=tuple(Choice(id=c.id, label=c.label)
                                                                         for c in view.choices)),)
            else:
                blocks = (TextBlock(text=view.text),)
            return AgentReply(agent=self.name, blocks=blocks)

    async def observe(actor):
        return dict(state[actor.id])

    return {"agent": LessonProbe(), "identity": Identity(), "observers": {"fixture-booking": observe},
            "provisioned_content": {"buttons:1": CONTENT},
            "templates": {CONTENT: {"body": "{{prompt}}", "buttons": [
                {"id": "{{id_1}}", "label": "{{title_1}}", "effect": "write"},
            ]}}}
