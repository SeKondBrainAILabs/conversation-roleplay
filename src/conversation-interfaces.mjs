/** Interface handles and QA bridge receipts. The actor never supplies transport identifiers. */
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

export function interfaceJudgment(raw, offered, available) {
  assert(
    isObject(raw?.actor) && isObject(raw?.product) &&
    [raw.actor, raw.product].every(item =>
      verdicts.includes(item.verdict) && boundedText(item.reason, 1600)) &&
    offered.some(option => option.id === raw.actor.preferredOptionId) &&
    available.includes(raw.product.preferredInterface),
    'Invalid interface judge verdict or unavailable recommendation',
  );
  return {
    actor: {
      verdict: raw.actor.verdict, reason: raw.actor.reason,
      preferredOptionId: raw.actor.preferredOptionId,
      preferredOption: offered.find(option => option.id === raw.actor.preferredOptionId),
    },
    product: {
      verdict: raw.product.verdict, reason: raw.product.reason,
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
