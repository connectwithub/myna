import { z } from 'zod';

/** Body of a Graph call that reports only whether it worked, such as a delete or a mark-as-read. */
export const SuccessResponseSchema = z.looseObject({
  success: z.boolean(),
});

export type SuccessResponse = z.output<typeof SuccessResponseSchema>;
