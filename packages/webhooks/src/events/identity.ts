import type { InboundContact, InboundMessage, SendTarget } from '@mynakit/cloud-api';

/**
 * The WhatsApp user an event is about, business-scoped user id first.
 *
 * Meta names a user by a business-scoped user id (`user_id`, `CC.` and up to
 * 128 letters and digits) in every webhook that would name their phone number,
 * and leaves the phone number out for a user with a username unless the
 * business number exchanged messages or calls with that number in the last 30
 * days. So store users under `key`, and keep both ids next to it. A send to a
 * phone number returns only the phone number (Meta leaves `user_id` out of the
 * send response then), and the first `sent` status of that message carries
 * both, which is where to link them.
 */
export interface UserIdentity {
  /** The id to store the user under: `userId` when Meta sent one, else `phone`. */
  readonly key: string;
  /** The user's business-scoped user id. */
  readonly userId: string | undefined;
  /**
   * The user's parent business-scoped user id, shared across the business
   * portfolios of one parent account. Sent only when parent ids are enabled.
   */
  readonly parentUserId: string | undefined;
  /** The user's phone number (`wa_id`), digits only, when Meta shares it. */
  readonly phone: string | undefined;
  /** The user's WhatsApp username, when they have adopted one and Meta sends it. */
  readonly username: string | undefined;
  /** The name the user set in WhatsApp, when Meta sends it. */
  readonly profileName: string | undefined;
}

/**
 * A user's ids before and after they changed their phone number, from a
 * `user_changed_number` or `user_changed_user_id` system message. A number change
 * gives the user a new business-scoped user id too. Move whatever you keyed on
 * `previous` to `current`.
 */
export interface IdentityChange {
  /**
   * `user_changed_number` when Meta can share the new phone number,
   * `user_changed_user_id` when it can report only the new business-scoped
   * user id.
   */
  readonly type: 'user_changed_number' | 'user_changed_user_id';
  /**
   * The ids before the change: `previous_user_id` and `previous_parent_user_id`
   * of `system`, and the message's `from`.
   */
  readonly previous: Pick<UserIdentity, 'userId' | 'parentUserId' | 'phone'>;
  /**
   * The ids after the change: `user_id`, `parent_user_id` and `wa_id` of
   * `system`. `phone` is usually `undefined` for `user_changed_user_id`, whose
   * new number Meta cannot share.
   */
  readonly current: Pick<UserIdentity, 'userId' | 'parentUserId' | 'phone'>;
}

/** The value, or `undefined` for an empty string. */
function present(value: string | undefined): string | undefined {
  return value === '' ? undefined : value;
}

/**
 * The {@link UserIdentity} for a user's ids, with `key` set to `userId` when
 * there is one and to `phone` otherwise. An empty string counts as absent.
 *
 * @returns `undefined` when there is neither a `userId` nor a `phone`.
 */
export function identifyUser(ids: Partial<Omit<UserIdentity, 'key'>>): UserIdentity | undefined {
  const userId = present(ids.userId);
  const phone = present(ids.phone);
  const key = userId ?? phone;
  if (key === undefined) return undefined;
  return {
    key,
    userId,
    parentUserId: present(ids.parentUserId),
    phone,
    username: present(ids.username),
    profileName: present(ids.profileName),
  };
}

/**
 * Where to send a message to `user`, for any `wa.messages.send*` call:
 * `{ to: phone }` when the phone number is known, else `{ recipient: userId }`.
 *
 * The phone number comes first on purpose. For a user who has adopted a
 * username, Meta includes the phone number in webhooks only while the business
 * number has messaged or called that number, or received a message or call
 * from it, in the last 30 days (or the user is in the business's contact book).
 * Sending to the phone number keeps it inside that window, so later webhooks
 * keep carrying it. A user Meta names only by a business-scoped user id is sent
 * to by that id.
 *
 * ```ts
 * router.on('message.text', async (event) => {
 *   if (event.user) await wa.messages.sendText({ ...sendTargetOf(event.user), body: 'Hi' });
 * });
 * ```
 */
export function sendTargetOf(user: UserIdentity): SendTarget {
  if (user.phone !== undefined) return { to: user.phone };
  return { recipient: user.userId ?? user.key };
}

/**
 * The entry of `contacts` for the user an item names by `phone` and `userId`:
 * the one whose `wa_id` equals `phone` or whose `user_id` equals `userId`, else
 * the only entry, unless its `user_id` names someone else; else `undefined`. A
 * user's `wa_id` and phone number can differ, so with several entries and no
 * match nothing is guessed.
 */
export function contactFor(
  contacts: ReadonlyArray<InboundContact>,
  phone: string | undefined,
  userId: string | undefined,
): InboundContact | undefined {
  const match = contacts.find(
    (contact) =>
      (phone !== undefined && contact.wa_id === phone) ||
      (userId !== undefined && contact.user_id === userId),
  );
  if (match !== undefined) return match;
  const only = contacts.length === 1 ? contacts[0] : undefined;
  const contradicts =
    userId !== undefined && only?.user_id !== undefined && only.user_id !== userId;
  return contradicts ? undefined : only;
}

/**
 * The user an item names by `ids`, each id the item leaves out taken from its
 * `contacts` entry, and the username and profile name taken from that entry.
 */
export function userOf(
  ids: Pick<UserIdentity, 'userId' | 'parentUserId' | 'phone'>,
  contact: InboundContact | undefined,
): UserIdentity | undefined {
  return identifyUser({
    userId: present(ids.userId) ?? contact?.user_id,
    parentUserId: present(ids.parentUserId) ?? contact?.parent_user_id,
    phone: present(ids.phone) ?? contact?.wa_id,
    username: contact?.profile?.username,
    profileName: contact?.profile?.name,
  });
}

/** The identity change a system message reports, or `undefined` for any other system message. */
export function identityChangeOf(
  message: Extract<InboundMessage, { type: 'system' }>,
): IdentityChange | undefined {
  const { system } = message;
  const type = system?.type;
  if (system === undefined || (type !== 'user_changed_number' && type !== 'user_changed_user_id')) {
    return undefined;
  }
  return {
    type,
    previous: {
      userId: system.previous_user_id,
      parentUserId: system.previous_parent_user_id,
      phone: message.from,
    },
    current: { userId: system.user_id, parentUserId: system.parent_user_id, phone: system.wa_id },
  };
}
