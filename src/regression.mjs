/** Offline only. There is deliberately no campaign runner or product adapter here. */
import { validateCampaign } from './contracts.mjs';
import { assert, clone } from './util.mjs';
import { scopedRubric } from './rubric.mjs';

function requireBrief(value) {
  if (value === null || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    assert(
      !/^(?:transcript|history|conversationHistory|messages|events|messageId|conversationId|inFlight|instructionResults|judgment|verification|startedAt|finishedAt|replayed)$/i.test(
        key,
      ),
      'Use an independently authored synthetic campaign without run history',
    );
    requireBrief(child);
  }
}

export function compileRegression(campaign, draft, scenarioId, stepId) {
  requireBrief(campaign);
  validateCampaign(campaign);
  // Preserve all original fields, including the absence of optional settings.
  // The normalized copy is used only for validation.
  const out = clone(campaign);
  const scenario = out.scenarios.find((s) => s.id === scenarioId);
  const step = scenario?.steps.find((s) => s.id === stepId);
  assert(step, 'Choose an existing scenario and step');
  assert(
    !Object.hasOwn(step, 'reviewRubric'),
    'A review already exists on this step',
  );
  step.reviewRubric = scopedRubric(draft, campaign.target, scenarioId, step);
  validateCampaign(out);
  return out;
}
