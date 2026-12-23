/** Read-only projections. Never infer an API effect from a model's verdict. */
export const issues = {
  missing: 'Missed an instruction',
  correction: 'Lost a correction or thread',
  conflict: 'Missed a conflict',
  question: 'Asked an unnecessary question',
  consent: 'Used the wrong confirmation',
  interface: 'Chose the wrong interface',
  outcome: 'Claimed an unverified change',
  timeout: 'Timed out or stalled',
  keep: 'Keep this good example',
  other: 'Other observation',
};
export const responses = {
  answer: 'Answer from verified facts',
  clarify: 'Ask only for missing information',
  preview: 'Show a complete preview',
  conflict: 'Explain the conflict and offer alternatives',
  confirm: 'Ask for confirmation of the latest revision',
  execute: 'Verify the approved change once',
  receipt: 'Read back the existing receipt without repeating the change',
  reconcile: 'Check the uncertain outcome before continuing',
  refuse: 'Decline the unauthorized request',
};
export const surfaces = {
  any: 'Any suitable format',
  text: 'Plain text',
  buttons: 'Action buttons',
  card: 'Review card',
  voice: 'Voice reply',
};
export function closed(run) {
  return (
    ['completed', 'failed', 'interrupted', 'stopped'].includes(run.status) &&
    Boolean(run.finishedAt) &&
    run.steps.every(
      (s) => !s.inFlight && !['pending', 'running'].includes(s.status),
    )
  );
}
export function labeledChecks(reply) {
  return Array.isArray(reply?.verification?.checks)
    ? reply.verification.checks
    : [];
}
function instructions(step, reply) {
  const results = reply?.instructionResults ?? [];
  return (step.instructions ?? []).map((item) => {
    const matches = results.filter((r) => r.id === item.id);
    const result = matches.length === 1 ? matches[0] : null;
    const checks = labeledChecks(reply).filter(
      (c) => c.instructionId === item.id,
    );
    const write = (item.effect ?? step.effect) === 'write';
    const conflict =
      result?.apiStatus === 'failed' || checks.some((c) => c.passed === false);
    const api = conflict
      ? 'failed'
      : checks.length && checks.every((c) => c.passed === true)
        ? 'passed'
        : write || checks.length
          ? 'unavailable'
          : 'not_required';
    let status = result?.status ?? 'missing';
    if (status === 'passed' && api === 'unavailable') status = 'unverified';
    if (conflict && status === 'passed') status = 'conflict';
    return {
      text: item.text,
      expectation: item.expectation,
      status,
      api,
      reason: result?.semantic?.reason,
    };
  });
}
export function summarize(step, request, reply) {
  const rows = instructions(step, reply);
  const checks = labeledChecks(reply);
  const judge = reply?.judgment;
  const apiFailed =
    reply?.verification?.status === 'failed' ||
    checks.some((c) => c.passed === false) ||
    rows.some((r) => r.api === 'failed');
  const missing = rows.some((r) => r.status === 'missing');
  const interfaces = [
    reply?.interfaceJudgment?.actor,
    reply?.interfaceJudgment?.product,
  ].filter(Boolean);
  let verdict = 'unverified';
  if (!reply) verdict = step.inFlight ? 'waiting' : 'unknown';
  else if (
    judge?.verdict === 'pass' &&
    (apiFailed || rows.some((r) => r.status === 'conflict'))
  )
    verdict = 'conflict';
  else if (
    judge?.verdict === 'fail' ||
    apiFailed ||
    rows.some((r) => ['failed', 'invalid_request'].includes(r.status)) ||
    interfaces.some((r) => r.verdict === 'fail')
  )
    verdict = 'failed';
  else if (missing) verdict = 'incomplete';
  else if (
    judge?.verdict === 'pass' &&
    judge.goalComplete &&
    rows.every((r) => r.status === 'passed') &&
    interfaces.every((r) => r.verdict === 'pass') &&
    ((step.effect !== 'write' && !step.verifierId && !step.exports) ||
      reply.verification?.status === 'passed') &&
    !['unavailable', 'unknown'].includes(reply.verification?.status) &&
    checks.every((c) => c.passed === true) &&
    (step.effect !== 'write' || checks.length > 0)
  )
    verdict = 'passed';
  // Imported QA evidence can have hard checks but no conversation judge.
  // Show only the checks' outcome, never promote that to a semantic pass.
  else if (
    !judge &&
    !interfaces.length &&
    reply.verification?.status === 'passed' &&
    checks.length > 0 &&
    checks.every((c) => c.passed === true) &&
    rows.every((r) => r.api === 'passed' && r.status === 'passed')
  )
    verdict = 'checks_passed';
  const elapsed = Number.isSafeInteger(reply?.elapsedMs)
    ? reply.elapsedMs
    : Date.parse(reply?.at) - Date.parse(request.at);
  return {
    rows,
    checks,
    verdict,
    elapsed: Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : null,
  };
}
// Only these labels leave the activity projection. The event log also carries
// identifiers, provider diagnostics and untrusted text that do not belong here.
const phases = new Map([
  [
    'checking_identity',
    ['Observer', 'Checking identity and initial API state'],
  ],
  ['applying_fixture', ['QA setup', 'Applying a fixture']],
  ['composing', ['Actor', 'Composing a message']],
  ['waiting_reply', ['Product', 'Waiting for a reply']],
  ['verifying', ['API observer', 'Reading independent evidence']],
  ['evaluating', ['Judge', 'Reviewing the reply and API evidence']],
  ['evaluating_interface', ['Interface judge', 'Reviewing the interaction']],
  ['repairing', ['HAI', 'Requesting a repair proposal']],
  ['reporting_incident', ['Kora One', 'Reporting an incident for HAI']],
]);
const actions = new Map([
  ['actor.format_correction', ['Actor', 'Revising the message format']],
  ['turn.received', ['Product', 'Reply received']],
  ['repair.checkpoint', ['HAI', 'Repair checkpoint recorded']],
  ['incident.checkpoint', ['Kora One', 'Incident checkpoint recorded']],
]);
const submissionStates = [
  ['not_eligible', 'Not eligible'],
  ['disabled', 'Disabled'],
  ['submitting', 'Submitting'],
  ['submission_rejected', 'Submission rejected'],
  ['submission_unknown', 'Submission outcome unknown'],
];
const repairStates = new Map([
  ...submissionStates,
  ['needs_preflight', 'Preflight needed'],
  ['polling', 'Checking proposal status'],
  ['poll_limit', 'Polling limit reached'],
  ['poll_unavailable', 'Status unavailable'],
  ['poll_interrupted', 'Polling interrupted'],
  ['unknown_provider_state', 'Provider state unknown'],
  ['needs_clarification', 'Clarification needed'],
  ['answering_clarification', 'Answering a clarification'],
  ['clarification_submission_unknown', 'Answer outcome unknown'],
  ['clarification_rejected', 'Answer rejected'],
  ['rejected', 'Proposal rejected'],
  ['proposal_ready', 'Proposal ready'],
  ['failed', 'Repair request failed'],
]);
const incidentStates = new Map([
  ...submissionStates,
  ['unavailable', 'Reporting unavailable'],
  ['incident_recorded', 'Incident recorded'],
]);

function activityKey(scenarioId, stepId, actorId) {
  const parts = [scenarioId, stepId, actorId];
  if (parts.every((id) => typeof id === 'string' && id.length > 0))
    return JSON.stringify(parts);
}

// Use the engine's append order. Repeated phases in subsequent turns are
// separate events; neither position nor elapsed time identifies a reply.
function activityIndex(events) {
  const index = new Map();
  for (const event of Array.isArray(events) ? events : []) {
    if (!event) continue;
    const key = activityKey(event.scenarioId, event.stepId, event.actorId);
    if (!key) continue;
    const pair =
      event.type === 'step.activity'
        ? phases.get(event.phase)
        : event.type === 'repair.updated'
          ? ['HAI', repairStates.get(event.status)]
          : actions.get(event.type);
    if (!pair?.[1]) continue;
    const [agent, action] = pair;
    const clock =
      typeof event.at === 'string' &&
      Number.isFinite(Date.parse(event.at)) &&
      new Date(event.at).toISOString() === event.at
        ? event.at.slice(11, 19)
        : null;
    if (!index.has(key)) index.set(key, []);
    index.get(key).push({ agent, action, clock });
  }
  return index;
}

function stepActivity(index, step) {
  const events =
    index.get(activityKey(step.scenarioId, step.id, step.actorId)) ?? [];
  // These are receipts for a proposal or an incident, never evidence of an
  // installed repair, replay, or a durable change on the selected turn.
  return {
    events,
    turns: step.transcript.filter((item) => item.role === 'user').length,
    repair: repairStates.get(step.repair?.status) ?? null,
    incident: incidentStates.get(step.incident?.status) ?? null,
    published:
      step.incident?.status === 'incident_recorded' &&
      step.incident.haiDeliveryStatus === 'published',
  };
}

// The actor and reply share one client message ID. Never pair by order alone.
export function conversations(run) {
  const groups = new Map();
  const activity = activityIndex(run.events);
  run.steps.forEach((step, s) => {
    const qaActivity = stepActivity(activity, step);
    const key = JSON.stringify([
      step.scenarioId,
      step.worldId,
      step.actorId,
      step.conversationId || { s },
    ]);
    const actor =
      run.roles.find((r) => r.id === step.actorId)?.name ?? step.actorId;
    for (let t = 0; t < step.transcript.length; t++) {
      const request = step.transcript[t];
      if (request.role !== 'user') continue;
      const next = step.transcript[t + 1];
      const reply =
        next?.role === 'assistant' &&
        request.messageId &&
        request.messageId === next.messageId
          ? next
          : null;
      if (!groups.has(key))
        groups.set(key, { actor, title: step.scenarioTitle, turns: [] });
      groups.get(key).turns.push({
        step,
        qaActivity,
        request,
        reply,
        key: `${s}.${t}`,
        ...summarize(step, request, reply),
      });
    }
  });
  const list = [...groups.values()];
  for (const group of list)
    group.turns.sort(
      (a, b) => Date.parse(a.request.at) - Date.parse(b.request.at),
    );
  return list;
}

const lessonFields = [
  'schema',
  'product',
  'issue',
  'expected',
  'observed',
  'reviewed',
];
const lessonIssues = {
  missed_request: 'missing',
  unnecessary_question: 'question',
  wrong_thread: 'correction',
  wrong_interface: 'interface',
  incorrect_effect: 'outcome',
  unverified_result: 'outcome',
  other: 'other',
};
const lessonResponses = {
  text: 'answer',
  question: 'clarify',
  confirm: 'confirm',
  choice: 'preview',
  conflict: 'conflict',
  receipt: 'receipt',
  hold: 'reconcile',
};
// Product exports are untrusted data. No arbitrary keys or free text cross this boundary.
export function lessonDraft(value, run) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).length !== lessonFields.length ||
    !lessonFields.every((k) => Object.hasOwn(value, k)) ||
    value.schema !== 'kora.lesson.v1' ||
    value.reviewed !== true ||
    !['piggybank', 'basanti', 'kora'].includes(value.product) ||
    typeof value.issue !== 'string' ||
    !Object.hasOwn(lessonIssues, value.issue) ||
    typeof value.expected !== 'string' ||
    !Object.hasOwn(lessonResponses, value.expected) ||
    typeof value.observed !== 'string' ||
    value.observed === 'hold' ||
    !(
      value.observed === 'unknown' ||
      Object.hasOwn(lessonResponses, value.observed)
    )
  )
    throw new Error(
      'Choose a reviewed kora.lesson.v1 file with only the six allowed fields.',
    );
  // Only the locally loaded target ID is authoritative. Never use a label,
  // transcript, filename or a target claimed by the submitted review.
  if (
    value.product === 'kora' &&
    (run?.target !== 'kora' ||
      (run.campaign?.target !== undefined && run.campaign.target !== 'kora'))
  )
    throw new Error('Choose a Kora QA run before importing a Kora case.');
  const targets = [run?.target, run?.campaign?.target];
  if (
    targets.some(
      (target) =>
        ['kora', 'piggybank', 'basanti'].includes(target) &&
        target !== value.product,
    )
  )
    throw new Error('Choose a QA conversation for the same product.');
  return {
    lesson: Object.fromEntries(lessonFields.map((k) => [k, value[k]])),
    issue: lessonIssues[value.issue],
    response: lessonResponses[value.expected],
    surface:
      value.expected === 'choice'
        ? 'buttons'
        : value.expected === 'confirm'
          ? 'card'
          : value.expected === 'text'
            ? 'text'
            : 'any',
  };
}
