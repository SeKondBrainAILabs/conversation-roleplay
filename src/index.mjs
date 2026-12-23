/** Public embedding interface for product CI and custom adapters. */
export { CampaignRun } from './engine.mjs';
export { compileRegression } from './regression.mjs';
export { RunStore } from './store.mjs';
export {
  KoraOneIncidentClient,
  capabilityIncident,
  incidentEligible,
  validateIncidentContract,
} from './incidents.mjs';
export { JsonChatModel, DemoModel } from './model.mjs';
export {
  HttpConversationAdapter,
  WhatsAppConversationAdapter,
  DemoConversationAdapter,
  createAdapter,
} from './adapters.mjs';
export {
  HaiRepairAdapter,
  validateProposal,
  validateRepairContract,
} from './repair.mjs';
export { validateCampaign, validateGeneratedCampaign } from './contracts.mjs';
export { createLab } from './server.mjs';
export {
  CoreAiModel,
  CoreBackendClient,
  ServiceCredentials,
  createServiceStack,
} from './services.mjs';

export {
  prepareRepairAnswers,
  preflightCampaignRepairs,
  resolveProviderQuestions,
} from './clarifications.mjs';
