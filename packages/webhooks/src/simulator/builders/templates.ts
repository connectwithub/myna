import type {
  TemplateCategoryUpdate,
  TemplateQualityUpdate,
  TemplateStatusUpdate,
} from '@mynakit/cloud-api';
import type { BuildInput } from '../types.js';
import { type BuildContext, type Builders, envelope, numericTime, optional } from './context.js';

/** The template event names. */
type TemplateName = Extract<keyof BuildInput, `template.${string}`>;

/** Fields every template builder accepts. */
type TemplateFields = Pick<
  BuildInput['template.status'],
  'templateId' | 'templateName' | 'language'
>;

/**
 * The id the fake Graph API gives the first template it creates. Meta sends
 * template ids as numbers in these webhooks.
 */
const FIRST_TEMPLATE_ID = 400_000_000_000_001;

const ONE_DAY_SECONDS = 86_400;

/** The template's id, name and language, as every template update names them. */
function template(input: TemplateFields) {
  return {
    message_template_id: input.templateId ?? FIRST_TEMPLATE_ID,
    message_template_name: input.templateName ?? 'order_update',
    message_template_language: input.language ?? 'en_US',
  };
}

/** One builder per template event name. */
export const templateBuilders: Builders<TemplateName> = {
  'template.status': (context, input) => {
    const update: TemplateStatusUpdate = {
      event: input.event ?? 'APPROVED',
      ...template(input),
      reason: input.reason ?? 'NONE',
    };
    return envelope(
      context,
      'message_template_status_update',
      update,
      numericTime(input.time, context),
    );
  },

  'template.quality': (context, input) => {
    const update: TemplateQualityUpdate = {
      previous_quality_score: input.previousScore ?? 'GREEN',
      new_quality_score: input.newScore ?? 'YELLOW',
      ...template(input),
    };
    return envelope(
      context,
      'message_template_quality_update',
      update,
      numericTime(input.time, context),
    );
  },

  'template.category': (context, input) => {
    const time = numericTime(input.time, context);
    return envelope(
      context,
      'template_category_update',
      categoryUpdate(context, input, time),
      time,
    );
  },
};

/**
 * A category update. With `correctCategory` or `effectiveAt` it is Meta's
 * notice a day ahead of a change; otherwise it reports a completed change from
 * `previousCategory` (default `UTILITY`) to `newCategory` (default `MARKETING`).
 */
function categoryUpdate(
  context: BuildContext,
  input: BuildInput['template.category'],
  time: number,
): TemplateCategoryUpdate {
  const notice = input.correctCategory !== undefined || input.effectiveAt !== undefined;
  if (notice) {
    return {
      ...template(input),
      new_category: input.newCategory ?? 'UTILITY',
      ...optional('previous_category', input.previousCategory),
      correct_category: input.correctCategory ?? 'MARKETING',
      category_update_timestamp:
        input.effectiveAt === undefined
          ? time + ONE_DAY_SECONDS
          : numericTime(input.effectiveAt, context),
    };
  }
  return {
    ...template(input),
    previous_category: input.previousCategory ?? 'UTILITY',
    new_category: input.newCategory ?? 'MARKETING',
  };
}
