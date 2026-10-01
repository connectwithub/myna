/** Defaults of {@link WebhookRouterOptions} and {@link MemoryDedupeStore}. */
export const WEBHOOK_DEFAULTS = {
  /**
   * Largest request body the router reads, in bytes (4 MiB). Meta documents
   * payloads of up to 3 MB; the cap leaves headroom and is checked before the
   * signature.
   */
  maxBodyBytes: 4_194_304,
  /** How long a claimed event key blocks a redelivery, in seconds (24 hours). */
  dedupeTtlSeconds: 86_400,
  /** How long `handle()` waits for handlers before it answers, in milliseconds. */
  dispatchBudgetMs: 3_000,
  /** How many keys the in-memory store keeps before it evicts the oldest. */
  memoryStoreMaxEntries: 100_000,
} as const;

/**
 * Defaults of every {@link SimulatorOptions} field except `appSecret`. The ids
 * match the fake Graph API's defaults, so a send to the fake and the status
 * webhooks the simulator builds for it name the same phone number and account.
 */
export const SIMULATOR_DEFAULTS = {
  /** The fake Graph API's phone-number id. */
  phoneNumberId: '100000000000001',
  /** The fake Graph API's business account id. */
  businessAccountId: '200000000000001',
  /** The business number in webhook form: digits only. */
  displayPhoneNumber: '15550000000',
  /** The default sender of messages and recipient of statuses, digits only. */
  user: '15550001111',
  /** The default sender's profile name. */
  profileName: 'Test User',
  /** The clock payloads are stamped with. */
  now: (): Date => new Date(),
  /** Write every non-ASCII character as a `\uXXXX` escape before signing. */
  escapeNonAscii: true,
  /** Deliver only to loopback hosts. */
  allowRemote: false,
} as const;
