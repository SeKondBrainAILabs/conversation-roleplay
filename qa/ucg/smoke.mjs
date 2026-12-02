/** Real Core/UCG, local terminal sink, and independent synthetic lesson oracle. */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { CampaignRun, createAdapter } from '../../src/index.mjs';

const root = process.argv[2];
if (!root) throw Error('Pass a fresh owned fixture directory');
const config = JSON.parse(await readFile(root + '/fixture.json', 'utf8'));
const origin = (await readFile(root + '/origin', 'utf8')).trim();
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
const [parent, coach, foreign] = config.actors;
assert.equal(parent.world, coach.world);
assert.notEqual(parent.world, foreign.world);
const auth = (actor) => ({ Authorization: 'Bearer ' + actor.token });
const binding = (actor, env) => ({
  qa: true, context: { userId: actor.id, familyId: 'owned-' + actor.world },
  headersEnv: { Authorization: env },
});
const adapter = createAdapter({
  type: 'piggybank-whatsapp', qaOnly: true, baseUrl: origin,
  identity: { path: '/qa/whatsapp/me', assertions: [{ path: 'actorId', op: 'eq', expected: '$actor.userId' }] },
  bindings: { lessons: { parent: binding(parent, 'PARENT'), coach: binding(coach, 'COACH') } },
  whatsapp: { inboxPath: '/qa/whatsapp/inbox?conversationId={conversationId}&runId={runId}', turnPath: '/qa/whatsapp/turn' },
  verifiers: {
    unchanged: { path: '/qa/observe/fixture-booking', assertions: [
      { path: 'booked', op: 'unchanged' }, { path: 'writes', op: 'unchanged' },
    ] },
    once: { path: '/qa/observe/fixture-booking', assertions: [
      { path: 'booked', op: 'eq', expected: true }, { path: 'writes', op: 'eq', expected: 1 },
    ] },
  },
}, { env: { PARENT: auth(parent).Authorization, COACH: auth(coach).Authorization } });

const plan = {
  version: 1, name: 'Contact-free UCG bridge transport check', target: 'qa-ucg',
  roles: ['parent', 'coach'].map(id => ({ id, name: id, description: 'Own synthetic actor only', persona: { style:'short QA messages' } })),
  scenarios: [{ id: 'lesson', title: 'Clarify, quote, review, then confirm', worldId: 'lessons', steps: [
    { id: 'clarify', actorId: 'parent', goal: 'Ask about tennis without supplying the day', effect: 'read', verifierId: 'unchanged', maxTurns: 1 },
    { id: 'review', actorId: 'parent', goal: 'Quote the question and review Friday', effect: 'read', verifierId: 'unchanged', maxTurns: 1, dependsOn: ['clarify'] },
    { id: 'interleave', actorId: 'parent', goal: 'Send a separate read-only acknowledgement', effect: 'read', verifierId: 'unchanged', maxTurns: 1, dependsOn: ['review'] },
    { id: 'confirm', actorId: 'parent', goal: 'Confirm the reviewed slot exactly once', effect: 'write', verifierId: 'once', maxTurns: 1, dependsOn: ['interleave'] },
    { id: 'coach', actorId: 'coach', goal: 'Use a separate scoped mailbox', effect: 'read', verifierId: 'unchanged', maxTurns: 1, dependsOn: ['confirm'] },
  ] }],
};
const responseKinds = { clarify:'text', review:'buttons', interleave:'text', confirm:'text', coach:'text' };
let scenarioRun;
const actorModel = {
  async complete(_, payload) {
    const { interfaces, step:{id} } = payload;
    if (id === 'coach') {
      assert.deepEqual(interfaces.map(x => x.kind), ['text']);
      return { message:'anything new?', done:false, interfaceOptionId:'text' };
    }
    if (id === 'review') {
      const quote = interfaces.find(x => x.kind === 'quote' && x.quotedText.includes('Which day'));
      assert.ok(quote);
      return { message:'friday around 5:30?', done:false, interfaceOptionId:quote.id };
    }
    if (id === 'interleave') return { message:'quick unrelated note', done:false, interfaceOptionId:'text' };
    if (id === 'confirm') {
      const button = interfaces.find(x => x.kind === 'button' && x.label === 'Confirm Friday');
      assert.ok(button);
      return { message:'', done:false, interfaceOptionId:button.id };
    }
    return { message:'when is tennis?', done:false, interfaceOptionId:'text' };
  },
};
const judgeModel = {
  async complete(purpose, payload) {
    const step = plan.scenarios[0].steps.find(step => step.goal === payload.goal);
    const actual = purpose === 'judge' ? payload.response.interface : payload.productReply.interface;
    const expected = responseKinds[step.id];
    assert.equal(actual.kind, expected);
    if (purpose === 'judge') return {
      verdict:'pass', goalComplete:true, reason:'Transport smoke oracle', category:'none', evidence:[],
    };
    return {
      actor:{verdict:'pass',preferredOptionId:payload.chosen.id,reason:'Exact transport choice observed'},
      product:{verdict:'pass',preferredInterface:expected,reason:'Expected actual UCG presentation observed'},
    };
  },
};
const run = new CampaignRun(plan,{ adapter, actorModel, judgeModel });
scenarioRun = await run.start();
const steps = scenarioRun.steps.map(x => ({
  id:x.id, status:x.status, error:x.error, verification:x.verification?.status,
  actor:x.transcript[0]?.interface?.kind, product:x.transcript[1]?.interface?.kind,
}));
console.log(JSON.stringify({ outcome:scenarioRun.status, error:scenarioRun.error, qualified:scenarioRun.qualified, steps }));
assert.ok(scenarioRun.qualified);
const conversationId = scenarioRun.steps[0].conversationId;
const runId = scenarioRun.id;
const inbox = '/qa/whatsapp/inbox?' + new URLSearchParams({runId, conversationId});
const blocked = await fetch(origin + inbox, { headers:auth(foreign) });
assert.equal(blocked.status, 403);
const parentInbox = await fetch(origin + inbox, { headers:auth(parent) });
assert.equal(parentInbox.status, 200);
const parentMessages = (await parentInbox.json()).messages;
assert.equal(parentMessages.length, 4);
assert.ok(parentMessages.every(message => !message.buttons)); // one successful tap consumed the older card, not intervening text
const coachThread = scenarioRun.steps.at(-1).conversationId;
const postAs = (actor, body) => fetch(origin+'/qa/whatsapp/turn', {
  method:'POST', headers:{...auth(actor),'Content-Type':'application/json'}, body:JSON.stringify(body),
});
const repeat = scenarioRun.steps.find(step => step.id === 'confirm').transcript[0].messageId;
const response = await postAs(parent, {runId, conversationId, actorId:parent.id, messageId:repeat,
  effect:'write',action:{kind:'text',text:'confirm again'}});
assert.equal(response.status, 409);
const wrongQuote = await postAs(coach, {runId, conversationId:coachThread, actorId:coach.id, messageId:randomUUID(),
  effect:'read',action:{kind:'quote',text:'reply',replyToMessageId:parentMessages[0].id}});
assert.equal(wrongQuote.status, 403);
const staleTap = await postAs(parent, {runId, conversationId, actorId:parent.id, messageId:randomUUID(),
  effect:'write',action:{kind:'button',choiceId:'confirm-fixture-friday',replyToMessageId:parentMessages[1].id}});
assert.equal(staleTap.status, 403);
const wrongRun = await fetch(origin + '/qa/whatsapp/inbox?' + new URLSearchParams({runId:randomUUID(), conversationId}),
  {headers:auth(parent)});
assert.equal(wrongRun.status,403);
const final = await fetch(origin+'/qa/observe/fixture-booking', {headers:auth(parent)});
assert.deepEqual(await final.json(), {booked:true, writes:1});
console.log(JSON.stringify({negativeControls:{wrongActor:403,duplicate:409,foreignQuote:403,staleTap:403,foreignRun:403},
  providerSends:0, fixtureWrites:1}));
