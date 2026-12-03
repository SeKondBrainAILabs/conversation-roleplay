# Contact-free WhatsApp bridge to UCG

This lab-only bridge accepts the [roleplay WhatsApp adapter contract](../../docs/whatsapp-interface-roleplay.md). It wraps a dedicated UCG instance. There is no new production UCG route, real phone, Twilio credential, model call, or production database involved in the included smoke test.

## Run the actual transport smoke

Use a detached Core checkout that has the consumer-sidecar entrypoint and worker, plus Python 3.12 and its locked runtime dependencies in `.venv`. The initial qualified target is the `SDDMiniHands` tree at `3d00b13edded5db4c62f843aeb7a7b24c17ec7ed`; do not assume another Core tree has the same sidecar interfaces. Install with `poetry install --no-root --only main` in that checkout, using the project-local venv. Preload `postgres:15.17` in the local Docker engine. Then run from the roleplay repository:

```bash
qa/ucg/smoke.sh /absolute/path/to/detached/core-backend
```

The script binds the newly created database and bridge to random loopback ports and runs the real migrations before accepting any traffic. It retains a private evidence directory and stops only its assigned server process and ID/label/image-matched Postgres container. It does not open a public port, attach to an existing DB, or fetch images. No refresh or replay of an uncertain turn is supported; use a fresh owned world after inspecting the evidence. The synthetic lesson profile's state is a transport oracle, not Piggy or Basanti business data.

## Flow and safety

1. Roleplay presents the actor's token to `/qa/whatsapp/me`, then gets an inbox scoped to the run ID, actor, and conversation ID. Each bridge instance handles one campaign; one physical synthetic address is bound to one logical conversation during that campaign. Allocate distinct actors/addresses for independent conversations and worlds. The bridge serializes native dispatch; the runner may still plan and judge in parallel.
2. The bridge resolves descriptions of a visible quote or current button and signs a Twilio-shaped envelope using a fresh process-local test secret. It sends it via ASGI to the normal UCG webhook, not directly to a product callback. The UCG worker processes the normal jobs and outbox.
3. The normal Twilio adapter renders its provider request. A terminal test transport records it without a network path to Twilio. Only the fixture business address and scoped actors in the same world are permitted. Captured output is admitted to the inbox only after independent UCG database readback matches the provider SID; interactive controls must match the actual persisted choices and synthetic content template rendition. No card is synthesized from text. The initial bridge supports text, quotes and button taps. Voice, external media and arbitrary provider templates are refused.
4. The request receipt requires the matching processed inbound row, including quote/choice fields. The bridge rejects used buttons, cross-actor quotes, swapped runs, and duplicate attempts. An unrelated WhatsApp message does not retire a card in another topic. A product profile can supply a bounded, read-only `validate_choice(actor, outbound_sid, choice_id)` to check product expiration or supersession; the native action handler must still enforce it at commit. Post-dispatch uncertainty quarantines the fixture and never triggers a resend. Judge interface suitability separately from the native product effect. Transport evidence alone is not a booking, outreach, or feedback pass.

## Hook up a real isolated product

Pass a reviewed absolute Python profile to `runtime.py` as in the smoke launcher. The profile's `bind(actors, session_factory)` returns an `agent`, synthetic `identity`, optional `wire_consumer(worker, core_app)`, synthetic provider `templates` and `provisioned_content`, and named GET-only product `observers`. Keep the native notification/ConsumerBridge path active for the product and restrict all peers to explicit loopback ports in the same isolated fixture namespace. Never put a production proxy, database, secrets, or actor bindings on those ports. The process also denies non-allowlisted socket egress and does not inherit application environment credentials. A separately launched product must have its own no-provider-send and QA database guards, since the bridge cannot constrain network traffic from another process.

Use native readbacks in those observers for verified teacher availability, exact lesson changes and child feedback/delivery. The sample sport profile deliberately does not implement those product journeys. The roleplay target should use `/qa/whatsapp/me`, `/qa/whatsapp/inbox?runId={runId}&conversationId={conversationId}`, `/qa/whatsapp/turn` and the product-specific GET observer. Omit voice until real isolated audio delivery is implemented.

## Kora UX subagent

[Presentation policy](../../integrations/kora/ux.py) lives under the primary conversational agent; it is not a UCG rule and not the independent QA judge. Kora supplies an already-grounded reply brief, current action IDs, unresolved questions, and channel capabilities. The bounded subagent selects a presentation (text, clarification, card, list, or supported requested voice); a model may choose among eligible formats but cannot invent actions, write data, or confirm on behalf of the user. The transport consumes the resulting ordinary Core reply blocks. The smoke's synthetic agent uses this contract. Production Kora/Piggy/Basanti still need native integration and qualification.
