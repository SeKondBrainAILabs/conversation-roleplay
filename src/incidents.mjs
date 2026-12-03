/** Kora One owns the capability map and durable HAI queue. This client never repairs product code. */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { assert, isObject, jsonRequest, now } from './util.mjs';

const ids = (value) =>
  typeof value === 'string' && /^[a-z][a-z0-9_.-]{0,127}$/.test(value);
export function validateIncidentContract(value) {
  assert(
    isObject(value) && ['piggybank', 'basanti'].includes(value.product),
    'Incident needs a configured product',
  );
  assert(
    Object.keys(value).every((key) =>
      [
        'product',
        'platformRole',
        'roleIds',
        'incidentType',
        'reasonCode',
        'caseId',
        'skillId',
        'apiId',
      ].includes(key),
    ),
    'Unsupported incident authority or context',
  );
  assert(
    ids(value.platformRole) &&
      Array.isArray(value.roleIds) &&
      value.roleIds.length > 0 &&
      value.roleIds.length <= 10 &&
      value.roleIds.every(ids),
    'Incident needs configured platform and registry roles',
  );
  assert(
    value.incidentType === 'eval_failed',
    'QA reporters may submit evaluated failures only',
  );
  assert(
    ids(value.reasonCode) &&
      value.reasonCode.length <= 96,
    'Invalid incident classification',
  );
  for (const key of ['caseId', 'skillId', 'apiId'])
    assert(
      value[key] === undefined || ids(value[key]),
      'Invalid capability map reference',
    );
  return value;
}

export function incidentEligible(step) {
  return (
    step.status === 'failed' &&
    !step.error &&
    !step.errorSource &&
    !step.transcript?.some((turn) =>
      turn.interfaceJudgment && turn.interfaceJudgment.actor.verdict !== 'pass'
    ) &&
    ((step.verification?.status === 'failed' &&
      step.verification.checks?.some((item) => item.passed === false)) ||
      (step.judgment?.verdict === 'fail' &&
        [
          'missing_capability',
          'effect_mismatch',
          'context_loss',
          'unsupported_claim',
          'provider_unavailable',
        ].includes(step.judgment.category))) &&
    step.judgment?.category !== 'policy_denial' &&
    !step.instructionResults?.some((item) => item.status === 'invalid_request')
  );
}

export function capabilityIncident(input) {
  const contract = validateIncidentContract(input.contract);
  assert(
    input.product === contract.product &&
      input.platformRole === contract.platformRole,
    'Incident binding differs from authenticated platform role/product',
  );
  assert(
    incidentEligible(input.step),
    'Only an evaluated product failure may become a HAI incident',
  );
  assert(
    typeof input.sourceRevision === 'string' &&
      /^[a-f0-9]{40,64}$/.test(input.sourceRevision),
    'Incident evidence needs the exact tested source revision',
  );
  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify([input.runId, input.scenarioId, input.step.id, contract]),
    )
    .digest('hex');
  const failedCheckCount =
    input.step.verification?.checks?.filter((item) => item.passed === false)
      .length ?? 0;
  const verificationFailed = input.step.verification?.status === 'failed';
  const judgmentFailed = input.step.judgment?.verdict === 'fail';
  const evaluationSource =
    verificationFailed && judgmentFailed
      ? 'combined'
      : verificationFailed
        ? 'api_readback'
        : 'conversation_judge';
  const evidenceDigest = createHash('sha256')
    .update(
      JSON.stringify({
        evaluationSource,
        failedCheckCount,
        judgmentCategory: judgmentFailed
          ? input.step.judgment.category
          : null,
        judgmentVerdict: judgmentFailed ? 'fail' : null,
        verificationStatus: input.step.verification?.status ?? null,
      }),
    )
    .digest('hex');
  return {
    fingerprint,
    body: {
      source_product: contract.product,
      role_ids: [...contract.roleIds],
      incident_type: contract.incidentType,
      reason_code: contract.reasonCode,
      ...(contract.caseId && { case_id: contract.caseId }),
      ...(contract.skillId && { skill_id: contract.skillId }),
      ...(contract.apiId && { api_id: contract.apiId }),
      trace_id: `trace.roleplay.${fingerprint}`,
      safe_context: {
        adapter: 'conversation-roleplay',
        component: 'conversation_evaluation',
        schema_version: '1',
        completion_state: 'failed',
        environment: 'test',
        eval_id: `trace.roleplay.${fingerprint}`,
        evaluation_source: evaluationSource,
        evaluation_verdict: 'fail',
        evidence_digest: evidenceDigest,
        effect_verified: false,
        failed_check_count: failedCheckCount,
        source_revision: input.sourceRevision,
        error_class:
          verificationFailed
            ? 'effect_mismatch'
            : input.step.judgment.category,
      },
    },
  };
}

export function preflightIncidentContracts(campaign, adapter, client) {
  for (const scenario of campaign.scenarios)
    for (const step of scenario.steps) {
      if (!step.incidentContractId) continue;
      const contract = validateIncidentContract(
        adapter.config?.incidentContracts?.[step.incidentContractId],
      );
      assert(
        adapter.kind !== 'demo' &&
          client?.config?.enabled === true &&
          client.config.contractVerified === true,
        'HAI-led campaigns need the reviewed Kora One incident service enabled',
      );
      assert(
        contract.product === campaign.target &&
          contract.platformRole ===
            adapter.binding(scenario.worldId, step.actorId).context?.role,
        'Incident contract does not match the bound platform actor',
      );
      assert(
        typeof adapter.sourceRevision === 'string' &&
          /^[a-f0-9]{40,64}$/.test(adapter.sourceRevision),
        'HAI-led campaigns need the exact tested product source revision',
      );
    }
}

export class KoraOneIncidentClient {
  constructor(
    config,
    coreBackend,
    { fetchImpl, getHeaders, getClientId } = {},
  ) {
    this.config = config;
    this.coreBackend = coreBackend;
    this.fetchImpl = fetchImpl;
    this.getHeaders = getHeaders;
    this.getClientId = getClientId;
    this.attempts = new Map();
  }
  report(input) {
    if (!this.config?.enabled)
      return Promise.resolve({ status: 'disabled', effectVerified: false });
    if (!incidentEligible(input.step))
      return Promise.resolve({ status: 'not_eligible', effectVerified: false });
    const prepared = capabilityIncident(input);
    const previous = input.step.incident;
    if (
      [
        'submitting',
        'submission_unknown',
        'submission_rejected',
        'incident_recorded',
      ].includes(previous?.status)
    ) {
      assert(
        previous.fingerprint === prepared.fingerprint &&
          previous.sourceRevision === prepared.body.safe_context.source_revision,
        'Review the existing incident before changing its repair contract',
      );
      return Promise.resolve(structuredClone(previous));
    }
    if (!this.attempts.has(prepared.fingerprint))
      this.attempts.set(prepared.fingerprint, this.submit(input, prepared));
    return this.attempts.get(prepared.fingerprint).then((receipt) => {
      assert(
        receipt.sourceRevision === prepared.body.safe_context.source_revision,
        'Review the existing incident before changing its product revision',
      );
      return structuredClone(receipt);
    });
  }
  async transport(signal) {
    assert(
      this.config.contractVerified === true &&
        this.coreBackend &&
        this.getHeaders &&
        this.getClientId,
      'Review the Kora One contract and configure canonical service identity',
    );
    assert(
      this.config.reporterClientId === 'conversation-roleplay-feet' &&
        this.getClientId() === this.config.reporterClientId,
      'Kora One needs the dedicated conversation-roleplay-feet reporter identity',
    );
    const origin = new URL(this.config.baseUrl);
    assert(
      ['http:', 'https:'].includes(origin.protocol) &&
        !origin.username &&
        !origin.password &&
        !origin.search &&
        !origin.hash &&
        origin.pathname === '/',
      'Kora One needs an operator-configured HTTP origin',
    );
    const identity = await this.coreBackend.identity({ signal });
    assert(
      typeof identity.orgId === 'string' && identity.orgId,
      'Canonical Core organization is required',
    );
    return {
      origin,
      identity,
      headers: {
        ...(await this.getHeaders(signal)),
        'X-Organization-Id': identity.orgId,
      },
    };
  }
  async check() {
    const { origin, headers } = await this.transport();
    const product = this.config.probeProduct;
    assert(
      ['piggybank', 'basanti'].includes(product),
      'Configure the Kora One probe product',
    );
    const { data } = await jsonRequest(
      new URL(`/api/internal/capabilities/catalog?product=${product}`, origin),
      { headers, fetchImpl: this.fetchImpl, timeoutMs: 15000 },
    );
    assert(
      data.product === product &&
        typeof data.version === 'string' &&
        /^[a-f0-9]{64}$/.test(data.digest) &&
        Array.isArray(data.cases) &&
        Array.isArray(data.roles),
      'Kora One catalog does not match the reviewed contract',
    );
    return {
      reachable: true,
      catalogVersion: data.version,
      catalogDigest: data.digest,
      repairVerified: false,
    };
  }
  async reconcile(input, receipt) {
    const prepared = capabilityIncident({
      ...input,
      sourceRevision: receipt.sourceRevision,
    });
    assert(
      receipt.fingerprint === prepared.fingerprint,
      'Incident reconciliation fingerprint mismatch',
    );
    const { origin, headers, identity } = await this.transport(input.signal);
    let incident;
    let lookupFailure = null;
    try {
      const { data } = await jsonRequest(
        new URL(
          `/api/internal/capabilities/incidents/receipts/${encodeURIComponent(prepared.body.trace_id)}`,
          origin,
        ),
        {
          headers,
          signal: input.signal,
          fetchImpl: this.fetchImpl,
          timeoutMs: 15000,
        },
      );
      incident = data.incident;
    } catch (error) {
      incident = null;
      lookupFailure = Number.isInteger(error?.status)
        ? `http_${error.status}`
        : 'transport_or_schema_error';
    }
    let result;
    if (!this.correlated(incident, prepared, identity))
      result = {
        ...receipt,
        status: 'submission_unknown',
        effectVerified: false,
        reconciliationError: lookupFailure ?? 'receipt_not_found',
        reason:
          'Exact receipt readback did not produce one correlated incident. Keep quarantine; do not resubmit.',
      };
    else
      result = {
        ...receipt,
        status: 'incident_recorded',
        incidentId: incident.incident_id,
        haiDeliveryStatus: incident.hai_delivery_status,
        registryVersion: incident.registry_version,
        registryDigest: incident.registry_digest,
        effectVerified: false,
        reconciliationError: null,
        reason:
          'Correlated by GET only. No product effect or HAI repair is established.',
      };
    await input.checkpoint(structuredClone(result));
    return result;
  }
  correlated(incident, prepared, identity) {
    return (
      /^capinc_[a-f0-9]{32}$/.test(incident?.incident_id) &&
      incident.org_id === identity.orgId &&
      incident.reporter_client_id === this.config.reporterClientId &&
      incident.trace_id === prepared.body.trace_id &&
      incident.source_product === prepared.body.source_product &&
      JSON.stringify(incident.role_ids) ===
        JSON.stringify(prepared.body.role_ids) &&
      incident.case_id === (prepared.body.case_id ?? null) &&
      incident.skill_id === (prepared.body.skill_id ?? null) &&
      incident.api_id === (prepared.body.api_id ?? null) &&
      isDeepStrictEqual(incident.safe_context, prepared.body.safe_context) &&
      incident.reason_code === prepared.body.reason_code &&
      incident.incident_type === prepared.body.incident_type &&
      typeof incident.registry_version === 'string' &&
      /^[a-f0-9]{64}$/.test(incident.registry_digest)
    );
  }
  async submit(input, prepared) {
    const { origin, headers, identity } = await this.transport(input.signal);
    const receipt = {
      status: 'submitting',
      fingerprint: prepared.fingerprint,
      attempts: 1,
      at: now(),
      repairLead: 'hai',
      effectVerified: false,
      sourceRevision: prepared.body.safe_context.source_revision,
    };
    await input.checkpoint(structuredClone(receipt));
    try {
      const { status, data } = await jsonRequest(
        new URL('/api/internal/capabilities/incidents', origin),
        {
          method: 'POST',
          headers: { ...headers, 'Idempotency-Key': prepared.fingerprint },
          body: prepared.body,
          signal: input.signal,
          fetchImpl: this.fetchImpl,
          timeoutMs: 15000,
        },
      );
      const incident = data.incident;
      assert(
        status === 202 && this.correlated(incident, prepared, identity),
        'Uncorrelated Kora One incident receipt',
      );
      Object.assign(receipt, {
        status: 'incident_recorded',
        incidentId: incident.incident_id,
        haiDeliveryStatus: incident.hai_delivery_status,
        registryVersion: incident.registry_version,
        registryDigest: incident.registry_digest,
        reason:
          'Recorded for HAI. Queue delivery, a proposed patch or incident resolution does not establish a repaired product.',
      });
    } catch (error) {
      receipt.status =
        error.status >= 400 && error.status < 500
          ? 'submission_rejected'
          : 'submission_unknown';
      receipt.reason =
        'Inspect the correlated Kora One incident; never repeat an uncertain submission or product action.';
    }
    await input.checkpoint(structuredClone(receipt));
    return receipt;
  }
}
