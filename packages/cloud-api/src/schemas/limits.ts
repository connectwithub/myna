/**
 * Length and count caps from Meta's public references. Kept in one place so
 * schemas, helpers and the simulator cannot drift apart. Lengths are in
 * characters; each group names the page it comes from.
 */
export const LIMITS = {
  // Messages reference
  /** Body of a text message. */
  textBody: 4096,
  /** Caption of an image, video or document message. */
  caption: 1024,
  /** `biz_opaque_callback_data` on any message. */
  callbackData: 512,

  // Interactive reply buttons messages; Interactive Call-to-Action URL Button Messages
  /** Text header of a reply-buttons, list or CTA URL message. */
  interactiveHeaderText: 60,
  /** Body of a reply-buttons or CTA URL message. A list body has its own cap, {@link LIMITS.listBody}. */
  interactiveBody: 1024,
  /** Footer of a reply-buttons, list or CTA URL message. */
  interactiveFooter: 60,
  /** Reply buttons in one message (at least one). */
  replyButtons: 3,
  /** Title of a reply button. */
  replyButtonTitle: 20,
  /** Id of a reply button. */
  replyButtonId: 256,
  /** Label of the CTA URL button. */
  ctaUrlDisplayText: 20,

  // Interactive list messages
  /** Body of a list message. */
  listBody: 4096,
  /** Label of the button that opens the list. */
  listButtonText: 20,
  /** Sections in one list. */
  listSections: 10,
  /** Title of a list section. */
  listSectionTitle: 24,
  /** Rows across all sections together, not per section. */
  listRows: 10,
  /** Id of a list row. */
  listRowId: 200,
  /** Title of a list row. */
  listRowTitle: 24,
  /** Description of a list row. */
  listRowDescription: 72,

  // Contacts messages
  /** Contact cards in one contacts message. */
  contactsPerMessage: 257,

  // Template fundamentals
  /** Name of a message template. */
  templateName: 512,

  // Business profiles (business phone numbers)
  /** The profile's About text (at least one character). */
  profileAbout: 139,
  /** The profile's address. */
  profileAddress: 256,
  /** The profile's description. */
  profileDescription: 512,
  /** The profile's contact email. */
  profileEmail: 128,
  /** Websites on the profile. */
  profileWebsites: 2,
  /** One website URL on the profile. */
  profileWebsite: 256,
} as const;
