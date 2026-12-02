"""Kora's presentation subagent: no tools, writes, or authority to invent choices."""
from __future__ import annotations

import asyncio
from dataclasses import dataclass
from typing import Awaitable, Callable, Literal

Format = Literal["text", "clarify", "confirmation_card", "choice_list", "voice"]


@dataclass(frozen=True)
class Choice:
    id: str
    label: str


@dataclass(frozen=True)
class ReplyBrief:
    # All text and action IDs are authored/grounded by the parent Kora agent.
    text: str
    question: str | None = None
    proposal: str | None = None
    choices: tuple[Choice, ...] = ()
    scope: Literal["answer", "collect", "select", "confirm", "receipt"] = "answer"
    spoken_requested: bool = False
    current_action: bool = False


@dataclass(frozen=True)
class Capabilities:
    confirmation_card: bool = False
    choice_list: bool = False
    voice: bool = False


@dataclass(frozen=True)
class Presentation:
    format: Format
    text: str
    choices: tuple[Choice, ...] = ()


class KoraUX:
    """Child of the primary conversational agent, not its product-effect judge.

    The optional model sees only redacted presentation facts and allowed formats.
    It returns an enum, never prose, action IDs, payloads, or tool calls.
    """

    def __init__(self, decide: Callable[[dict], Awaitable[dict]] | None = None):
        self.decide = decide

    async def present(self, brief: ReplyBrief, channel: Capabilities) -> Presentation:
        if not brief.text.strip():
            raise ValueError("parent agent must supply a grounded reply")
        if brief.question is not None:
            if not brief.question.strip():
                raise ValueError("clarification must be authored by the parent agent")
            return Presentation("clarify", brief.question)
        if brief.scope == "collect":
            # A collecting reply cannot show a confirm card while data is missing.
            return Presentation("clarify", brief.text)
        allowed: dict[Format, Presentation] = {"text": Presentation("text", brief.text)}
        choice_set_valid = (
            1 <= len(brief.choices) <= 10 and
            len({c.id for c in brief.choices}) == len(brief.choices) and
            all(c.id.strip() and c.label.strip() and len(c.id) <= 200 and len(c.label) <= 24
                for c in brief.choices)
        )
        if brief.proposal and brief.proposal.strip() and brief.current_action and choice_set_valid:
            if brief.scope == "confirm" and channel.confirmation_card and len(brief.choices) <= 3 and all(
                len(c.label) <= 20 for c in brief.choices
            ):
                allowed["confirmation_card"] = Presentation("confirmation_card", brief.proposal, brief.choices)
            if brief.scope == "select" and channel.choice_list and len(brief.choices) >= 2:
                allowed["choice_list"] = Presentation("choice_list", brief.proposal, brief.choices)
        if brief.scope == "answer" and brief.spoken_requested and channel.voice:
            allowed["voice"] = Presentation("voice", brief.text)
        default = next(reversed(allowed))
        if not self.decide or len(allowed) == 1:
            return allowed[default]
        try:
            async with asyncio.timeout(2):
                choice = await self.decide({"scope": brief.scope, "allowedFormats": list(allowed),
                                            "optionCount": len(brief.choices),
                                            "spokenRequested": brief.spoken_requested})
        except Exception:
            return allowed[default]
        if isinstance(choice, dict) and set(choice) == {"format"} and isinstance(choice["format"], str):
            return allowed.get(choice["format"], allowed[default])
        return allowed[default]
