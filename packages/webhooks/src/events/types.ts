import type {
  AccountUpdate,
  BusinessUsernameUpdate,
  Conversation,
  DeliveryStatus,
  ErrorCategory,
  InboundContact,
  InboundMessage,
  MessageStatus,
  PhoneNumberNameUpdate,
  PhoneNumberQualityUpdate,
  Pricing,
  Referral,
  TemplateCategoryUpdate,
  TemplateQualityUpdate,
  TemplateStatusUpdate,
  UserPreferencesUpdate,
  ValidationIssue,
  WebhookError,
} from '@mynakit/cloud-api';
import type { IdentityChange, UserIdentity } from './identity.js';
import type { WEBHOOK_EVENT_NAMES } from './names.js';

/** The name of an event, one of {@link WEBHOOK_EVENT_NAMES}: `message.text`, `status.read`, … */
export type WebhookEventName = (typeof WEBHOOK_EVENT_NAMES)[number];

/**
 * The part of an event name before the dot. `on('status', …)` subscribes to
 * every event of a group.
 */
export type EventGroup =
  | 'message'
  | 'status'
  | 'platform'
  | 'template'
  | 'account'
  | 'phone_number'
  | 'change'
  | 'user';

/** What `on()` takes: an event name, a group, or `'*'` for every event. */
export type EventSelector = WebhookEventName | EventGroup | '*';

/**
 * The events a selector matches: one event type for a name, the union of a
 * group's events for a group, and {@link WebhookEvent} for `'*'`.
 */
export type EventFor<S extends EventSelector> = S extends '*'
  ? WebhookEvent
  : S extends EventGroup
    ? Extract<
        WebhookEvent,
        {
          /** A name in the group. */
          readonly name: `${S}.${string}`;
        }
      >
    : Extract<
        WebhookEvent,
        {
          /** The selected name. */
          readonly name: S;
        }
      >;

/** The fields every event has. */
export interface EventBase {
  /** The event's name; narrows the event's type. */
  readonly name: WebhookEventName;
  /**
   * The key the router deduplicates on, or `undefined` for events that are
   * dispatched on every delivery (`platform.error` and `change.unknown`).
   */
  readonly key: string | undefined;
  /** Meta's webhook field the event came from, e.g. `messages`. */
  readonly field: string;
  /** The WhatsApp Business Account id (`entry.id`). */
  readonly wabaId: string;
  /**
   * The business phone-number id, from `value.metadata`. Only `messages` and
   * `user_preferences` changes carry it; on every other event it is `undefined`.
   */
  readonly phoneNumberId: string | undefined;
  /** The business number's display form, from `value.metadata`, when the change carries it. */
  readonly displayPhoneNumber: string | undefined;
  /**
   * When it happened: the item's own timestamp for messages, statuses and
   * preference changes, otherwise `entry.time`. `undefined` when the source is
   * absent or not a number.
   */
  readonly occurredAt: Date | undefined;
}

/**
 * An error carried by a webhook (on a `failed` status, an `unsupported` message
 * or in `value.errors`), with Meta's fields and Myna's classification of its
 * code.
 */
export interface ClassifiedWebhookError {
  /** Meta's error code, e.g. `131047`. */
  readonly code: number;
  /** Meta's short description of the error. */
  readonly title: string | undefined;
  /** Meta's message for the error. */
  readonly message: string | undefined;
  /** Meta's `error_data.details`. */
  readonly details: string | undefined;
  /** The category `classifyMetaError` gives the code. */
  readonly category: ErrorCategory;
  /** Whether sending the same message again later could succeed. */
  readonly retryable: boolean;
  /** The error exactly as Meta sent it. */
  readonly raw: WebhookError;
}

/** The kinds of message event: one per row of `message.*` in {@link WEBHOOK_EVENT_NAMES}. */
export type MessageEventKind =
  | 'text'
  | 'image'
  | 'video'
  | 'audio'
  | 'document'
  | 'sticker'
  | 'reaction'
  | 'location'
  | 'contacts'
  | 'button'
  | 'button_reply'
  | 'list_reply'
  | 'flow_reply'
  | 'order'
  | 'system'
  | 'edit'
  | 'revoke'
  | 'unsupported'
  | 'unknown';

/**
 * A message a WhatsApp user sent. `MessageEvent<'image'>` is one kind;
 * `MessageEvent` alone is the union of every kind.
 */
export type MessageEvent<K extends MessageEventKind = MessageEventKind> = K extends MessageEventKind
  ? EventBase & {
      /** `message.` and the kind. */
      readonly name: `message.${K}`;
      /** The message id (`wamid.…`), also the dedupe key's subject. */
      readonly messageId: string;
      /**
       * The sender's phone number, digits only. `undefined` when the sender has
       * adopted a username and Meta leaves the number out; `fromUserId` is set then.
       */
      readonly from: string | undefined;
      /** The sender's business-scoped user id (`from_user_id`), when Meta sends one. */
      readonly fromUserId: string | undefined;
      /**
       * The sender's entry in `value.contacts`: the one whose `wa_id` equals
       * `from` or whose `user_id` equals `fromUserId`, else the only one (unless
       * its `user_id` names someone else), else `undefined`.
       */
      readonly contact: InboundContact | undefined;
      /**
       * The sender, business-scoped user id first; store them under `user.key`
       * and answer with `sendTargetOf(user)`. Each id comes from the message
       * (`from_user_id`, `from_parent_user_id`, `from`) or, when the message
       * leaves it out, from `contact`; `username` and `profileName` come from
       * `contact`. `undefined` when neither a user id nor a phone number is
       * known.
       *
       * On a `message.system` reporting a number change, these are the sender
       * fields of the message, which may name the user as they were before the
       * change: re-key the user from `identityChange`, never from `user`.
       */
      readonly user: UserIdentity | undefined;
      /** Id of the message this one replies to (`context.id`). */
      readonly replyTo: string | undefined;
      /** The Click to WhatsApp ad the message came from. */
      readonly referral: Referral | undefined;
      /** The message as Meta sent it, unknown fields included. */
      readonly message: K extends 'unknown'
        ? InboundMessage
        : K extends 'button_reply' | 'list_reply' | 'flow_reply'
          ? Extract<
              InboundMessage,
              {
                /** `interactive`. */
                type: 'interactive';
              }
            > & {
              /** The reply. */
              interactive: Extract<
                Extract<
                  InboundMessage,
                  {
                    /** `interactive`. */
                    type: 'interactive';
                  }
                >['interactive'],
                {
                  /** The reply type: `nfm_reply` for a flow reply. */
                  type: K extends 'flow_reply' ? 'nfm_reply' : K;
                }
              >;
            }
          : Extract<
              InboundMessage,
              {
                /** The message type. */
                type: K;
              }
            >;
    } & {
        /** Fields of a text message. */
        text: {
          /** The message text (`text.body`). */
          readonly text: string;
        };
        /** Fields of an image. */
        image: {
          /** The media id; download it promptly with `wa.media.download(mediaId)`. */
          readonly mediaId: string;
          /** The caption, when the user wrote one. */
          readonly caption: string | undefined;
        };
        /** Fields of a video. */
        video: {
          /** The media id; download it promptly with `wa.media.download(mediaId)`. */
          readonly mediaId: string;
          /** The caption, when the user wrote one. */
          readonly caption: string | undefined;
        };
        /** Fields of an audio file or voice note. */
        audio: {
          /** The media id; download it promptly with `wa.media.download(mediaId)`. */
          readonly mediaId: string;
          /** `true` for a voice note recorded in WhatsApp; `false` when Meta leaves it out. */
          readonly voice: boolean;
        };
        /** Fields of a document. */
        document: {
          /** The media id; download it promptly with `wa.media.download(mediaId)`. */
          readonly mediaId: string;
          /** The caption, when the user wrote one. */
          readonly caption: string | undefined;
          /** The file name, when Meta sends one. */
          readonly filename: string | undefined;
        };
        /** Fields of a sticker. */
        sticker: {
          /** The media id; download it promptly with `wa.media.download(mediaId)`. */
          readonly mediaId: string;
          /** `true` for an animated sticker; `false` when Meta leaves it out. */
          readonly animated: boolean;
        };
        /** Fields of a reaction. */
        reaction: {
          /** Id of the message reacted to. */
          readonly targetMessageId: string;
          /** The emoji, or `undefined` when the user removed their reaction. */
          readonly emoji: string | undefined;
        };
        /** Fields of a location. */
        location: {
          /** Latitude in degrees. */
          readonly latitude: number;
          /** Longitude in degrees. */
          readonly longitude: number;
        };
        /** Contact cards add no fields; read them from `message.contacts`. */
        contacts: Record<never, never>;
        /** Fields of a template button tap. */
        button: {
          /** The payload set for the template button, when it had one. */
          readonly payload: string | undefined;
          /** The button's label. */
          readonly text: string;
        };
        /** Fields of a reply button tap. */
        button_reply: {
          /** The id of the reply button that was tapped. */
          readonly buttonId: string;
          /** The button's label. */
          readonly title: string;
        };
        /** Fields of a list row choice. */
        list_reply: {
          /** The id of the list row that was chosen. */
          readonly rowId: string;
          /** The row's title. */
          readonly title: string;
          /** The row's description, when it has one. */
          readonly description: string | undefined;
        };
        /** Fields of a flow completion. */
        flow_reply: {
          /** The flow token the flow was sent with, from `response_json`. */
          readonly flowToken: string | undefined;
          /** `response_json` parsed, or `undefined` when it is not a JSON object. */
          readonly response: Readonly<Record<string, unknown>> | undefined;
        };
        /** An order adds no fields; read it from `message.order`. */
        order: Record<never, never>;
        /** Fields of a system message; the rest is in `message.system`. */
        system: {
          /**
           * The user's ids before and after a phone number change, for a
           * `user_changed_number` or `user_changed_user_id` system message;
           * `undefined` for any other. Re-key the user from this, never from
           * `user`, which may name the user as they were before the change.
           */
          readonly identityChange: IdentityChange | undefined;
        };
        /** Fields of an edit. */
        edit: {
          /** Id of the message that was edited. */
          readonly originalMessageId: string;
        };
        /** Fields of a deletion. */
        revoke: {
          /** Id of the message that was deleted. */
          readonly originalMessageId: string;
        };
        /** Fields of an unsupported message. */
        unsupported: {
          /** Why the message could not be delivered, classified. */
          readonly errors: ReadonlyArray<ClassifiedWebhookError>;
          /** The type the user sent, when Meta names it. */
          readonly unsupportedType: string | undefined;
        };
        /** Fields of a message Myna does not model. */
        unknown: {
          /** The message `type` Meta sent, or the interactive reply type for an unknown reply. */
          readonly type: string;
        };
      }[K]
  : never;

/** The kinds of status event: each documented status, and `unknown` for any other. */
export type StatusEventKind = DeliveryStatus | 'unknown';

/**
 * A status update for a message the business sent. `StatusEvent<'read'>` is one
 * kind; `StatusEvent` alone is the union of every kind. Fold `status` into your
 * record with `nextStatus`.
 */
export type StatusEvent<S extends StatusEventKind = StatusEventKind> = S extends StatusEventKind
  ? EventBase & {
      /** `status.` and the kind. */
      readonly name: `status.${S}`;
      /** Id of the outbound message (`wamid.…`). */
      readonly messageId: string;
      /**
       * The recipient's phone number (or group id), digits only. `undefined` when
       * the message went to a business-scoped user id and Meta leaves the number
       * out; `recipientUserId` is set then.
       */
      readonly recipientId: string | undefined;
      /** The recipient's business-scoped user id (`recipient_user_id`), when Meta sends one. */
      readonly recipientUserId: string | undefined;
      /**
       * The recipient's entry in `value.contacts`: the one whose `wa_id` equals
       * `recipientId` or whose `user_id` equals `recipientUserId`, else the only
       * one (unless its `user_id` names someone else), else `undefined`. Meta
       * sends contacts with `sent`, `delivered` and `read`, and the username
       * only with `delivered` and `read`. `undefined` for a status whose
       * `recipient_type` is `group`, which names no user.
       */
      readonly contact: InboundContact | undefined;
      /**
       * The recipient, business-scoped user id first. Each id comes from the
       * status (`recipient_user_id`, `recipient_parent_user_id`,
       * `recipient_id`) or, when the status leaves it out, from `contact`;
       * `username` and `profileName` come from `contact`. The first `sent`
       * status of a message sent to a phone number carries both ids: link them
       * there. `undefined` for a status whose `recipient_type` is `group`, which
       * names a group, and when neither a user id nor a phone number is known.
       */
      readonly user: UserIdentity | undefined;
      /** The status as Meta sent it. */
      readonly status: S extends 'unknown' ? string : S;
      /** The `biz_opaque_callback_data` the message was sent with. */
      readonly callbackData: string | undefined;
      /** How the message was priced, on the statuses that carry it. */
      readonly pricing: Pricing | undefined;
      /** The conversation, when Meta sends one. */
      readonly conversation: Conversation | undefined;
      /** Meta's errors, classified; `[]` when there are none. */
      readonly errors: ReadonlyArray<ClassifiedWebhookError>;
      /** The status as Meta sent it, unknown fields included. */
      readonly update: S extends 'unknown'
        ? MessageStatus
        : Extract<
            MessageStatus,
            {
              /** The status. */
              status: S;
            }
          >;
    }
  : never;

/** A system, app or account error from `value.errors`. Dispatched on every delivery. */
export interface PlatformErrorEvent extends EventBase {
  /** `platform.error`. */
  readonly name: 'platform.error';
  /** The error, classified. */
  readonly error: ClassifiedWebhookError;
}

/** A template's status changed (`message_template_status_update`). */
export interface TemplateStatusEvent extends EventBase {
  /** `template.status`. */
  readonly name: 'template.status';
  /** The template's id, as a string even though Meta sends a number. */
  readonly templateId: string;
  /** The template's name. */
  readonly templateName: string | undefined;
  /** The template's language and locale code. */
  readonly language: string | undefined;
  /** The new status, e.g. `APPROVED`, `REJECTED` or `PAUSED`. */
  readonly event: string;
  /** Meta's reason, e.g. `INVALID_FORMAT`. */
  readonly reason: string | undefined;
  /** The change as Meta sent it. */
  readonly update: TemplateStatusUpdate;
}

/** A template's quality score changed (`message_template_quality_update`). */
export interface TemplateQualityEvent extends EventBase {
  /** `template.quality`. */
  readonly name: 'template.quality';
  /** The template's id, as a string even though Meta sends a number. */
  readonly templateId: string;
  /** The score before the change. */
  readonly previousScore: string | undefined;
  /** The new score: `GREEN`, `YELLOW`, `RED` or `UNKNOWN`. */
  readonly newScore: string;
  /** The change as Meta sent it. */
  readonly update: TemplateQualityUpdate;
}

/** A template's category is about to change, or has changed (`template_category_update`). */
export interface TemplateCategoryEvent extends EventBase {
  /** `template.category`. */
  readonly name: 'template.category';
  /** The template's id, as a string even though Meta sends a number. */
  readonly templateId: string;
  /** The category now, or after the change. */
  readonly newCategory: string;
  /** The category before a completed change. */
  readonly previousCategory: string | undefined;
  /** The category Meta will move the template to. */
  readonly correctCategory: string | undefined;
  /** When Meta will make the announced change. */
  readonly effectiveAt: Date | undefined;
  /** The change as Meta sent it. */
  readonly update: TemplateCategoryUpdate;
}

/** Something happened to the business account (`account_update`). */
export interface AccountUpdateEvent extends EventBase {
  /** `account.update`. */
  readonly name: 'account.update';
  /** What happened, e.g. `ACCOUNT_VIOLATION`. */
  readonly event: string;
  /** The change as Meta sent it. */
  readonly update: AccountUpdate;
}

/** A phone number's messaging limit or throughput changed (`phone_number_quality_update`). */
export interface PhoneNumberQualityEvent extends EventBase {
  /** `phone_number.quality`. */
  readonly name: 'phone_number.quality';
  /** What happened, e.g. `THROUGHPUT_UPGRADE`. */
  readonly event: string;
  /** The change as Meta sent it. */
  readonly update: PhoneNumberQualityUpdate;
}

/** Meta decided on a display name request (`phone_number_name_update`). */
export interface PhoneNumberNameEvent extends EventBase {
  /** `phone_number.name`. */
  readonly name: 'phone_number.name';
  /** `APPROVED`, `REJECTED`, `PENDING` or `DEFERRED`. */
  readonly decision: string;
  /** The display name that was requested. */
  readonly requestedName: string | undefined;
  /** The change as Meta sent it. */
  readonly update: PhoneNumberNameUpdate;
}

/**
 * The username of a business phone number changed status
 * (`business_username_updates`).
 */
export interface PhoneNumberUsernameEvent extends EventBase {
  /** `phone_number.username`. */
  readonly name: 'phone_number.username';
  /** The username whose status changed; `undefined` when `status` is `deleted`. */
  readonly username: string | undefined;
  /** `approved`, `reserved` or `deleted`; any other value as Meta sent it. */
  readonly status: string;
  /** Why, when Meta says: `revoked` when Meta revoked the username. */
  readonly context: string | undefined;
  /** The change as Meta sent it. */
  readonly update: BusinessUsernameUpdate;
}

/** A user stopped or resumed marketing messages (one item of `user_preferences`). */
export interface UserPreferenceEvent extends EventBase {
  /** `user.preference`. */
  readonly name: 'user.preference';
  /**
   * The user's WhatsApp id. `undefined` when Meta leaves the phone number out;
   * `userId` is set then.
   */
  readonly waId: string | undefined;
  /** The user's business-scoped user id (`user_id`), when Meta sends one. */
  readonly userId: string | undefined;
  /**
   * The user, business-scoped user id first. Each id comes from the item
   * (`user_id`, `parent_user_id`, `wa_id`) or, when the item leaves it out,
   * from its `value.contacts` entry, which also gives `username` and
   * `profileName`. `undefined` when neither a user id nor a phone number is
   * known.
   */
  readonly user: UserIdentity | undefined;
  /** What the preference is about: `marketing_messages`. */
  readonly category: string;
  /** `stop` or `resume`. */
  readonly preference: string;
  /** The preference change as Meta sent it. */
  readonly update: UserPreferencesUpdate['user_preferences'][number];
}

/**
 * A change of a field Myna does not type, or a `messages` change with none of
 * `messages`, `statuses` and `errors`. Dispatched on every delivery.
 */
export interface UnknownChangeEvent extends EventBase {
  /** `change.unknown`. */
  readonly name: 'change.unknown';
  /** The change's `value` as Meta sent it. */
  readonly value: unknown;
}

/** Any event the router dispatches. Narrow it on `name`. */
export type WebhookEvent =
  | MessageEvent
  | StatusEvent
  | PlatformErrorEvent
  | TemplateStatusEvent
  | TemplateQualityEvent
  | TemplateCategoryEvent
  | AccountUpdateEvent
  | PhoneNumberQualityEvent
  | PhoneNumberNameEvent
  | PhoneNumberUsernameEvent
  | UnknownChangeEvent
  | UserPreferenceEvent;

/**
 * What {@link toWebhookEvents} returns: the events of a payload in document
 * order, and a problem for each part that could not be read, with its path from
 * the payload's root.
 */
export interface WebhookEventsResult {
  /** The events, in document order. */
  readonly events: ReadonlyArray<WebhookEvent>;
  /** One issue per item (or envelope part) that failed its schema. */
  readonly issues: ReadonlyArray<ValidationIssue>;
}
