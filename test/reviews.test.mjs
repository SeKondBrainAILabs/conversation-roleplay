import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createLab } from '../src/server.mjs';
import { RunStore } from '../src/store.mjs';
import { inspectRun } from '../src/reviews.mjs';
import { compileRegression } from '../src/regression.mjs';
import { conversations, lessonDraft } from '../web/review-data.js';

const lesson = {
  schema: 'kora.lesson.v1',
  product: 'piggybank',
  issue: 'missed_request',
  expected: 'choice',
  observed: 'question',
  reviewed: true,
};
const fixture = () => ({
  id: 'qa-private-run',
  name: 'internal-case',
  target: 'qa-target',
  status: 'completed',
  demo: false,
  startedAt: '2026-12-20T00:00:00Z',
  finishedAt: '2026-12-20T00:01:10Z',
  modelCalls: 2,
  roles: [{ id: 'parent', name: 'Parent <unsafe>' }],
  campaign: {
    scenarios: [{ id: 'day', title: 'Schedule', worldId: 'test' }],
    concurrency: 1,
  },
  events: [],
  steps: [
    {
      scenarioId: 'day',
      scenarioTitle: 'Schedule',
      worldId: 'test',
      id: 'review',
      conversationId: 'internal-thread',
      actorId: 'parent',
      goal: 'Handle two instructions',
      effect: 'write',
      status: 'failed',
      dependsOn: [],
      inFlight: false,
      instructions: [
        { id: 'a', text: 'Private first instruction' },
        { id: 'b', text: 'Private second instruction' },
      ],
      transcript: [
        {
          role: 'user',
          at: '2026-12-20T00:00:01Z',
          messageId: 'msg1',
          text: 'Original private message.',
        },
        {
          role: 'assistant',
          at: '2026-12-20T00:00:02.520Z',
          messageId: 'msg1',
          text: 'Private reply.',
          interface: { kind: 'buttons', buttons: ['First', 'Second'] },
          judgment: {
            verdict: 'pass',
            goalComplete: true,
            reason: 'Claimed success.',
          },
          verification: {
            status: 'failed',
            checks: [{ instructionId: 'a', passed: false, label: 'No record' }],
          },
          instructionResults: [
            { id: 'a', status: 'passed', apiStatus: 'passed' },
          ],
        },
        {
          role: 'user',
          at: '2026-12-20T00:00:03Z',
          messageId: 'msg2',
          text: 'A follow-up',
        },
        {
          role: 'assistant',
          at: '2026-12-20T00:00:04Z',
          messageId: 'msg2',
          text: 'Second reply',
        },
      ],
    },
  ],
});
function local(t) {
  const dir = mkdtempSync(join(tmpdir(), 'roleplay-review-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const store = new RunStore(dir, { secrets: ['secret-value-607'] });
  const run = fixture();
  store.save(run);
  const api = (op, data) => inspectRun(store, run.id, op, data);
  return { store, run, api, dir };
}
function change(evidence) {
  return {
    key: '0.0',
    revision: 0,
    evidence,
    issue: 'missing',
    response: 'preview',
    surface: 'card',
    note: 'Private reviewer note.',
  };
}
test('review pairs reply and evidence by message id and thread, never by the final step result', () => {
  const run = fixture(),
    step = run.steps[0];
  step.verification = { status: 'passed' };
  step.judgment = { verdict: 'pass' };
  const [a, b] = conversations(run)[0].turns;
  assert.equal(a.elapsed, 1520);
  assert.equal(a.verdict, 'conflict');
  assert.deepEqual(
    a.rows.map((r) => r.status),
    ['conflict', 'missing'],
  );
  assert.equal(b.verdict, 'incomplete');
  assert.equal(b.checks.length, 0);
  step.transcript[3].messageId = 'mismatch';
  assert.equal(conversations(run)[0].turns[1].verdict, 'unknown');
  run.steps.push(
    { ...step, actorId: 'other' },
    { ...step, scenarioId: 'elsewhere' },
    { ...step, worldId: 'other' },
  );
  assert.equal(conversations(run).length, 4);
});
test('a nominal pass without an independent check never verifies a write', () => {
  const run = fixture(),
    reply = run.steps[0].transcript[1];
  reply.verification = { status: 'passed', checks: [] };
  reply.instructionResults.push({
    id: 'b',
    status: 'passed',
    apiStatus: 'passed',
  });
  assert.equal(conversations(run)[0].turns[0].verdict, 'unverified');
  reply.verification.checks = ['a', 'b'].map((instructionId) => ({
    instructionId,
    passed: true,
    label: 'Saved',
  }));
  assert.equal(conversations(run)[0].turns[0].verdict, 'passed');
  reply.interfaceJudgment = { product: { verdict: 'fail' } };
  assert.equal(conversations(run)[0].turns[0].verdict, 'failed');
});
test('closed-run digest and optimistic version protect subsequent reviews, including reload', (t) => {
  const { store, run, api, dir } = local(t);
  const { evidence } = api('list');
  const input = change(evidence);
  const before = readFileSync(store.path(run.id, 'json'));
  const record = api('save', input);
  assert.equal(record.revision, 1);
  assert.throws(
    () => api('save', input),
    (e) => e.httpStatus === 409,
  );
  assert.throws(
    () => api('export', input),
    (e) => e.httpStatus === 409,
  );
  const next = { ...input, revision: 1, note: 'Corrected.' };
  assert.deepEqual(
    inspectRun(new RunStore(dir), run.id, 'list').reviews[input.key],
    record,
  );
  assert.equal(api('save', next).revision, 2);
  assert.equal(
    statSync(join(dir, '.reviews', evidence + '.json')).mode & 0o777,
    0o600,
  );
  assert.deepEqual(readFileSync(store.path(run.id, 'json')), before);
  assert.equal(store.list().length, 1);
  run.steps[0].transcript[0].text = 'different';
  store.save(run);
  assert.deepEqual(api('list').reviews, {});
  for (const op of ['save', 'export'])
    assert.throws(
      () => api(op, { ...input, revision: 2 }),
      (e) => e.httpStatus === 409,
    );
});
test('selected run must be terminal, non-simulated, with a real paired turn', (t) => {
  const { store, run, api } = local(t);
  const input = change(api('list').evidence);
  for (const key of ['0.1', '3.4', '../outside', 'constructor'])
    assert.throws(() => api('save', { ...input, key }));
  for (const update of [
    { demo: true },
    { target: 'demo' },
    { status: 'running' },
    { status: 'paused' },
    { finishedAt: null },
    { steps: [{ ...run.steps[0], inFlight: true }] },
    { steps: [{ ...run.steps[0], status: 'running' }] },
  ]) {
    store.save({ ...run, ...update });
    for (const op of ['save', 'export', 'list'])
      assert.throws(
        () => api(op, input),
        (e) => e.httpStatus === 409,
      );
  }
});
test('only exact reviewed product cases may prefill a separately approved local annotation', (t) => {
  const { api } = local(t);
  const input = change(api('list').evidence);
  assert.equal(lessonDraft(lesson).surface, 'buttons');
  assert.equal(
    lessonDraft({
      ...lesson,
      product: 'basanti',
      observed: 'unknown',
      expected: 'hold',
    }).response,
    'reconcile',
  );
  for (const patch of [
    { issue: 'toString' },
    { product: 'other' },
    { observed: 'hold' },
    { expected: 'unknown' },
    { reviewed: 1 },
    { reviewed: false },
    { schema: 'kora.lesson.v2' },
    { brand: 'private' },
    { issue: ['missed_request'] },
  ]) {
    assert.throws(() => lessonDraft({ ...lesson, ...patch }));
    assert.throws(() =>
      api('save', {
        ...input,
        lesson: { ...lesson, ...patch },
        approved: true,
      }),
    );
  }
  assert.throws(() => api('save', { ...input, lesson }));
  api('save', { ...input, lesson, approved: true });
  const exported = api('export', { ...input, revision: 1 });
  assert.deepEqual(exported.sourceLesson, lesson);
  assert.equal(exported.expected.surface, 'card');
  assert.equal(exported.executionAllowed, false);
  assert.equal(exported.expected.writes, 'none');
  assert.equal(exported.expected.instructionCount, 2);
  assert.doesNotMatch(
    JSON.stringify(exported),
    /private|internal|msg1|qa-target|qa-private-run|secret|@|reviewer note/i,
  );
});
test('no free text from the run, body or private notes reaches the regression export', (t) => {
  const { api } = local(t);
  const data = change(api('list').evidence);
  for (const note of [
    'secret-value-607',
    'Bearer supersecret',
    'token=signed',
    'abc@example.net',
    'https://example.net',
    '  ',
  ])
    assert.throws(() => api('save', { ...data, note }));
  for (const key of ['response', 'issue', 'surface'])
    assert.throws(() => api('save', { ...data, [key]: 'constructor' }));
  api('save', { ...data, response: 'execute', extra: 'ignored-secret' });
  const doc = api('export', { ...data, revision: 1, extra: 'ignored-secret' });
  assert.equal(doc.expected.writes, 'authorized_once');
  assert.match(doc.answerRules.join(' '), /duplicate/);
  assert.doesNotMatch(
    JSON.stringify(doc),
    /secret|private|msg1|qa-|note|original/i,
  );
});
test('loopback API requires CSRF for every write and export, and never calls a service', async (t) => {
  const env = {},
    directory = mkdtempSync(join(tmpdir(), 'lab-review-api-'));
  let calls = 0;
  const lab = createLab(
    {},
    {
      directory,
      env,
      fetchImpl: () => {
        calls++;
        throw Error('Unexpected external request');
      },
    },
  );
  await new Promise((resolve) => lab.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => lab.server.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  });
  const run = fixture();
  lab.store.save(run);
  const base = `http://127.0.0.1:${lab.server.address().port}`,
    endpoint = `${base}/api/runs/${run.id}/reviews`;
  const meta = await (await fetch(base + '/api/meta')).json();
  const data = await (await fetch(endpoint)).json();
  const input = change(data.evidence);
  const send = (path, revision, token) =>
    fetch(endpoint + path, {
      method: 'POST',
      body: JSON.stringify({ ...input, revision }),
      headers: token ? { 'X-Roleplay-Token': token } : {},
    });
  assert.equal((await send('', 0)).status, 400);
  assert.equal((await send('', 0, meta.csrf)).status, 200);
  assert.equal((await send('', 0, meta.csrf)).status, 409);
  assert.equal((await send('/export', 1)).status, 400);
  assert.equal((await send('/export', 1, meta.csrf)).status, 200);
  assert.equal((await fetch(endpoint + '/export')).status, 405);
  assert.equal(calls, 0);
});

test('archived API observations show only checked outcomes and measured latency without inventing a judge verdict', () => {
  const run = fixture();
  const reply = run.steps[0].transcript[1];
  delete reply.judgment;
  delete reply.at;
  reply.elapsedMs = 428;
  reply.instructionResults.push({
    id: 'b',
    status: 'passed',
    apiStatus: 'passed',
  });
  reply.verification = {
    status: 'passed',
    checks: ['a', 'b'].map((instructionId) => ({
      instructionId,
      passed: true,
      label: 'Read back',
    })),
  };
  const get = () => conversations(run)[0].turns[0];
  assert.equal(get().elapsed, 428);
  assert.equal(get().verdict, 'checks_passed');
  assert.equal(get().reply.judgment, undefined);
  reply.verification.checks.pop();
  assert.equal(get().verdict, 'unverified');
  reply.verification.checks[0].passed = false;
  assert.equal(get().verdict, 'failed');
});

test('Kora cases require the exact saved Kora target, a strict schema and separate review', (t) => {
  const { store, run, api } = local(t);
  const kora = {
    ...lesson,
    product: 'kora',
    observed: 'unknown',
    expected: 'hold',
  };
  const input = () => ({
    ...change(api('list').evidence),
    lesson: kora,
    approved: true,
  });
  assert.throws(() => lessonDraft(kora), /Kora QA run/);
  for (const [target, campaignTarget] of [
    ['qa-target', 'kora'],
    ['piggybank', 'piggybank'],
    ['basanti', 'basanti'],
    ['kora-qa', 'kora-qa'],
    ['Kora', 'Kora'],
    ['kora', 'basanti'],
  ]) {
    const stored = {
      ...run,
      name: 'Kora',
      target,
      campaign: { ...run.campaign, target: campaignTarget },
    };
    store.save(stored);
    assert.throws(() => lessonDraft(kora, stored), /Kora QA run/);
    assert.throws(
      () =>
        api('save', {
          ...input(),
          target: 'kora',
          campaign: { target: 'kora' },
        }),
      /Kora QA run/,
    );
    assert.deepEqual(api('list').reviews, {});
  }
  const stored = {
    ...run,
    target: 'kora',
    campaign: { ...run.campaign, target: 'kora' },
  };
  store.save(stored);
  assert.deepEqual(lessonDraft(kora, stored).lesson, kora);
  for (const patch of [
    { reviewed: false },
    { observed: 'hold' },
    { expected: 'unknown' },
    { note: 'private' },
    { issue: 'invalid' },
    { schema: 'bad' },
  ]) {
    const malformed = { ...kora, ...patch };
    assert.throws(() => lessonDraft(malformed, stored), /six allowed fields/);
    assert.throws(
      () => api('save', { ...input(), lesson: malformed }),
      /six allowed fields/,
    );
  }
  assert.throws(
    () => api('save', { ...input(), approved: false }),
    /Review the imported case/,
  );
  const record = api('save', input());
  assert.deepEqual(record.lesson, kora);
  const draft = api('export', { ...input(), revision: 1 });
  assert.deepEqual(draft.sourceLesson, kora);
  assert.equal(draft.executionAllowed, false);
  assert.doesNotMatch(JSON.stringify(draft), /private|internal|secret/i);
});

test('a real saved review export compiles against the independent public QA example without its note or transcript', (t) => {
  const { store, run, api } = local(t);
  store.save({
    ...run,
    target: 'piggybank',
    campaign: { ...run.campaign, target: 'piggybank' },
  });
  const record = { ...change(api('list').evidence), response: 'execute' };
  api('save', record);
  const draft = api('export', { ...record, revision: 1 });
  assert.equal(draft.product, 'piggybank');
  const campaign = JSON.parse(
    readFileSync(
      new URL('../examples/multi-instruction.json', import.meta.url),
      'utf8',
    ),
  );
  const out = compileRegression(
    campaign,
    draft,
    'compoundChores',
    'createBoth',
  );
  assert.equal(out.scenarios[0].steps[0].reviewRubric.response, 'execute');
  assert.doesNotMatch(
    JSON.stringify(out),
    /private|internal-thread|qa-private-run|Original private message|claim.*success\./i,
  );
  delete out.scenarios[0].steps[0].reviewRubric;
  assert.deepEqual(out, campaign);
});

test('a lesson cannot cross named product boundaries in either direction', () => {
  for (const product of ['piggybank', 'basanti']) {
    const other = product === 'piggybank' ? 'basanti' : 'piggybank';
    const reviewed = { ...lesson, product };
    assert.deepEqual(
      lessonDraft(reviewed, { target: product, campaign: { target: product } }).lesson,
      reviewed,
    );
    for (const run of [
      { target: other },
      { target: product, campaign: { target: other } },
      { target: 'kora' },
    ]) {
      assert.throws(() => lessonDraft(reviewed, run), /same product/);
    }
  }
});

test('activity is scoped to the complete actor, scenario and step, never attributed to a single turn', () => {
  const run = fixture();
  const ref = { scenarioId: 'day', actorId: 'parent', stepId: 'review' };
  const phase = { ...ref, type: 'step.activity', phase: 'composing' };
  run.events = [
    { ...phase, at: '2026-12-20T00:00:01.000Z' },
    { ...phase, actorId: 'someone' },
    { ...phase, scenarioId: 'another-day' },
    { ...phase, stepId: 'other-step' },
    { ...phase, actorId: undefined },
    { ...ref, type: 'turn.received', messageId: 'private-id' },
    { ...phase, phase: 'verifying' },
    { ...phase, phase: 'evaluating' },
    { ...phase, phase: 'evaluating_interface' },
    { ...phase, at: '2026-12-20T00:00:03.000Z' },
  ];
  const [first, second] = conversations(run)[0].turns;
  assert.strictEqual(first.qaActivity, second.qaActivity);
  assert.equal(first.qaActivity.turns, 2);
  assert.equal(first.qaActivity.events[0].clock, '00:00:01');
  assert.deepEqual(
    first.qaActivity.events.map((row) => row.agent),
    ['Actor', 'Product', 'API observer', 'Judge', 'Interface judge', 'Actor'],
  );
  assert.equal(first.verdict, 'conflict');
  assert.equal(second.verdict, 'incomplete');
});

test('projects only public HAI and incident labels, never infers a repair or changes the turn verdict', () => {
  const run = fixture();
  const ref = { scenarioId: 'day', actorId: 'parent', stepId: 'review' };
  run.events = [
    { ...ref, type: 'step.activity', phase: 'repairing' },
    { ...ref, type: 'repair.updated', status: 'polling', messageId: 'private' },
    {
      ...ref,
      type: 'repair.updated',
      status: 'answering_clarification',
      answers: 'private',
    },
    { ...ref, type: 'step.activity', phase: 'reporting_incident' },
    { ...ref, type: 'incident.checkpoint', status: '<private>', at: 'private' },
  ];
  run.steps[0].repair = {
    status: 'proposal_ready',
    effectVerified: true,
    providerRunId: 'private',
    proposal: { code: 'private' },
    clarifications: [{ answers: 'private' }],
  };
  run.steps[0].incident = {
    status: 'incident_recorded',
    haiDeliveryStatus: 'published',
    incidentId: 'private',
  };
  const [first] = conversations(run)[0].turns;
  assert.equal(first.verdict, 'conflict');
  assert.equal(first.qaActivity.repair, 'Proposal ready');
  assert.equal(first.qaActivity.incident, 'Incident recorded');
  assert.equal(first.qaActivity.published, true);
  assert.equal(first.qaActivity.events.length, 5);
  assert.equal(first.qaActivity.events.at(-1).clock, null);
  assert.doesNotMatch(
    JSON.stringify(first.qaActivity),
    /private|verified|complete|day|parent|review/i,
  );
});

test('unknown events, missing tags and a final state alone cannot invent activity', () => {
  const run = fixture();
  const ref = { scenarioId: 'day', actorId: 'parent', stepId: 'review' };
  run.steps[0].activity = { phase: 'finished' };
  run.steps[0].repair = { status: 'repaired' };
  run.steps[0].incident = {
    status: 'constructor',
    haiDeliveryStatus: 'published',
  };
  run.events = [
    null,
    { ...ref, type: 'step.activity', phase: 'constructor' },
    { ...ref, type: 'step.finished' },
    { ...ref, type: 'repair.updated', status: 'fixed' },
    { type: 'step.activity', phase: 'repairing' },
  ];
  const empty = {
    events: [],
    turns: 2,
    repair: null,
    incident: null,
    published: false,
  };
  assert.deepEqual(conversations(run)[0].turns[0].qaActivity, empty);
  delete run.events;
  assert.deepEqual(conversations(run)[0].turns[0].qaActivity, empty);
});

test('campaign events reach the inspector while the product is pending and after its reply', async () => {
  const { CampaignRun, DemoModel } = await import('../src/index.mjs');
  let waiting;
  const campaign = new CampaignRun(
    {
      version: 1,
      target: 'test',
      name: 'Activity projection',
      roles: [
        { id: 'parent', name: 'Parent', description: 'Fictional QA parent' },
      ],
      scenarios: [
        {
          id: 'day',
          title: 'Schedule',
          steps: [
            {
              id: 'review',
              actorId: 'parent',
              goal: 'Check tomorrow’s schedule',
              maxTurns: 1,
            },
          ],
        },
      ],
    },
    {
      actorModel: new DemoModel(),
      adapter: {
        kind: 'test',
        prepareStep: async () => ({}),
        send: async () => {
          waiting = conversations(campaign.snapshot())[0].turns[0];
          return { text: 'Test response', status: 200 };
        },
        verify: async () => ({ status: 'passed', checks: [] }),
      },
    },
  );
  const final = await campaign.start();
  assert.equal(waiting.verdict, 'waiting');
  assert.deepEqual(
    waiting.qaActivity.events.map((row) => row.agent),
    ['Observer', 'Actor', 'Product'],
  );
  const finished = conversations(final)[0].turns[0];
  assert.deepEqual(
    finished.qaActivity.events.map((row) => row.agent),
    ['Observer', 'Actor', 'Product', 'Product', 'API observer', 'Judge'],
  );
  assert.equal(finished.qaActivity.turns, 1);
});
