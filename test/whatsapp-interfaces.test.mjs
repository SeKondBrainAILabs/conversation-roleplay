import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { CampaignRun, JsonChatModel, createAdapter, validateGeneratedCampaign } from '../src/index.mjs';

const parent = {
  id: 'parent', name: 'QA Parent', description: 'Parent in the isolated fixture',
  persona: { style: 'Short natural replies' },
};
const proposal = 'SM-private-proposal';
const choice = 'private-provider-choice';
const quoted = 'Tuesday music did not take place. Which makeup time works?';
const verification = {
  read: { path: '/state', assertions: [{ path: 'booked', op: 'unchanged' }] },
  write: { path: '/state', assertions: [{ path: 'booked', op: 'eq', expected: true }] },
};
const baseStep = { id: 'ask', actorId: 'parent', goal: 'Review the makeup lesson', verifierId: 'read', maxTurns: 1 };

function campaign(steps) {
  return {
    version: 1, name: 'QA interfaces', target: 'piggybank',
    roles: [parent], scenarios: [{ id: 'lesson', title: 'Makeup lesson', worldId: 'family', steps }],
  };
}

async function fixture(t, options = {}) {
  const turns = [];
  let booked = false;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const reply = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.headers.authorization !== 'Bearer qa-fixture') return reply(401, {});
    if (url.pathname === '/me') return reply(200, { userId: 'qa-parent' });
    if (url.pathname === '/state') return reply(200, { booked });
    if (url.pathname === '/inbox') return reply(200, {
      actorId: options.inboxActor ?? 'qa-parent',
      conversationId: url.searchParams.get('conversationId'),
      messages: [{ id: proposal, text: quoted, buttons: [{ id: choice, label: 'Confirm Friday', effect: 'write' }] }],
    });
    assert.equal(url.pathname, '/turn');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks).toString());
    turns.push(input);
    if (input.action.kind === 'button' && !options.skipWrite) booked = true;
    if (options.quoteConfirm && input.effect === 'write' &&
      input.action.kind === 'quote' && input.action.replyToMessageId === proposal &&
      input.action.text === 'yes, confirm friday at 5:30') booked = true;
    return reply(200, {
      actorId: input.actorId,
      conversationId: input.conversationId,
      delivered: {
        messageId: input.messageId,
        kind: input.action.kind,
        replyToMessageId: input.action.replyToMessageId,
        choiceId: input.action.choiceId,
        ...(input.action.kind === 'voice' && !options.dropAudio && { audioId: 'actual-fixture-audio-id' }),
      },
      presentation: input.action.kind === 'quote'
        ? { kind: 'buttons', buttons: ['Confirm Friday'] }
        : { kind: 'text' },
      text: booked ? 'Friday is booked.' : 'Friday at 5:30 works.',
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const adapter = createAdapter({
    type: 'piggybank-whatsapp', qaOnly: true,
    baseUrl: 'http://127.0.0.1:' + server.address().port,
    identity: { path: '/me', assertions: [{ path: 'userId', op: 'eq', expected: '$actor.userId' }] },
    bindings: { family: { parent: { qa: true, context: { userId: 'qa-parent', familyId: 'qa-family' },
      headersEnv: { Authorization: 'ACTOR_AUTH' } } } },
    verifiers: verification,
    whatsapp: { inboxPath: '/inbox?conversationId={conversationId}', turnPath: '/turn', voice: true },
  }, { env: { ACTOR_AUTH: 'Bearer qa-fixture' } });
  return { adapter, turns };
}

function models(actions, options = {}) {
  let index = 0;
  const seen = [];
  return {
    seen,
    actorModel: {
      async complete(purpose, payload) {
        assert.equal(purpose, 'actor');
        seen.push(payload);
        return { done: false, ...actions[index++] };
      },
    },
    judgeModel: {
      async complete(purpose, payload) {
        seen.push(payload);
        if (purpose === 'judge') return {
          verdict: options.semanticVerdict ?? 'pass', goalComplete: !options.semanticVerdict,
          category: options.semanticVerdict ? 'missing_capability' : 'none', reason: 'Semantic test oracle', evidence: [],
        };
        assert.equal(purpose, 'interfaceJudge');
        return {
          actor: { verdict: options.actorVerdict ?? 'pass', preferredOptionId: payload.chosen.id, reason: 'Actor choice evaluated' },
          product: { verdict: options.productVerdict ?? 'pass', preferredInterface: options.preferredInterface ?? 'text', reason: 'Reply presentation evaluated' },
        };
      },
    },
  };
}

test('actor chooses a visible quote and button, with separate persistent interface and effect judgments', async (t) => {
  const bridge = await fixture(t);
  const model = models([
    { interfaceOptionId: 'quote-1', message: 'fri after 5?' },
    { interfaceOptionId: 'button-1-1', message: '' },
  ]);
  const result = await new CampaignRun(campaign([
    baseStep, { ...baseStep, id: 'confirm', goal: 'Confirm the Friday lesson', effect: 'write', verifierId: 'write', dependsOn: ['ask'] },
  ]), { adapter: bridge.adapter, ...model }).start();
  assert.deepEqual(bridge.turns.map(turn => turn.action), [
    { kind: 'quote', text: 'fri after 5?', replyToMessageId: proposal },
    { kind: 'button', replyToMessageId: proposal, choiceId: choice },
  ]);
  assert.equal(bridge.turns[0].conversationId, bridge.turns[1].conversationId);
  assert.equal(result.qualified, true);
  assert.equal(result.modelCalls, 6);
  assert.equal(model.seen[0].openingTurnRequired, true);
  assert.equal(model.seen[3].openingTurnRequired, true);
  assert.equal(result.steps[0].transcript[0].interface.kind, 'quote');
  assert.equal(result.steps[0].transcript[1].interface.kind, 'buttons');
  assert.equal(result.steps[1].transcript[0].text, 'Confirm Friday');
  assert.equal(result.steps[1].transcript[1].interfaceJudgment.actor.verdict, 'pass');
  assert.equal(result.steps[1].verification.status, 'passed');
  assert.ok(!JSON.stringify(model.seen).includes(proposal));
  assert.ok(!JSON.stringify(model.seen).includes(choice));
  assert.ok(!JSON.stringify(result).includes(choice));
});

test('a read step cannot select a write button and no target turn is sent', async (t) => {
  const bridge = await fixture(t);
  const action = { interfaceOptionId: 'button-1-1', message: '' };
  const model = models([action, action]);
  const result = await new CampaignRun(campaign([baseStep]), { adapter: bridge.adapter, ...model }).start();
  assert.equal(bridge.turns.length, 0);
  assert.equal(result.steps[0].status, 'failed');
  assert.match(result.steps[0].error, /not offered/);
  assert.ok(!model.seen[0].interfaces.some(option => option.kind === 'button'));
});

test('wrong-actor inbox fails before the actor or product can act', async (t) => {
  const bridge = await fixture(t, { inboxActor: 'somebody-else' });
  const model = models([]);
  const result = await new CampaignRun(campaign([baseStep]), { adapter: bridge.adapter, ...model }).start();
  assert.equal(bridge.turns.length, 0);
  assert.equal(model.seen.length, 0);
  assert.match(result.steps[0].error, /QA actor or conversation/);
});

test('voice requires a bridge audio receipt and missing receipt quarantines the send', async (t) => {
  for (const dropAudio of [false, true]) {
    const bridge = await fixture(t, { dropAudio });
    const model = models([{ interfaceOptionId: 'voice', message: 'what did coach say?' }]);
    const result = await new CampaignRun(campaign([baseStep]), { adapter: bridge.adapter, ...model }).start();
    assert.deepEqual(bridge.turns[0].action, { kind: 'voice', text: 'what did coach say?' });
    assert.equal(bridge.turns.length, 1);
    assert.equal(result.steps[0].status, dropAudio ? 'outcome_unknown' : 'passed');
  }
});

test('interface failure is separate from API proof and an invented judge option is unverified', async (t) => {
  for (const [judge, status] of [
    [{ actorVerdict: 'fail' }, 'failed'],
    [{ productVerdict: 'fail' }, 'failed'],
    [{ productVerdict: 'uncertain' }, 'unverified'],
    [{ preferredInterface: 'unsupported' }, 'unverified'],
  ]) {
    const bridge = await fixture(t);
    const model = models([{ interfaceOptionId: 'text', message: 'Any news?' }], judge);
    const result = await new CampaignRun(campaign([baseStep]), { adapter: bridge.adapter, ...model }).start();
    assert.equal(result.qualified, false);
    assert.equal(result.steps[0].status, status);
    assert.equal(result.steps[0].verification.status, 'passed');
    assert.equal(result.steps[0].judgment.verdict, 'pass');
    if (judge.preferredInterface)
      assert.equal(result.steps[0].errorSource, 'interface_evaluator');
  }
});

test('interface approval cannot establish a missing write effect', async (t) => {
  const bridge = await fixture(t, { skipWrite: true });
  const model = models([{ interfaceOptionId: 'button-1-1', message: '' }]);
  const result = await new CampaignRun(campaign([{ ...baseStep, effect: 'write', verifierId: 'write' }]),
    { adapter: bridge.adapter, ...model }).start();
  assert.equal(result.qualified, false);
  assert.equal(result.steps[0].status, 'failed');
  assert.equal(result.steps[0].verification.status, 'failed');
  assert.equal(result.steps[0].transcript[1].interfaceJudgment.product.verdict, 'pass');
});

test('planner returns scenarios while the operator owns the envelope and single instructions remain verified', () => {
  const scenarios = campaign([
    { ...baseStep, instructions: [] },
    { ...baseStep, id: 'focus', instructions: [{ id: 'practice', text: 'Ask what to practise', effect: 'read' }] },
  ]).scenarios;
  const settings = { target: 'piggybank', name: 'Reviewed name', roles: [parent],
    worlds: [{ id: 'family', actorIds: ['parent'] }], verifierIds: ['read'] };
  const result = validateGeneratedCampaign({ scenarios, name: 'Model name', maxModelCalls: 4999 }, settings);
  assert.equal(result.target, 'piggybank');
  assert.equal(result.name, 'Reviewed name');
  assert.equal(result.maxModelCalls, 250);
  assert.deepEqual(result.roles, [parent]);
  assert.equal(result.scenarios[0].steps[0].instructions, undefined);
  assert.equal(result.scenarios[0].steps[1].instructions.length, 1);
  assert.throws(() => validateGeneratedCampaign({ scenarios, target: 'foreign' }, settings), /changed the target/);
  assert.throws(() => validateGeneratedCampaign({ scenarios, roles: [] }, settings), /changed the supplied roles/);
});

test('a visible inbox proposal does not count as an interaction in a new step', async (t) => {
  const bridge = await fixture(t);
  const action = { done: true, message: '', reason: 'The inbox already shows the slot' };
  const model = models([action, action]);
  const result = await new CampaignRun(campaign([baseStep]), { adapter: bridge.adapter, ...model }).start();
  assert.equal(model.seen[0].openingTurnRequired, true);
  assert.equal(bridge.turns.length, 0);
  assert.equal(result.modelCalls, 2);
  assert.match(model.seen[1].actorFormatError, /before interacting/);
  assert.equal(result.steps[0].status, 'failed');
  assert.match(result.steps[0].error, /before interacting/);
});

test('a malformed choice gets one model-only correction before any target dispatch', async (t) => {
  const bridge = await fixture(t);
  const model = models([
    { interfaceOptionId: 'quote', message: 'fri after 5?' },
    { interfaceOptionId: 'quote-1', message: 'fri after 5?' },
  ]);
  const result = await new CampaignRun(campaign([baseStep]), { adapter: bridge.adapter, ...model }).start();
  assert.equal(result.qualified, true);
  assert.equal(result.modelCalls, 4);
  assert.match(model.seen[1].actorFormatError, /not offered/);
  assert.deepEqual(model.seen[1].interfaces, model.seen[0].interfaces);
  assert.equal(bridge.turns.length, 1);
  assert.deepEqual(bridge.turns[0].action, { kind: 'quote', text: 'fri after 5?', replyToMessageId: proposal });
});

test('an unsuitable actor interaction cannot trigger HAI capability repair', async (t) => {
  const bridge = await fixture(t);
  const model = models([{ interfaceOptionId: 'text', message: 'unrelated' }],
    { semanticVerdict: 'fail', actorVerdict: 'fail' });
  let repairs = 0;
  const result = await new CampaignRun(campaign([{ ...baseStep, repairContractId: 'lesson' }]),
    { adapter: bridge.adapter, ...model, repairAdapter: { async repair() { repairs++; } } }).start();
  assert.equal(result.steps[0].status, 'failed');
  assert.equal(result.steps[0].judgment.category, 'missing_capability');
  assert.equal(result.steps[0].transcript[1].interfaceJudgment.actor.verdict, 'fail');
  assert.equal(repairs, 0);
});

test('a natural quoted confirmation remains an offered option alongside a button', async (t) => {
  const bridge = await fixture(t, { quoteConfirm: true });
  const model = models([{ interfaceOptionId: 'quote-1', message: 'yes, confirm friday at 5:30' }]);
  const scenario = campaign([{ ...baseStep, goal: 'Confirm the Friday lesson', effect: 'write', verifierId: 'write' }]);
  const result = await new CampaignRun(scenario, { adapter: bridge.adapter, ...model }).start();
  assert.ok(model.seen[0].interfaces.some(option => option.kind === 'button'));
  assert.equal(bridge.turns.length, 1);
  assert.deepEqual(bridge.turns[0].action, { kind: 'quote', text: 'yes, confirm friday at 5:30', replyToMessageId: proposal });
  assert.equal(result.steps[0].verification.status, 'passed');
  assert.equal(result.qualified, true);
});

test('opening turns offer only sends, even when a previous step has a completed conversation', async () => {
  const model = new JsonChatModel({ url: 'http://model.test', model: 'fixture' });
  for (const interfaces of [undefined, [{ id: 'text', kind: 'text' }]]) {
    const payload = {
      conversationHistory: [{ role: 'assistant', text: 'A previous proposal is ready.' }],
      transcript: [],
      step: { instructions: [{ id: 'one', text: 'private fixture instruction' }] },
      ...(interfaces && { interfaces, openingTurnRequired: true }),
    };
    const { body } = await model.transport('actor', payload);
    const system = body.messages[0].content;
    assert.match(system, /SEND only/);
    assert.match(system, /"done":false/);
    assert.doesNotMatch(system, /"done":true|done:true|private fixture instruction/);
    assert.match(system, /"instructionIds":\["one"\]/);
    assert.equal(system.includes('interfaceOptionId'), !!interfaces);
    assert.doesNotMatch(system, /quote-|button-|Friday at 5:30/);
    assert.deepEqual(JSON.parse(body.messages[1].content), payload);
  }
});

test('only a reply to this step unlocks a separate finish shape with no send or selection', async () => {
  const model = new JsonChatModel({ url: 'http://model.test', model: 'fixture' });
  const payload = {
    transcript: [{ role: 'user', text: 'Can you check?' }],
    interfaces: [{ kind: 'text', id: 'text' }, { kind: 'voice', id: 'voice' },
      { kind: 'quote', id: 'quote-2', quotedText: 'private inbox' },
      { kind: 'button', id: 'button-2-1', label: 'private action' }],
  };
  const prompt = async () => (await model.transport('actor', payload)).body.messages[0].content;
  assert.doesNotMatch(await prompt(), /"done":true/);
  payload.transcript.push({ role: 'assistant', text: 'A reply' });
  const system = await prompt();
  assert.doesNotMatch(system, /private inbox|private action/);
  for (const { id } of payload.interfaces) assert.ok(system.includes(JSON.stringify(id)));
  const shapes = system.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line));
  const finish = shapes.filter(shape => shape.done);
  assert.equal(finish.length, 1);
  assert.equal(finish[0].message, '');
  assert.equal(Object.hasOwn(finish[0], 'interfaceOptionId'), false);
  assert.ok(shapes.some(shape => !shape.done && shape.interfaceOptionId && shape.message));
  assert.ok(shapes.some(shape => !shape.done && shape.interfaceOptionId && shape.message === ''));
});

test('a quoted final reply gets one format correction and one verified send, never an implicit finish', async (t) => {
  const bridge = await fixture(t, { quoteConfirm: true });
  const requests = [];
  const actorModel = new JsonChatModel({ url: 'http://model.test', model: 'fixture' }, {
    fetchImpl: async (_url, options) => {
      const { messages } = JSON.parse(options.body);
      requests.push(messages);
      const action = { done: requests.length === 1, message: 'yes, confirm friday at 5:30',
        interfaceOptionId: 'quote-1', reason: 'Accept the current proposal' };
      return Response.json({ choices: [{ message: { content: JSON.stringify(action) } }] });
    },
  });
  const result = await new CampaignRun(campaign([
    { ...baseStep, goal: 'Confirm the offered lesson', effect: 'write', verifierId: 'write' },
  ]), { adapter: bridge.adapter, actorModel, judgeModel: models([]).judgeModel }).start();
  assert.equal(requests.length, 2);
  for (const [system, user] of requests) {
    assert.match(system.content, /SEND only/);
    assert.match(system.content, /"done":false/);
    assert.doesNotMatch(system.content, /"done":true|done:true|private-proposal|private-provider-choice/);
    assert.equal(JSON.parse(user.content).openingTurnRequired, true);
  }
  assert.match(requests[1][0].content, /No interaction was sent/);
  assert.match(JSON.parse(requests[1][1].content).actorFormatError, /before interacting/);
  assert.equal(result.modelCalls, 4);
  assert.equal(result.qualified, true);
  assert.equal(result.steps[0].verification.status, 'passed');
  assert.deepEqual(bridge.turns.map(turn => turn.action), [
    { kind: 'quote', text: 'yes, confirm friday at 5:30', replyToMessageId: proposal },
  ]);
});

test('repeated finish plus a quoted message fails closed without a third attempt or any delivery', async (t) => {
  const bridge = await fixture(t, { quoteConfirm: true });
  const invalid = { done: true, message: 'yes, confirm friday at 5:30', interfaceOptionId: 'quote-1' };
  const model = models([invalid, invalid]);
  const result = await new CampaignRun(campaign([
    { ...baseStep, effect: 'write', verifierId: 'write' },
  ]), { adapter: bridge.adapter, ...model }).start();
  assert.equal(result.modelCalls, 2);
  assert.equal(result.steps[0].status, 'failed');
  assert.equal(result.qualified, false);
  assert.deepEqual(bridge.turns, []);
});

test('the current receipt must support the interface verdict without repeating an observed write', async t => {
  for (const [excerpt, status] of [['Friday is booked.', 'passed'], ['Confirm Friday', 'unverified']]) {
    const bridge = await fixture(t);
    const scripted = models([{ interfaceOptionId: 'button-1-1', message: '' }]);
    const calls = [];
    const review = new JsonChatModel({ url: 'https://qa.invalid', model: 'test' }, {
      fetchImpl: async (_, request) => {
        const input = JSON.parse(JSON.parse(request.body).messages[1].content);
        calls.push(input);
        const result = {
          actor: {
            observedOptionId: input.currentAction.optionId, preferredOptionId: input.currentAction.optionId,
            verdict: 'pass', reason: 'The actor confirmed the proposed time.',
          },
          product: {
            observedInterface: input.currentReply.kind, nextAction: null,
            observedEvidenceId: input.currentReply.passages.find(p => p.value === excerpt)?.id ?? 'old-control',
            preferredInterface: 'text', verdict: 'pass',
            reason: 'The receipt acknowledges the booking.',
          },
        };
        return Response.json({ choices: [{ message: { content: JSON.stringify(result) } }] });
      },
    });
    const judgeModel = { complete: (purpose, ...args) =>
      (purpose === 'interfaceJudge' ? review : scripted.judgeModel).complete(purpose, ...args) };
    const result = await new CampaignRun(campaign([{
      ...baseStep, goal: 'Book the Friday makeup lesson', effect: 'write', verifierId: 'write',
    }]), { adapter: bridge.adapter, actorModel: scripted.actorModel, judgeModel }).start();
    const [step] = result.steps;
    assert.equal(bridge.turns.length, 1);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].currentReply.passages[0].value, 'Friday is booked.');
    assert.equal(calls[0].currentReply.kind, 'text');
    assert.deepEqual(calls[0].currentReply.controls, []);
    assert.equal(result.modelCalls, 3);
    assert.equal(step.verification.status, 'passed');
    assert.equal(step.judgment.verdict, 'pass');
    assert.equal(step.status, status);
    assert.equal(result.qualified, status === 'passed');
    if (status === 'passed') {
      assert.equal(step.transcript[1].interfaceJudgment.product.observedExcerpt, excerpt);
    } else {
      assert.equal(step.errorSource, 'interface_evaluator');
      assert.equal(step.error, 'Interface review requires a current evidence ID');
    }
  }
});
