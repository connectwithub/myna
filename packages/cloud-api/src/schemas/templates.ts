/**
 * Message template management in Meta's wire format, following Meta's
 * "Template fundamentals", "Template components" and "Template management"
 * guides, the Graph API references "WhatsApp Business Account Message Templates"
 * and "WhatsApp Message Template", and "Paginated Results" for list pages.
 *
 * Response schemas are lenient on purpose: Meta adds component types, button
 * types and template fields over time, so every object is loose and the
 * component and button unions end in a branch that accepts any `type`. Request
 * schemas check only what Myna promises to check locally (the name format and
 * that the buttons component comes last); everything else is Meta's review to make.
 */
import { z } from 'zod';
import { LIMITS } from './limits.js';

/** A named variable with its sample value, used by `NAMED` templates. */
const NamedExampleSchema = z.looseObject({
  param_name: z.string(),
  example: z.string(),
});

/** Header: text, media (`IMAGE`, `VIDEO`, `DOCUMENT`) or `LOCATION`. */
const HeaderComponentSchema = z.looseObject({
  type: z.literal('HEADER'),
  format: z.string().optional(),
  /** Text of a `TEXT` header. */
  text: z.string().optional(),
  example: z
    .looseObject({
      header_text: z.array(z.string()).optional(),
      header_text_named_params: z.array(NamedExampleSchema).optional(),
      /** Sample media: an upload handle on create, a media URL when read back. */
      header_handle: z.array(z.string()).optional(),
    })
    .optional(),
});

/** Body: the main text, with `{{1}}` or `{{name}}` variables. */
const BodyComponentSchema = z.looseObject({
  type: z.literal('BODY'),
  text: z.string(),
  example: z
    .looseObject({
      /** One list of sample values, in variable order. */
      body_text: z.array(z.array(z.string())).optional(),
      body_text_named_params: z.array(NamedExampleSchema).optional(),
    })
    .optional(),
});

const FooterComponentSchema = z.looseObject({
  type: z.literal('FOOTER'),
  text: z.string(),
});

const QuickReplyButtonSchema = z.looseObject({
  type: z.literal('QUICK_REPLY'),
  text: z.string(),
});

const UrlButtonSchema = z.looseObject({
  type: z.literal('URL'),
  text: z.string(),
  /** May end in one `{{1}}` variable. */
  url: z.string(),
  example: z.array(z.string()).optional(),
});

const PhoneNumberButtonSchema = z.looseObject({
  type: z.literal('PHONE_NUMBER'),
  text: z.string(),
  phone_number: z.string(),
});

const CopyCodeButtonSchema = z.looseObject({
  type: z.literal('COPY_CODE'),
  text: z.string().optional(),
  /** The sample code. */
  example: z.union([z.string(), z.array(z.string())]).optional(),
});

const FlowButtonSchema = z.looseObject({
  type: z.literal('FLOW'),
  text: z.string(),
  flow_id: z.union([z.string(), z.number()]).optional(),
  flow_action: z.string().optional(),
  navigate_screen: z.string().optional(),
});

/** Authentication templates: copy-code, one-tap or zero-tap one-time passwords. */
const OtpButtonSchema = z.looseObject({
  type: z.literal('OTP'),
  otp_type: z.string(),
  text: z.string().optional(),
});

/** Any button type Myna does not model, or a known one in a shape it does not expect. */
const OtherButtonSchema = z.looseObject({
  type: z.string().min(1),
});

/** One button of a `BUTTONS` component. */
const TemplateButtonSchema = z.union([
  QuickReplyButtonSchema,
  UrlButtonSchema,
  PhoneNumberButtonSchema,
  CopyCodeButtonSchema,
  FlowButtonSchema,
  OtpButtonSchema,
  OtherButtonSchema,
]);

const ButtonsComponentSchema = z.looseObject({
  type: z.literal('BUTTONS'),
  buttons: z.array(TemplateButtonSchema),
});

/** Any component type Myna does not model (carousels, offers, …), or a known one in another shape. */
const OtherComponentSchema = z.looseObject({
  type: z.string().min(1),
});

/** One component of a template, as Meta returns it. Unknown types parse through the last branch. */
const TemplateComponentSchema = z.union([
  HeaderComponentSchema,
  BodyComponentSchema,
  FooterComponentSchema,
  ButtonsComponentSchema,
  OtherComponentSchema,
]);

/**
 * The components of a template being created or edited. Meta accepts component
 * types in either letter case on writes, so the buttons rule ignores case.
 */
const TemplateComponentsInputSchema = z
  .array(TemplateComponentSchema)
  .min(1)
  .superRefine((components, ctx) => {
    const last = components.length - 1;
    components.forEach((component, index) => {
      if (index !== last && component.type.toUpperCase() === 'BUTTONS') {
        ctx.addIssue({
          code: 'custom',
          path: [index, 'type'],
          message: 'the BUTTONS component must be the last component',
        });
      }
    });
  });

/** Lowercase letters, digits and underscores, up to {@link LIMITS.templateName} characters. */
const TemplateNameSchema = z
  .string()
  .min(1)
  .max(LIMITS.templateName)
  .regex(/^[a-z0-9_]+$/, 'expected lowercase letters, digits and underscores only');

/**
 * A message template as `GET /{template-id}` and the template list return it
 * with Meta's default fields. Unknown fields, component types and button types
 * are kept as they are, so a template read here can be edited without losing
 * anything.
 */
export const MessageTemplateSchema = z.looseObject({
  id: z.string().min(1),
  name: z.string(),
  /** Language and locale code, e.g. `en_US`. */
  language: z.string(),
  /** Review status, e.g. `APPROVED`, `PENDING`, `REJECTED` or `PAUSED`. */
  status: z.string(),
  /** `UTILITY`, `MARKETING` or `AUTHENTICATION`. */
  category: z.string(),
  /** `POSITIONAL` or `NAMED` variables. */
  parameter_format: z.string().optional(),
  components: z.array(TemplateComponentSchema),
});

/** A message template as Meta returns it, unknown fields included. */
export type MessageTemplate = z.output<typeof MessageTemplateSchema>;

/** One page of `GET /{business-account-id}/message_templates`, with Graph cursor paging. */
export const TemplateListPageSchema = z.looseObject({
  data: z.array(MessageTemplateSchema),
  /** Absent on an empty page. */
  paging: z
    .looseObject({
      cursors: z
        .looseObject({
          /** Points at the first template of this page. */
          before: z.string().optional(),
          /** Points at the last template of this page; send it as `after` for the next one. */
          after: z.string().optional(),
        })
        .optional(),
      /** Present only when another page follows. */
      next: z.string().optional(),
      previous: z.string().optional(),
    })
    .optional(),
});

/**
 * Body of `POST /{business-account-id}/message_templates`. Fields Myna does not
 * name, such as `message_send_ttl_seconds` or a header sample handle inside a
 * component, are sent as given.
 */
export const CreateTemplateRequestSchema = z.looseObject({
  /** Not unique: one name holds one template per language. */
  name: TemplateNameSchema,
  /** Language and locale code, e.g. `en_US`. */
  language: z.string().min(1),
  /** `UTILITY`, `MARKETING` or `AUTHENTICATION`. */
  category: z.string().min(1),
  /** Let Meta assign the category its guidelines call for, instead of rejecting a miscategorised template. */
  allow_category_change: z.boolean().optional(),
  /** `POSITIONAL` (`{{1}}`, the default) or `NAMED` (`{{first_name}}`) variables. */
  parameter_format: z.string().optional(),
  /** Header, body, footer and buttons, with the buttons component last. A body is required by Meta. */
  components: TemplateComponentsInputSchema,
});

/** A new template in Meta's wire format: name, language, category and components. */
export type CreateTemplateInput = z.input<typeof CreateTemplateRequestSchema>;

/** Body of a successful template create. */
export const CreateTemplateResponseSchema = z.looseObject({
  id: z.string().min(1),
  /** Usually `PENDING` while Meta reviews the template. */
  status: z.string(),
  category: z.string(),
});

/** The id Meta gave a new template, with its review status and category. */
export type CreatedTemplate = z.output<typeof CreateTemplateResponseSchema>;

/**
 * Body of `POST /{template-id}`. Meta replaces the template's components with
 * this list wholesale, so it must be the complete list, not the changed parts.
 */
export const EditTemplateRequestSchema = z.looseObject({
  /** Every component of the edited template, with the buttons component last. */
  components: TemplateComponentsInputSchema,
  /** A new category. Meta does not change the category of an approved template. */
  category: z.string().min(1).optional(),
  /** How long Meta keeps trying to deliver a message sent from this template, in seconds. */
  message_send_ttl_seconds: z.number().int().optional(),
});

/** The complete component list of an edited template, and optionally a new category. */
export type EditTemplateInput = z.input<typeof EditTemplateRequestSchema>;
