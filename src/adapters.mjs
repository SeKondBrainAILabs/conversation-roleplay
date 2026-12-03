/** Product adapters keep transport, credentials, fixture hooks and API observers outside model control. */
import {
  assert,
  at,
  bind,
  envHeaders,
  jsonRequest,
  safePath,
  sleep,
  isObject,
} from './util.mjs';
import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { replyInterfaces, whatsappOptions, whatsappReply } from './conversation-interfaces.mjs';

function partialMatch(value, expected) {
  return isObject(expected)
    ? isObject(value) &&
        Object.entries(expected).every(
          ([key, item]) =>
            Object.hasOwn(value, key) && partialMatch(value[key], item),
        )
    : isDeepStrictEqual(value, expected);
}
function check(assertion, evidence, context) {
  const actual = at(evidence, assertion.path);
  const expected = bind(assertion.expected, context);
  switch (assertion.op) {
    case 'exists':
      return actual !== undefined && actual !== null;
    case 'eq':
      return isDeepStrictEqual(actual, expected);
    case 'gte':
      return typeof actual === 'number' && actual >= expected;
    case 'includes':
      return (
        Array.isArray(actual) &&
        actual.some((item) => isDeepStrictEqual(item, expected))
      );
    case 'contains':
      return (
        typeof actual === 'string' &&
        typeof expected === 'string' &&
        actual.includes(expected)
      );
    case 'matches':
      return (
        Array.isArray(actual) &&
        actual.filter((item) => partialMatch(item, expected)).length ===
          (assertion.count ?? 1)
      );
    case 'length':
      return Array.isArray(actual) && actual.length === expected;
    case 'unchanged':
      return (
        actual !== undefined &&
        at(context.beforeEvidence, assertion.path) !== undefined &&
        isDeepStrictEqual(actual, at(context.beforeEvidence, assertion.path))
      );
    default:
      throw new Error(`Unknown assertion ${assertion.op}`);
  }
}

export class HttpConversationAdapter {
  constructor(config, { env = process.env, fetchImpl } = {}) {
    assert(config?.baseUrl, 'Target needs a baseUrl');
    this.config = config;
    this.env = env;
    this.fetchImpl = fetchImpl;
    this.kind = config.type ?? 'http';
    // This is the tested product's commit, independent of the lab's own build.
    this.sourceRevision = config.sourceRevisionEnv
      ? env[config.sourceRevisionEnv]
      : config.sourceRevision;
    if (config.sourceRevision !== undefined || config.sourceRevisionEnv !== undefined) {
      assert(
        !(config.sourceRevision !== undefined && config.sourceRevisionEnv !== undefined) &&
          typeof this.sourceRevision === 'string' &&
          /^[a-f0-9]{40,64}$/.test(this.sourceRevision),
        'Configure one exact tested product source revision',
      );
    }
    this.identities = new Map();
  }
  manifest() {
    const describe = (hooks) =>
      Object.entries(hooks ?? {}).map(([id, hook]) => ({
        id,
        description: hook.description ?? id,
      }));
    return {
      worlds: Object.entries(this.config.bindings ?? {}).map(
        ([id, actors]) => ({
          id,
          actorIds: Object.entries(actors)
            .filter(([, actor]) => actor.qa === true)
            .map(([id]) => id),
        }),
      ),
      verifiers: describe(this.config.verifiers),
      fixtures: describe(this.config.fixtures),
      repairs: describe(this.config.repairContracts),
      incidents: describe(this.config.incidentContracts),
    };
  }
  isolationScopes(campaign) {
    const worlds = new Map();
    const origin = new URL(this.config.baseUrl).origin;
    for (const scenario of campaign.scenarios)
      for (const step of scenario.steps) {
        const binding = this.binding(scenario.worldId, step.actorId);
        const scope =
          binding.isolationKey ??
          binding.context?.familyId ??
          binding.context?.householdId;
        assert(
          ['string', 'number'].includes(typeof scope) &&
            String(scope).length > 0,
          'Live bindings need a familyId, householdId or explicit QA isolationKey',
        );
        const fingerprint = createHash('sha256')
          .update(`${origin}\0${scope}`)
          .digest('hex');
        assert(
          !worlds.has(scenario.worldId) ||
            worlds.get(scenario.worldId) === fingerprint,
          'Actors sharing a world must belong to the same QA scope',
        );
        worlds.set(scenario.worldId, fingerprint);
      }
    assert(
      new Set(worlds.values()).size === worlds.size,
      'Independent worlds cannot share a QA family; use the same worldId for an intentional shared story',
    );
    return [...worlds.values()];
  }
  binding(worldId, actorId) {
    const value = this.config.bindings?.[worldId]?.[actorId];
    assert(
      value?.qa === true && this.config.qaOnly === true,
      `No explicitly isolated QA binding for ${worldId}/${actorId}`,
    );
    return value;
  }
  context(input) {
    return {
      ...input,
      actor: this.binding(input.worldId, input.actor.id).context ?? {},
    };
  }
  assertStep(input) {
    this.binding(input.worldId, input.actor.id);
    const hook = this.config.verifiers?.[input.step.verifierId];
    if (input.step.verifierId || input.step.effect === 'write') {
      assert(
        hook && (hook.method ?? 'GET') === 'GET' && hook.assertions?.length,
        'Step needs an existing GET-only verifier with assertions',
      );
      const reads = hook.reads ? Object.values(hook.reads) : [hook];
      assert(
        reads.length > 0 &&
          reads.length <= 12 &&
          reads.every(
            (read) =>
              (read.method ?? 'GET') === 'GET' && typeof read.path === 'string',
          ),
        'Observers require 1–12 configured GET-only reads',
      );
      for (const instruction of input.step.instructions ?? []) {
        if ((instruction.effect ?? input.step.effect) === 'write')
          assert(
            hook.assertions.some(
              (rule) => rule.instructionId === instruction.id,
            ),
            'Each write instruction needs its own configured API assertions',
          );
      }
      for (const rule of hook.assertions) {
        assert(
          typeof rule.path === 'string' &&
            [
              'exists',
              'eq',
              'gte',
              'includes',
              'contains',
              'length',
              'unchanged',
              'matches',
            ].includes(rule.op),
          'Invalid observer assertion',
        );
        assert(
          rule.op !== 'matches' ||
            (isObject(rule.expected) &&
              (rule.count === undefined ||
                (Number.isInteger(rule.count) && rule.count >= 0))),
          'Invalid match assertion',
        );
        if (rule.instructionId)
          assert(
            input.step.instructions?.some(
              (item) => item.id === rule.instructionId,
            ),
            'Observer refers to an unknown instruction',
          );
        assert(
          ['exists', 'unchanged'].includes(rule.op) ||
            Object.hasOwn(rule, 'expected'),
          'Observer assertion needs an expected value',
        );
      }
    }
    if (input.step.kind === 'fixture')
      assert(
        this.config.allowFixtureWrites === true &&
          this.config.fixtures?.[input.step.fixtureId],
        'Fixture is not configured and enabled',
      );
  }
  async prepareStep(input, options) {
    this.assertStep(input);
    await this.guard(input, options?.signal);
    if (input.step.verifierId) {
      // Failed final-state predicates are normal before an action; an unavailable observer is not.
      const before = await this.verify(input, { ...options, settle: false });
      return before.evidence;
    }
  }
  async request(hook, context, headers, signal) {
    const path = safePath(hook.path, context);
    const url = new URL(path, this.config.baseUrl);
    assert(
      url.origin === new URL(this.config.baseUrl).origin,
      'Cross-origin target request refused',
    );
    return jsonRequest(url, {
      method: hook.method ?? 'GET',
      body: hook.body === undefined ? undefined : bind(hook.body, context),
      headers,
      signal,
      fetchImpl: this.fetchImpl,
      timeoutMs: hook.timeoutMs ?? this.config.timeoutMs ?? 180000,
    });
  }
  async guard(input, signal) {
    const binding = this.binding(input.worldId, input.actor.id);
    assert(
      this.config.identity?.path && this.config.identity.assertions?.length,
      'Live targets require a configured independent identity check',
    );
    const key = `${input.worldId}/${input.actor.id}`;
    if (!this.identities.has(key)) {
      const verified = (async () => {
        const context = this.context(input);
        const { data } = await this.request(
          { ...this.config.identity, method: 'GET', body: undefined },
          context,
          envHeaders(binding.headersEnv, this.env),
          signal,
        );
        assert(
          this.config.identity.assertions.every((rule) =>
            check(rule, data, context),
          ),
          'Authenticated QA identity differs from its binding',
        );
      })();
      this.identities.set(key, verified);
      try {
        await verified;
      } catch (error) {
        this.identities.delete(key);
        throw error;
      }
    } else await this.identities.get(key);
  }
  async send(input, { signal } = {}) {
    await this.guard(input, signal);
    const context = this.context(input);
    let hook = this.config.chat;
    if (this.kind === 'piggybank')
      hook = {
        path: '/api/ai/chat',
        method: 'POST',
        body: {
          message: '$message',
          familyId: '$actor.familyId',
          overrideMode: '$actor.mode',
          conversationHistory: '$history',
          loadStoredHistory: true,
          conversationId: '$conversationId',
          channel: 'web',
          inputMode: 'text',
          clientMessageId: '$messageId',
          languageCode: this.config.language ?? 'en',
          timezone: this.config.timezone ?? 'Asia/Dubai',
          ...(context.actor.childId ? { childId: '$actor.childId' } : {}),
        },
      };
    if (this.kind === 'basanti')
      hook = {
        path: '/api/trpc/staffConversation.ask',
        method: 'POST',
        body: {
          json: {
            householdId: '$actor.householdId',
            conversationId: '$conversationId',
            messageId: '$messageId',
            message: '$message',
            date: '$actor.date',
            timezone: '$actor.timezone',
          },
        },
      };
    assert(hook?.path, 'Target needs a chat mapping');
    const { data, status } = await this.request(
      { ...hook, method: 'POST' },
      context,
      envHeaders(
        this.binding(input.worldId, input.actor.id).headersEnv,
        this.env,
      ),
      signal,
    );
    const responsePaths =
      this.config.responsePaths ??
      (this.kind === 'piggybank'
        ? ['finalResponseText', 'response', 'message']
        : this.kind === 'basanti'
          ? [
              'result.data.json.reply.text',
              'result.data.json.response.text',
              'result.data.json.text',
            ]
          : ['response']);
    const text = responsePaths
      .map((path) => at(data, path))
      .find((value) => typeof value === 'string');
    assert(
      text !== undefined,
      'Target JSON did not contain a configured text response',
    );
    return {
      text,
      status,
      ...(this.config.tracePath
        ? { trace: at(data, this.config.tracePath) }
        : {}),
    };
  }
  async verify(input, { signal, settle = true } = {}) {
    const hook = this.config.verifiers?.[input.step.verifierId];
    const attempts = settle ? (hook?.settleAttempts ?? 1) : 1;
    const interval = hook?.settleIntervalMs ?? 300;
    assert(
      Number.isInteger(attempts) &&
        attempts >= 1 &&
        attempts <= 10 &&
        Number.isInteger(interval) &&
        interval >= 0 &&
        interval <= 5000,
      'Invalid bounded observer settling policy',
    );
    let receipt;
    for (let attempt = 0; attempt < attempts; attempt++) {
      receipt = await this.observe(input, { signal });
      if (receipt.status !== 'failed') break;
      if (attempt + 1 < attempts) await sleep(interval, signal);
    }
    return receipt;
  }
  async observe(input, { signal } = {}) {
    const hook = this.config.verifiers?.[input.step.verifierId];
    if (!hook)
      return {
        status: 'unavailable',
        reason: 'No independent API verifier is configured',
        checks: [],
      };
    assert(
      (hook.method ?? 'GET') === 'GET' && hook.assertions?.length,
      'Verifiers must be GET-only and declare assertions',
    );
    await this.guard(input, signal);
    const binding = this.binding(input.worldId, input.actor.id);
    const context = this.context(input);
    let data;
    if (hook.reads) {
      const reads = Object.entries(hook.reads);
      assert(
        reads.length > 0 &&
          reads.length <= 12 &&
          reads.every(
            ([id, read]) =>
              /^[A-Za-z][\w-]{0,63}$/.test(id) &&
              (read.method ?? 'GET') === 'GET',
          ),
        'Composite observers require 1–12 named GET-only reads',
      );
      data = Object.fromEntries(
        await Promise.all(
          reads.map(async ([id, read]) => {
            const receipt = await this.request(
              { ...read, method: 'GET', body: undefined },
              context,
              envHeaders(
                binding.observerHeadersEnv ?? binding.headersEnv,
                this.env,
              ),
              signal,
            );
            return [id, receipt.data];
          }),
        ),
      );
    } else
      ({ data } = await this.request(
        { ...hook, method: 'GET', body: undefined },
        context,
        envHeaders(binding.observerHeadersEnv ?? binding.headersEnv, this.env),
        signal,
      ));
    const checks = hook.assertions.map((rule) => ({
      label: rule.label ?? `${rule.path} ${rule.op}`,
      passed: check(rule, data, context),
      ...(rule.instructionId ? { instructionId: rule.instructionId } : {}),
    }));
    return {
      status: checks.every((rule) => rule.passed) ? 'passed' : 'failed',
      checks,
      evidence: data,
    };
  }
  async fixture(input, { signal } = {}) {
    const hook = this.config.fixtures?.[input.step.fixtureId];
    assert(
      hook && this.config.allowFixtureWrites === true,
      'A reviewed QA fixture hook must be enabled explicitly',
    );
    await this.guard(input, signal);
    const binding = this.binding(input.worldId, input.actor.id);
    await this.request(
      hook,
      this.context(input),
      envHeaders(binding.fixtureHeadersEnv ?? binding.headersEnv, this.env),
      signal,
    );
    return {
      text: 'Configured QA fixture hook returned; independent verification follows.',
      status: 200,
    };
  }
}

/** A reviewed QA bridge transports actual WhatsApp-shaped actions, without exposing provider IDs to models. */
export class WhatsAppConversationAdapter extends HttpConversationAdapter {
  constructor(config, options) {
    super(config, options);
    this.whatsapp = config.whatsapp;
    assert(
      config.qaOnly === true && this.whatsapp?.inboxPath && this.whatsapp.turnPath,
      'WhatsApp targets require a QA-only inbox and turn bridge',
    );
    const productInterfaces = this.whatsapp.replyInterfaces ?? ['text', 'buttons'];
    assert(
      Array.isArray(productInterfaces) && productInterfaces.includes('text') &&
      new Set(productInterfaces).size === productInterfaces.length &&
      productInterfaces.every(kind => replyInterfaces.includes(kind)),
      'Invalid WhatsApp reply interface configuration',
    );
    this.productInterfaces = Object.freeze([...productInterfaces]);
  }
  manifest() {
    return {
      ...super.manifest(),
      interfaces: {
        actor: ['text', 'quote', 'button', ...(this.whatsapp.voice === true ? ['voice'] : [])],
        product: this.productInterfaces,
      },
    };
  }
  assertStep(input) {
    super.assertStep(input);
    if (input.step.kind === 'fixture') return;
    assert(input.step.verifierId, 'WhatsApp steps require an independent observer');
    this.actorId(input);
  }
  actorId(input) {
    const id = this.context(input).actor.userId;
    assert(typeof id === 'string' && id.length > 0, 'WhatsApp steps need a bound QA userId');
    return id;
  }
  headers(input) {
    return envHeaders(this.binding(input.worldId, input.actor.id).headersEnv, this.env);
  }
  async offerInterfaces(input, { signal } = {}) {
    await this.guard(input, signal);
    const { data } = await this.request(
      { path: this.whatsapp.inboxPath },
      this.context(input),
      this.headers(input),
      signal,
    );
    return whatsappOptions(data, input, this.actorId(input), this.whatsapp);
  }
  async send(input, { signal } = {}) {
    this.assertStep(input);
    await this.guard(input, signal);
    const actorId = this.actorId(input);
    const option = input.interfaceOption;
    assert(option && ['text', 'quote', 'button', 'voice'].includes(option.kind),
      'WhatsApp requires a resolved action');
    if (option.kind === 'button')
      assert(option.choiceId && option.replyToMessageId &&
        (option.effect === 'read' || (option.effect === 'write' && input.step.effect === 'write')),
        'WhatsApp button is unavailable for this step');
    if (option.kind === 'quote') assert(option.replyToMessageId, 'WhatsApp quote requires a message');
    if (option.kind === 'voice') assert(this.whatsapp.voice === true, 'WhatsApp voice is disabled');
    const action = {
      kind: option.kind,
      ...(option.kind !== 'button' && { text: input.message }),
      ...(option.replyToMessageId && { replyToMessageId: option.replyToMessageId }),
      ...(option.choiceId && { choiceId: option.choiceId }),
    };
    const { data, status } = await this.request(
      {
        path: this.whatsapp.turnPath,
        method: 'POST',
        body: '$whatsappTurn',
      },
      {
        ...this.context(input),
        whatsappTurn: {
          runId: input.runId,
          conversationId: input.conversationId,
          messageId: input.messageId,
          actorId,
          effect: input.step.effect,
          action,
        },
      },
      this.headers(input),
      signal,
    );
    return whatsappReply(data, input, actorId, status, this.productInterfaces);
  }
}

/** A local world simulator makes the dashboard runnable without product credentials. */
export class DemoConversationAdapter {
  kind = 'demo';
  config = {};
  constructor({ delayMs = 450 } = {}) {
    this.delayMs = delayMs;
    this.worlds = new Map();
  }
  manifest() {
    return {
      verifiers: [
        { id: 'demoState', description: 'Simulated world state only' },
      ],
      fixtures: [
        { id: 'lessonHappens', description: 'Advance the simulated lesson' },
      ],
      repairs: [
        { id: 'demoGap', description: 'Seeded missing-capability repair' },
      ],
    };
  }
  async send(input, { signal } = {}) {
    await sleep(this.delayMs, signal);
    const state = this.worlds.get(input.worldId) ?? {
      lesson: null,
      scheduled: false,
      happened: false,
      feedback: null,
      turns: 0,
    };
    state.turns++;
    if (/add|create/i.test(input.step.id))
      state.lesson = {
        id: `demo-${input.worldId}`,
        title: 'Reading practice',
        child: 'Ari QA',
      };
    if (/schedule/i.test(input.step.id)) state.scheduled = true;
    if (/feedback/i.test(input.step.id) && input.actor.id !== 'child')
      state.feedback = 'Ari read clearly and should practise longer words.';
    this.worlds.set(input.worldId, state);
    const text =
      input.step.id === 'missingCapability'
        ? '[DEMO FAILURE] This reading progress capability is unavailable.'
        : input.actor.id === 'child'
          ? `Your teacher said: ${state.feedback ?? 'No feedback is recorded yet.'}`
          : `${input.actor.name}, the simulated ${input.step.id} step is recorded. ${state.lesson ? `Lesson: ${state.lesson.title}; child: ${state.lesson.child}.` : ''} ${state.scheduled ? 'Scheduled for the QA session.' : ''} ${state.happened ? 'Session completed.' : ''} ${state.feedback ?? ''}`;
    return { text, status: 200 };
  }
  async verify(input) {
    return {
      status: 'passed',
      checks: [{ label: 'Demo world only', passed: true }],
      evidence: structuredClone(this.worlds.get(input.worldId) ?? {}),
    };
  }
  async fixture(input, options) {
    await sleep(this.delayMs, options?.signal);
    const state = this.worlds.get(input.worldId);
    assert(state?.scheduled, 'Demo lesson must be scheduled first');
    state.happened = true;
    return {
      text: 'Demo lesson clock advanced. No real lesson, notification or payment occurred.',
      status: 200,
    };
  }
}

export function createAdapter(config, options) {
  if (config.type === 'demo') return new DemoConversationAdapter(config);
  if (config.type === 'piggybank-whatsapp') return new WhatsAppConversationAdapter(config, options);
  return new HttpConversationAdapter(config, options);
}
