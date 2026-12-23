/** Interface handles and QA bridge receipts. The actor never supplies transport identifiers. */
import { createHash } from 'node:crypto';
import { assert, isObject } from './util.mjs';

export const replyInterfaces = Object.freeze(['text', 'buttons', 'voice']);
const verdicts = ['pass', 'fail', 'uncertain'];

function boundedText(value, limit) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= limit;
}

export function whatsappOptions(inbox, input, actorId, { voice }) {
  assert(
    inbox?.actorId === actorId && inbox.conversationId === input.conversationId &&
    Array.isArray(inbox.messages) && inbox.messages.length <= 20,
    'WhatsApp inbox receipt differs from the QA actor or conversation',
  );
  const options = [{ id: 'text', kind: 'text', label: 'Send a text message' }];
  if (voice === true)
    options.push({ id: 'voice', kind: 'voice', label: 'Send a voice note' });

  const seenMessages = new Set();
  for (const [index, message] of inbox.messages.entries()) {
    assert(
      boundedText(message?.id, 256) && !seenMessages.has(message.id) &&
      boundedText(message.text, 4000) &&
      (message.buttons === undefined ||
        (Array.isArray(message.buttons) && message.buttons.length <= 8)),
      'Invalid WhatsApp inbox message',
    );
    seenMessages.add(message.id);
    const quotedText = message.text.slice(0, 600);
    options.push({
      id: 'quote-' + (index + 1), kind: 'quote', label: 'Reply to a message',
      quotedText, replyToMessageId: message.id,
    });
    const seenButtons = new Set();
    for (const [position, button] of (message.buttons ?? []).entries()) {
      assert(
        boundedText(button?.id, 256) && !seenButtons.has(button.id) &&
        boundedText(button.label, 120) && ['read', 'write'].includes(button.effect),
        'Invalid WhatsApp inbox button',
      );
      seenButtons.add(button.id);
      if (button.effect === 'write' && input.step.effect !== 'write') continue;
      options.push({
        id: 'button-' + (index + 1) + '-' + (position + 1),
        kind: 'button', label: button.label, quotedText,
        replyToMessageId: message.id, choiceId: button.id, effect: button.effect,
      });
    }
  }
  return options;
}

export function publicInterface(option) {
  return {
    id: option.id, kind: option.kind, label: option.label,
    ...(option.quotedText && { quotedText: option.quotedText }),
    ...(option.effect && { effect: option.effect }),
  };
}

export function selectInterface(options, action) {
  const selected = options.find((option) => option.id === action.interfaceOptionId);
  assert(selected, 'Actor selected an interface that was not offered');
  assert(selected.kind !== 'button' || !action.message.trim(),
    'A button tap cannot include an additional text message');
  return selected;
}

// The judge selects a current passage or control. It never transcribes the
// source text. Tie handles to this presentation, without any provider IDs.
function visibleEvidence({ text, interface: surface }) {
  const kind = surface.kind;
  const buttons = surface.buttons ?? [];
  const key = createHash('sha256').update(JSON.stringify([kind, text, buttons])).digest('hex').slice(0, 8);
  const passages = [];
  // Keep exact punctuation and whitespace. Never cut a surrogate pair.
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + 160, text.length);
    if (end < text.length) {
      const space = text.lastIndexOf(' ', end - 1);
      if (space >= start + 100) end = space + 1;
      else if (text.charCodeAt(end) >= 0xdc00 && text.charCodeAt(end) <= 0xdfff) end--;
    }
    const value = text.slice(start, end);
    if (value.trim()) passages.push({ id: 'line-' + (passages.length + 1) + '-' + key, value });
    start = end;
  }
  const controls = buttons.map((value, index) => ({ id: 'control-' + (index + 1) + '-' + key, value }));
  return { kind, passages, controls };
}

// Keep the full transcripts and public adapter contract intact. Only the LLM
// view separates earlier messages from the exact pair under review.
export function interfaceReviewInput(payload) {
  const { actor, goal, effect, offered, chosen, available, productReply, conversationHistory, transcript } = payload;
  const action = transcript.at(-2);
  const reply = transcript.at(-1);
  assert(action?.role === 'user' && action.interface?.id === chosen?.id &&
    action.interface.kind === chosen.kind && offered.some(option => option.id === chosen.id) &&
    reply?.role === 'assistant' && reply.text === productReply.text &&
    reply.interface?.kind === productReply.interface?.kind &&
    JSON.stringify(reply.interface?.buttons) === JSON.stringify(productReply.interface?.buttons),
    'Interface review requires the current actor and product pair');

  // References share wording, never identities. Two deliveries with identical
  // previews keep distinct option IDs and separate positions in the history.
  const texts = {};
  const refs = new Map();
  const reference = text => {
    if (!refs.has(text)) {
      const key = 'p' + (refs.size + 1);
      refs.set(text, key);
      texts[key] = text;
    }
    return refs.get(text);
  };
  const prior = [...conversationHistory, ...transcript.slice(0, -2)];
  const history = prior.map(({ role, content, text, interface: surface }) => ({
    role, textRef: reference(content ?? text),
    ...(surface && { kind: surface.kind }),
    ...(surface?.buttons && { buttons: surface.buttons }),
    ...(surface?.quotedText && { quoteRef: reference(surface.quotedText) }),
  }));
  const actorOptions = offered.map(({ id, kind, label, effect, quotedText }) => ({
    id, kind, label, ...(effect && { effect }),
    ...(quotedText && { quoteRef: reference(quotedText) }),
  }));
  return {
    actor, goal, effect, priorContext: { history, texts }, actorOptions,
    currentAction: { optionId: chosen.id, ...(chosen.kind !== 'button' && { text: action.text }) },
    productCapabilities: available, currentReply: visibleEvidence(productReply),
  };
}

// The model must cite visible evidence on this pair. No model or message
// content belongs in a protocol error, even when the supplied quote is wrong.
export function groundedReview(raw, current) {
  const { kind, passages, controls } = visibleEvidence(current.productReply);
  assert(raw.product?.observedInterface === kind, 'Interface review cited a different reply format');
  const { observedEvidenceId: id, nextAction, preferredInterface } = raw.product;
  assert(nextAction === null || boundedText(nextAction, 600), 'Interface review must assess the next action');
  assert(preferredInterface !== 'buttons' || nextAction !== null,
    'Interface review recommends buttons without a next action');
  const visible = [...passages, ...controls];
  const selected = visible.find(entry => entry.id === id);
  assert(visible.length ? selected : id === null, 'Interface review requires a current evidence ID');
  const excerpt = selected?.value ?? null;
  assert(raw.product.observedExcerpt === undefined || raw.product.observedExcerpt === excerpt,
    'Interface review contains conflicting evidence');
  const result = { ...raw, product: { ...raw.product, observedExcerpt: excerpt } };
  checkReviewGrounding(result, current);
  return result;
}

function checkReviewGrounding(raw, { chosen, productReply }) {
  const text = productReply.text;
  const buttons = productReply.interface?.buttons ?? [];
  const excerpt = raw.product?.observedExcerpt;
  assert(raw.actor?.observedOptionId === chosen.id, 'Interface review cited a different actor option');
  if (!text?.trim() && !buttons.length) {
    assert(excerpt === null && raw.product?.verdict === 'uncertain',
      'No visible reply to assess, an abstention is required');
    return;
  }
  assert(boundedText(excerpt, 160) && (text?.includes(excerpt) || buttons.includes(excerpt)),
    'Interface review needs evidence from the current reply');
}

export function interfaceJudgment(raw, offered, available, current) {
  assert(
    isObject(raw?.actor) && isObject(raw?.product) &&
    [raw.actor, raw.product].every(item =>
      verdicts.includes(item.verdict) && boundedText(item.reason, 1600)) &&
    offered.some(option => option.id === raw.actor.preferredOptionId) &&
    available.includes(raw.product.preferredInterface),
    'Invalid interface judge verdict or unavailable recommendation',
  );
  // Programmatic oracles can keep their original contract. If they provide
  // observations, apply the same evidence checks as the built-in models.
  if (raw.product.observedEvidenceId !== undefined || raw.product.observedInterface !== undefined ||
      raw.product.nextAction !== undefined) {
    assert(current, 'Interface review requires the current pair');
    raw = groundedReview(raw, current);
  } else if (raw.actor.observedOptionId !== undefined || raw.product.observedExcerpt !== undefined) {
    assert(current, 'Interface review requires the current pair');
    checkReviewGrounding(raw, current);
  }
  return {
    actor: {
      verdict: raw.actor.verdict, reason: raw.actor.reason,
      ...(raw.actor.observedOptionId !== undefined && { observedOptionId: raw.actor.observedOptionId }),
      preferredOptionId: raw.actor.preferredOptionId,
      preferredOption: offered.find(option => option.id === raw.actor.preferredOptionId),
    },
    product: {
      verdict: raw.product.verdict, reason: raw.product.reason,
      ...(raw.product.observedEvidenceId !== undefined && {
        observedInterface: raw.product.observedInterface,
        observedEvidenceId: raw.product.observedEvidenceId,
        nextAction: raw.product.nextAction,
      }),
      ...(raw.product.observedExcerpt !== undefined && { observedExcerpt: raw.product.observedExcerpt }),
      preferredInterface: raw.product.preferredInterface,
    },
  };
}

export function whatsappReply(data, input, actorId, status, available) {
  const { delivered, presentation, text } = data ?? {};
  const option = input.interfaceOption;
  assert(
    data?.actorId === actorId && data.conversationId === input.conversationId &&
    delivered?.messageId === input.messageId && delivered.kind === option.kind &&
    delivered.replyToMessageId === option.replyToMessageId &&
    delivered.choiceId === option.choiceId &&
    (option.kind !== 'voice' || boundedText(delivered.audioId, 256)),
    'WhatsApp delivery receipt differs from the chosen action',
  );
  assert(
    available.includes(presentation?.kind) && boundedText(text, 4000),
    'Invalid WhatsApp reply presentation',
  );
  const buttons = presentation.buttons;
  assert(
    presentation.kind === 'buttons'
      ? Array.isArray(buttons) && buttons.length > 0 && buttons.length <= 8 &&
        buttons.every(label => boundedText(label, 120))
      : buttons === undefined,
    'Invalid WhatsApp reply controls',
  );
  return {
    text, status,
    interface: {
      kind: presentation.kind,
      ...(buttons && { buttons }),
    },
  };
}
