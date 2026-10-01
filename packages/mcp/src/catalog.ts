import type { Catalog } from './context.js';
import { diagnoseFailedSendPrompt } from './prompts/diagnose.js';
import { draftTemplatePrompt } from './prompts/draft-template.js';
import { resources } from './resources/index.js';
import { accountTools } from './tools/account.js';
import { doctorTool } from './tools/doctor.js';
import { mediaTools } from './tools/media.js';
import { messageTools } from './tools/messages.js';
import { simulatorTools } from './tools/simulator.js';
import { templateTools } from './tools/templates.js';

/** Every tool, resource and prompt the package serves. */
export const DEFAULT_CATALOG: Catalog = Object.freeze({
  tools: Object.freeze([
    doctorTool,
    ...messageTools,
    ...mediaTools,
    ...templateTools,
    ...accountTools,
    ...simulatorTools,
  ]),
  resources: Object.freeze([...resources]),
  prompts: Object.freeze([draftTemplatePrompt, diagnoseFailedSendPrompt]),
});
