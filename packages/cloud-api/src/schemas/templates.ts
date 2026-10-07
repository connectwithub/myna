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
  /** The variable's name, as in `{{first_name}}`. */
  param_name: z.string(),
  /** A sample value for Meta's review. */
  example: z.string(),
});

/** Header: text, media (`IMAGE`, `VIDEO`, `DOCUMENT`) or `LOCATION`. */
const HeaderComponentSchema = z.looseObject({
  /** `HEADER`. */
  type: z.literal('HEADER'),
  /** `TEXT`, `IMAGE`, `VIDEO`, `DOCUMENT` or `LOCATION`. */
  format: z.string().optional(),
  /** Text of a `TEXT` header. */
  text: z.string().optional(),
  /** Samples for the header's variable or media, for Meta's review. */
  example: z
    .looseObject({
      /** A sample value for a positional `{{1}}` in a text header. */
      header_text: z.array(z.string()).optional(),
      /** A sample value for a named variable in a text header. */
      header_text_named_params: z.array(NamedExampleSchema).optional(),
      /** Sample media: an upload handle on create, a media URL when read back. */
      header_handle: z.array(z.string()).optional(),
    })
    .optional(),
});

/** Body: the main text, with `{{1}}` or `{{name}}` variables. */
const BodyComponentSchema = z.looseObject({
  /** `BODY`. */
  type: z.literal('BODY'),
  /** The message text, with its variables. */
  text: z.string(),
  /** Sample values for the variables, for Meta's review. */
  example: z
    .looseObject({
      /** One list of sample values, in variable order. */
      body_text: z.array(z.array(z.string())).optional(),
      /** A sample value per named variable. */
      body_text_named_params: z.array(NamedExampleSchema).optional(),
    })
    .optional(),
});

/** Footer: a line of small text under the body. */
const FooterComponentSchema = z.looseObject({
  /** `FOOTER`. */
  type: z.literal('FOOTER'),
  /** The footer text. */
  text: z.string(),
});

/** A button that sends its text back as a reply. */
const QuickReplyButtonSchema = z.looseObject({
  /** `QUICK_REPLY`. */
  type: z.literal('QUICK_REPLY'),
  /** The button label. */
  text: z.string(),
});

/** A button that opens a URL. */
const UrlButtonSchema = z.looseObject({
  /** `URL`. */
  type: z.literal('URL'),
  /** The button label. */
  text: z.string(),
  /** May end in one `{{1}}` variable. */
  url: z.string(),
  /** A sample URL with the variable filled, for Meta's review. */
  example: z.array(z.string()).optional(),
});

/** A button that calls a phone number. */
const PhoneNumberButtonSchema = z.looseObject({
  /** `PHONE_NUMBER`. */
  type: z.literal('PHONE_NUMBER'),
  /** The button label. */
  text: z.string(),
  /** The number to call, in international format. */
  phone_number: z.string(),
});

/** A button that copies a code, such as a coupon. */
const CopyCodeButtonSchema = z.looseObject({
  /** `COPY_CODE`. */
  type: z.literal('COPY_CODE'),
  /** The button label, when Meta reports one. */
  text: z.string().optional(),
  /** The sample code. */
  example: z.union([z.string(), z.array(z.string())]).optional(),
});

/** A button that opens a flow. */
const FlowButtonSchema = z.looseObject({
  /** `FLOW`. */
  type: z.literal('FLOW'),
  /** The button label. */
  text: z.string(),
  /** The flow the button opens. */
  flow_id: z.union([z.string(), z.number()]).optional(),
  /** `navigate` or `data_exchange`. */
  flow_action: z.string().optional(),
  /** The first screen, for a `navigate` flow. */
  navigate_screen: z.string().optional(),
});

/** Authentication templates: copy-code, one-tap or zero-tap one-time passwords. */
const OtpButtonSchema = z.looseObject({
  /** `OTP`. */
  type: z.literal('OTP'),
  /** `COPY_CODE`, `ONE_TAP` or `ZERO_TAP`. */
  otp_type: z.string(),
  /** The button label, when Meta reports one. */
  text: z.string().optional(),
});

/** Any button type Myna does not model, or a known one in a shape it does not expect. */
const OtherButtonSchema = z.looseObject({
  /** Meta's name for the button type. */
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

/** Buttons: always the last component. */
const ButtonsComponentSchema = z.looseObject({
  /** `BUTTONS`. */
  type: z.literal('BUTTONS'),
  /** The buttons, in the order they show. */
  buttons: z.array(TemplateButtonSchema),
});

/** Any component type Myna does not model (carousels, offers, …), or a known one in another shape. */
const OtherComponentSchema = z.looseObject({
  /** Meta's name for the component type. */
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
  /** The template id. Each language of a name has its own. */
  id: z.string().min(1),
  /** The template name, shared by its languages. */
  name: z.string(),
  /** Language and locale code, e.g. `en_US`. */
  language: z.string(),
  /** Review status, e.g. `APPROVED`, `PENDING`, `REJECTED` or `PAUSED`. */
  status: z.string(),
  /** `UTILITY`, `MARKETING` or `AUTHENTICATION`. */
  category: z.string(),
  /** `POSITIONAL` or `NAMED` variables. */
  parameter_format: z.string().optional(),
  /** Header, body, footer and buttons, as Meta stores them. */
  components: z.array(TemplateComponentSchema),
  /** On every template Meta returns at Graph v25.0, `false` in the recordings; Myna does not act on it. */
  disable_ios_autofill: z.boolean().optional(),
  /** On every template Meta returns at Graph v25.0, `false` in the recordings; Myna does not act on it. */
  is_primary_device_delivery_only: z.boolean().optional(),
});

/**
 * A message template as Meta returns it, unknown fields included.
 *
 * @useDeclaredType
 */
export type MessageTemplate = z.output<typeof MessageTemplateSchema>;

/** One page of `GET /{business-account-id}/message_templates`, with Graph cursor paging. */
export const TemplateListPageSchema = z.looseObject({
  /** The templates on this page. */
  data: z.array(MessageTemplateSchema),
  /** Absent on an empty page. */
  paging: z
    .looseObject({
      /** Where this page starts and ends. */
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
      /** Present only when a page comes before this one. */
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

/**
 * A new template in Meta's wire format: name, language, category and components.
 *
 * @useDeclaredType
 */
export type CreateTemplateInput = z.input<typeof CreateTemplateRequestSchema>;

/** Body of a successful template create. */
export const CreateTemplateResponseSchema = z.looseObject({
  /** The new template's id. */
  id: z.string().min(1),
  /** Usually `PENDING` while Meta reviews the template. */
  status: z.string(),
  /** The category Meta assigned, which can differ from the one asked for. */
  category: z.string(),
});

/**
 * The id Meta gave a new template, with its review status and category.
 *
 * @useDeclaredType
 */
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

/**
 * The complete component list of an edited template, and optionally a new category.
 *
 * @useDeclaredType
 */
export type EditTemplateInput = z.input<typeof EditTemplateRequestSchema>;
