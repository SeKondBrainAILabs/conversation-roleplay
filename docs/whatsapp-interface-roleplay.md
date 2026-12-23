# WhatsApp interface roleplay

Review the scenario goals and the API evidence required for each result. The planner drafts variations from the brief. The actor chooses how to respond to what it actually sees. A separate interface judgment evaluates the actor's choice and the product's reply. The usual conversation judge and API observer still determine whether the requested outcome happened.

For a correction like “fri after 5, not at 5”, a quoted reply can keep the correction with the right offer. A tap can confirm a clear, current proposal. If the date is missing, the product can ask a short question before showing a confirmation. The judge may prefer another interface and still pass a suitable choice.

## How the interface judge reads a turn

The built-in JSON and Core AI judges evaluate the actor's `currentAction` and the product's `currentReply` separately. Prior messages and quoted text are available through `priorContext`. Each option keeps its own handle, even when two previews have identical wording. The actor can choose only from `actorOptions`. Configure `replyInterfaces` to match the formats the QA bridge can actually deliver. The judge sees those formats as `productCapabilities` and checks the labels delivered in `currentReply.controls`.

Each built-in judge must echo the selected `actor.observedOptionId` and explain its product verdict by selecting one `product.observedEvidenceId` from the current passages or controls. The runner resolves that handle to `product.observedExcerpt`, preserving an exact passage of up to 160 characters or a complete button label. This keeps punctuation intact even if a model paraphrases its explanation. The judge records `product.observedInterface` and assesses `product.nextAction` after the actor has acted. A button recommendation must identify a concrete next action. A completed action may need only a text receipt. A preview asking for a tap needs matching controls. If the evaluator has neither visible text nor controls, it must return a null evidence ID and an uncertain product verdict. The bridge's own delivery and presentation checks still apply. Invalid evidence leaves the step unverified and never causes a second send.

## QA target

The existing PiggyBank target sends web text. Use the opt-in `piggybank-whatsapp` target with a reviewed, contact-free WhatsApp QA bridge and isolated QA identities. Each conversational step requires an independent verifier. For read steps, use an unchanged-state check on the resources at risk. For write steps, verify the exact affected identity and effect, including duplicates and unrelated state. Fixtures and write permissions remain operator-controlled.

Add this configuration to a QA target alongside its authenticated `identity`, `bindings`, and `verifiers`:

```json
{
  "type": "piggybank-whatsapp",
  "qaOnly": true,
  "baseUrl": "http://127.0.0.1:4322",
  "whatsapp": {
    "inboxPath": "/qa/whatsapp/inbox?conversationId={conversationId}&runId={runId}",
    "turnPath": "/qa/whatsapp/turn",
    "voice": false,
    "replyInterfaces": ["text", "buttons"]
  }
}
```

The adapter uses the bound actor's credentials. The bridge must enforce the QA actor, run scope, conversation and current controls independently on every request. It should route outbound effects to a test sink and verify inbound delivery through the channel under test. The runner does not send provider messages directly.

## Bridge contract

- Inbox GET returns `{actorId, conversationId, messages: [{id, text, buttons?: [{id, label, effect: "read"|"write"}]}]}`. Return up to 20 messages visible to this actor, with only current controls. A write button is hidden during a read step. The model sees turn-local handles and their visible context.
- Turn POST receives `{runId, conversationId, messageId, actorId, effect, action}`. The adapter resolves the selected handle to one of `{kind:"text", text}`, `{kind:"quote", text, replyToMessageId}`, `{kind:"button", replyToMessageId, choiceId}` or `{kind:"voice", text}`. The bridge uses the idempotency key in `messageId` and rechecks control scope and freshness before dispatch.
- Return `{actorId, conversationId, text, delivered, presentation}`. `delivered` confirms the sent `messageId` and action `kind` and echoes any quote or choice IDs. A voice turn also requires an `audioId` from an actual QA audio delivery. Enable voice only after the bridge can produce and route a real QA audio attachment from the supplied text. `presentation` is `{kind:"text"}`, `{kind:"buttons", buttons:["label"]}` or `{kind:"voice"}` and reflects what the QA recipient saw. A missing or wrong delivery receipt quarantines the turn.
- Use the native API observer for business effects. A delivery receipt proves that the bridge accepted a turn and returned a presentation. It does not prove that a teacher was contacted, a booking moved, or feedback arrived in a child's account.

The runner stores the selected interface, product presentation and both interface verdicts per turn. A failed interface judgment fails the step. An uncertain or invalid judgment leaves it unverified. Interface preferences do not enqueue HAI capability repairs. This adds one judge call per delivered WhatsApp turn to the campaign's existing model budget. An invalid actor choice can get one additional format-only model call before dispatch; it never retries a target turn.

The repository's integration test uses an isolated loopback bridge. A full product campaign needs a deployed QA bridge implementing this contract before launch.

For the real UCG ingress/worker fixture and production adoption boundary, see [the contact-free UCG bridge](../qa/ucg/README.md).
