/**
 * Length limits from Meta's Messages reference. Kept in one place so schemas,
 * helpers and the simulator cannot drift apart.
 */
export const LIMITS = {
  textBody: 4096,
  caption: 1024,
  callbackData: 512,
} as const;
