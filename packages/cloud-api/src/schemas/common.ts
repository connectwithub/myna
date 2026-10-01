/**
 * Shapes shared by every Graph API edge, from Meta's Graph API "Handling Errors"
 * guide and the WhatsApp Cloud API "Error codes" page.
 */
import { z } from 'zod';

/** Body of a Graph call that reports only whether it worked, such as a delete or a mark-as-read. */
export const SuccessResponseSchema = z.looseObject({
  /** Whether Meta made the change. */
  success: z.boolean(),
});

/**
 * `{ success }`, as a delete, an edit or a mark-as-read answers.
 *
 * @useDeclaredType
 */
export type SuccessResponse = z.output<typeof SuccessResponseSchema>;

/**
 * The body of a failed Graph API call: Meta's `error` object. Unknown fields,
 * such as `is_transient`, pass through. A failed response whose body does not
 * match is treated as coming from something other than Meta (a proxy or
 * gateway), with no Meta error code.
 */
export const MetaErrorResponseSchema = z.looseObject({
  /** What went wrong. */
  error: z.looseObject({
    /** Meta's description of the error. */
    message: z.string(),
    /** Exception type, e.g. `OAuthException` or `GraphMethodException`. */
    type: z.string().optional(),
    /** Meta's error code, e.g. `190` or `131047`. */
    code: z.number(),
    /** A finer code under `code`, e.g. `33` under `100`. */
    error_subcode: z.number().optional(),
    /** WhatsApp's addition: the product and a longer explanation. */
    error_data: z
      .looseObject({
        /** `whatsapp`. */
        messaging_product: z.string().optional(),
        /** What was wrong with the request, often naming the field. */
        details: z.string().optional(),
      })
      .optional(),
    /** A title Meta suggests showing to a person. */
    error_user_title: z.string().optional(),
    /** A message Meta suggests showing to a person. */
    error_user_msg: z.string().optional(),
    /** Quote this when contacting Meta support. */
    fbtrace_id: z.string().optional(),
  }),
});

/**
 * A Graph API error response as Meta sent it, unknown fields included.
 *
 * @useDeclaredType
 */
export type MetaErrorResponse = z.output<typeof MetaErrorResponseSchema>;
