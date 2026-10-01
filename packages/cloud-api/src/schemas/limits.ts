/**
 * Length and count caps from Meta's public references. Kept in one place so
 * schemas, helpers and the simulator cannot drift apart. Lengths are in
 * characters; each group names the page it comes from.
 */
export const LIMITS = {
  // Messages reference
  textBody: 4096,
  caption: 1024,
  callbackData: 512,

  // Interactive reply buttons messages; Interactive Call-to-Action URL Button Messages
  /** Text header of a reply-buttons, list or CTA URL message. */
  interactiveHeaderText: 60,
  /** Body of a reply-buttons or CTA URL message. A list body has its own cap, {@link LIMITS.listBody}. */
  interactiveBody: 1024,
  interactiveFooter: 60,
  replyButtons: 3,
  replyButtonTitle: 20,
  replyButtonId: 256,
  ctaUrlDisplayText: 20,

  // Interactive list messages
  listBody: 4096,
  listButtonText: 20,
  listSections: 10,
  listSectionTitle: 24,
  /** Rows across all sections together, not per section. */
  listRows: 10,
  listRowId: 200,
  listRowTitle: 24,
  listRowDescription: 72,

  // Template fundamentals
  templateName: 512,

  // Business profiles (business phone numbers)
  profileAbout: 139,
  profileAddress: 256,
  profileDescription: 512,
  profileEmail: 128,
  profileWebsites: 2,
  profileWebsite: 256,
} as const;
