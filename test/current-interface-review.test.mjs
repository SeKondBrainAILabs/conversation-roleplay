import test from 'node:test';
import assert from 'node:assert/strict';
import { JsonChatModel, CoreAiModel } from '../src/index.mjs';
import { interfaceJudgment, interfaceReviewInput, publicInterface, whatsappOptions } from '../src/conversation-interfaces.mjs';

const preview = 'Move the lesson to Friday? Choose an option.';
const receipt = 'The Friday lesson is saved.';
const buttons = ['Confirm', 'Discard'];
const inbox = {
  actorId: 'owner', conversationId: 'qa',
  messages: [{
    id: 'private-delivery', text: preview,
    buttons: buttons.map((label, i) => ({ id: 'private-choice-' + i, effect: 'write', label })),
  }],
};

function review({ text = receipt, surface = { kind: 'text' }, tap = false } = {}) {
  const options = whatsappOptions(inbox, { conversationId: 'qa', step: { effect: 'write' } }, 'owner', {});
  const offered = options.map(publicInterface);
  const chosen = offered.find(option => option.kind === (tap ? 'button' : 'quote'));
  const productReply = { text, interface: surface };
  return {
    actor: { id: 'owner' }, goal: 'Accept the current time', effect: 'write',
    offered, chosen, available: ['text', 'buttons'], productReply,
    conversationHistory: [{ role: 'user', content: 'Can it be Friday?' }],
    transcript: [
      { role: 'assistant', text: preview, interface: { kind: 'buttons', buttons } },
      { role: 'user', text: tap ? chosen.label : 'Yes please', interface: chosen },
      { role: 'assistant', ...productReply },
    ],
  };
}

function verdict(payload, product = {}) {
  return {
    actor: {
      observedOptionId: payload.chosen.id, preferredOptionId: payload.chosen.id,
      reason: 'This responds to one exact proposal.', verdict: 'pass',
    },
    product: {
      preferredInterface: 'text',
      reason: 'This acknowledges the change with no further decision.', verdict: 'pass',
      ...product,
    },
  };
}

// Exercise the real request serializer, response parser and scorer without
// allowing any requests to a service, provider or model.
function evaluator(result, core = false) {
  const bodies = [];
  const fetchImpl = async (_url, request) => {
    const body = JSON.parse(request.body);
    bodies.push(body);
    const { kind, passages, controls } = JSON.parse(body.messages[1].content).currentReply;
    const response = structuredClone(result);
    response.product = { observedInterface: kind, nextAction: null, ...response.product };
    if (!Object.hasOwn(response.product, 'observedEvidenceId')) {
      response.product.observedEvidenceId = controls[0]?.id ?? passages[0]?.id ?? null;
    }
    return Response.json({ choices: [{ message: { content: JSON.stringify(response) } }] });
  };
  const config = { jsonMode: true, model: 'qa-model', url: 'https://qa.invalid' };
  const model = core ? new CoreAiModel(
    { ...config, baseUrl: config.url, appIdEnv: 'APP', appKeyEnv: 'KEY', serviceKeyEnv: 'SERVICE' },
    { identity: async () => ({ orgId: 'fixture', userId: 'owner' }) },
    { fetchImpl, env: { APP: 'lab', KEY: 'fixture', SERVICE: 'fixture' } },
  ) : new JsonChatModel(config, { fetchImpl });
  const assess = async payload => interfaceJudgment(
    await model.complete('interfaceJudge', payload), payload.offered, payload.available, payload,
  );
  return { bodies, assess };
}

for (const core of [false, true]) {
  test((core ? 'Core AI' : 'JSON') + ' isolates the current receipt from the earlier button preview', async () => {
    const input = review();
    const original = structuredClone(input);
    const { bodies, assess } = evaluator(verdict(input), core);
    const result = await assess(input);
    assert.deepEqual(input, original);
    assert.equal(result.actor.observedOptionId, input.chosen.id);
    assert.equal(result.product.observedExcerpt, receipt);
    assert.equal(result.product.verdict, 'pass');
    assert.equal(bodies.length, 1);
    const [{ messages, temperature, response_format }] = bodies;
    assert.equal(temperature, 0);
    assert.equal(response_format.type, 'json_object');
    assert.match(messages[0].content, /observedOptionId/);
    assert.match(messages[0].content, /observedEvidenceId/);
    assert.match(messages[0].content, /observedInterface/);
    assert.match(messages[0].content, /nextAction/);
    assert.equal(result.product.observedInterface, 'text');
    assert.equal(result.product.nextAction, null);
    const prompt = messages[1].content;
    for (const phrase of [preview, receipt, 'Yes please']) assert.equal(prompt.split(phrase).length, 2);
    assert.doesNotMatch(prompt, /private-choice|private-delivery/);
    const view = JSON.parse(prompt);
    assert.deepEqual(view.currentAction, { optionId: 'quote-1', text: 'Yes please' });
    assert.deepEqual(view.currentReply, {
      passages: [{ id: result.product.observedEvidenceId, value: receipt }],
      kind: 'text', controls: [],
    });
    assert.match(result.product.observedEvidenceId, /^line-1-[0-9a-f]{8}$/);
    assert.deepEqual(view.productCapabilities, ['text', 'buttons']);
    assert.deepEqual(view.priorContext.history[1].buttons, buttons);
    assert.equal(view.priorContext.history.length, 2);
    assert.equal(view.actorOptions.length, 4);
    for (const option of view.actorOptions.slice(1)) {
      assert.equal(view.priorContext.texts[option.quoteRef], preview);
    }
  });
}

test('current preview failures stay failed for absent or misleading controls', async () => {
  for (const surface of [{ kind: 'text' }, { kind: 'buttons', buttons: ['Delete lesson'] }]) {
    const input = review({ text: 'Tap Confirm to accept.', surface });
    const { bodies, assess } = evaluator(verdict(input, {
      nextAction: 'Confirm the proposed time or decline it.',
      preferredInterface: 'buttons', verdict: 'fail', reason: 'No matching Confirm action is visible.',
    }));
    const result = await assess(input);
    assert.equal(result.product.verdict, 'fail');
    const { currentReply } = JSON.parse(bodies[0].messages[1].content);
    assert.equal(currentReply.kind, surface.kind);
    assert.deepEqual(currentReply.controls.map(control => control.value), surface.buttons ?? []);
    assert.equal(result.product.observedExcerpt, surface.buttons?.[0] ?? input.productReply.text);
  }
});

test('a button tap is an option selection, never an extra authored message', async () => {
  const input = review({ tap: true });
  const { bodies, assess } = evaluator(verdict(input));
  await assess(input);
  assert.deepEqual(JSON.parse(bodies[0].messages[1].content).currentAction, { optionId: 'button-1-1' });
});

test('rejects old controls, old excerpts and wrong options without leaking diagnostic content or retrying', async () => {
  const input = review();
  const wrongActor = verdict(input);
  wrongActor.actor.observedOptionId = 'private-delivery';
  for (const raw of [
    wrongActor,
    ...[undefined, null, '', 'Confirm', preview, 'private-diagnostic'].map(observedEvidenceId =>
      verdict(input, { observedEvidenceId }),
    ),
    ...[null, '', 'Confirm', preview, 'private-diagnostic'].map(observedExcerpt =>
      verdict(input, { observedExcerpt }),
    ),
  ]) {
    const { bodies, assess } = evaluator(raw);
    await assert.rejects(assess(input), error => {
      assert.match(error.message, /^Interface review/);
      for (const secret of ['private-', preview, receipt, 'Confirm']) assert(!error.message.includes(secret));
      return true;
    });
    assert.equal(bodies.length, 1);
  }
});

test('no visible content permits an explicit abstention only', async () => {
  const input = review({ text: '', surface: { kind: 'voice' } });
  input.available.push('voice');
  for (const value of ['pass', 'fail', 'uncertain']) {
    const { assess } = evaluator(verdict(input, {
      observedEvidenceId: null, preferredInterface: 'voice', verdict: value, reason: 'No visible transcript.',
    }));
    if (value === 'uncertain') assert.equal((await assess(input)).product.verdict, 'uncertain');
    else await assert.rejects(assess(input), /abstention is required/);
  }
});

test('the current pair must include the actual delivered controls before inference', async () => {
  const input = review();
  input.transcript.at(-1).interface = { kind: 'buttons', buttons: ['private-wrong-control'] };
  const { bodies, assess } = evaluator(verdict(input));
  await assert.rejects(assess(input), /^Error: Interface review requires the current actor and product pair$/);
  assert.equal(bodies.length, 0);
});

test('distinct deliveries keep distinct handles even with identical previews', async () => {
  const input = review();
  input.offered.push({ ...input.chosen, id: 'quote-2' });
  input.chosen = input.offered.at(-1);
  input.transcript.at(-2).interface = input.chosen;
  const { bodies, assess } = evaluator(verdict(input));
  await assess(input);
  const view = JSON.parse(bodies[0].messages[1].content);
  const quotes = view.actorOptions.filter(option => option.kind === 'quote');
  assert.deepEqual(quotes.map(option => option.id), ['quote-1', 'quote-2']);
  assert.equal(quotes[0].quoteRef, quotes[1].quoteRef);
  assert.equal(view.currentAction.optionId, 'quote-2');
});

test('programmatic oracles cannot attach unrelated observations to an earlier verdict', () => {
  const input = review();
  const raw = verdict(input, { observedExcerpt: 'private-diagnostic' });
  assert.throws(() => interfaceJudgment(raw, input.offered, input.available, input),
    /^Error: Interface review needs evidence from the current reply$/);
  delete raw.actor.observedOptionId;
  delete raw.product.observedExcerpt;
  assert.equal(interfaceJudgment(raw, input.offered, input.available, input).product.verdict, 'pass');
});

test('the runner retains exact punctuation and rejects a paraphrase attached to a correct ID', async () => {
  const text = 'Move only Tuesday’s session? I’ll wait for confirmation.';
  const input = review({ text });
  const plain = text.replaceAll('’', "'");
  const accepted = await evaluator(verdict(input, { reason: plain })).assess(input);
  assert.equal(accepted.product.observedExcerpt, text);
  assert.notEqual(accepted.product.observedExcerpt, plain);
  const altered = evaluator(verdict(input, { observedExcerpt: plain }));
  await assert.rejects(altered.assess(input), /contains conflicting evidence/);
  assert.equal(altered.bodies.length, 1);
});

test('a prior passage or control cannot bind to the same position on a revised card', async () => {
  const surface = { kind: 'buttons', buttons };
  const previous = review({ text: 'Confirm the 3 pm session?', surface });
  const revised = review({ text: 'Confirm the 4 pm session?', surface });
  const { controls, passages } = interfaceReviewInput(previous).currentReply;
  for (const { id } of [controls[0], passages[0]]) {
    const stale = evaluator(verdict(revised, { observedEvidenceId: id }));
    await assert.rejects(stale.assess(revised), /requires a current evidence ID/);
    assert.equal(stale.bodies.length, 1);
  }
});

test('multi-part evidence preserves Unicode and the selected passage exactly at the bound', async () => {
  const text = 'a'.repeat(159) + '🎾' + 'B'.repeat(75) + '  C\n' + 'D'.repeat(150) + ' 💬';
  const input = review({ text });
  const { passages } = interfaceReviewInput(input).currentReply;
  assert(passages.length > 1);
  assert.equal(passages.map(p => p.value).join(''), text);
  for (const { value } of passages) assert(value.length <= 160 && value.isWellFormed());
  const chosen = passages[1];
  const result = await evaluator(verdict(input, { observedEvidenceId: chosen.id })).assess(input);
  assert.equal(result.product.observedExcerpt, chosen.value);
});

test('a receipt cannot inherit the previous controls or recommend another tap with no next action', async () => {
  const input = review({ tap: true });
  for (const fields of [
    { observedInterface: 'buttons' },
    { observedInterface: undefined },
    { nextAction: '' },
    { nextAction: undefined },
    { nextAction: null, preferredInterface: 'buttons' },
  ]) {
    const { assess, bodies } = evaluator(verdict(input, fields));
    await assert.rejects(assess(input), /^Error: Interface review/);
    assert.equal(bodies.length, 1);
  }
});

test('a reply can acknowledge one change and still offer a genuinely new decision', async () => {
  const input = review({
    tap: true, text: 'The Friday lesson is saved. Would you like a reminder?',
    surface: { kind: 'buttons', buttons: ['Set reminder', 'No thanks'] },
  });
  const nextAction = 'Choose whether to set a reminder for the saved lesson.';
  const { assess } = evaluator(verdict(input, {
    nextAction, preferredInterface: 'buttons', reason: 'The buttons offer the optional reminder.',
  }));
  const result = await assess(input);
  assert.equal(result.product.nextAction, nextAction);
  assert.equal(result.product.observedInterface, 'buttons');
  assert.equal(result.product.observedExcerpt, 'Set reminder');
  assert.equal(result.product.verdict, 'pass');
});
