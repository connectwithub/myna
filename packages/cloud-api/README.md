# @mynakit/cloud-api

Typed client for the WhatsApp Cloud API: every outbound message type, media, message templates, and the phone number with its business profile. Zod schemas in Meta's wire format, a typed error for every Meta error code, and retries that never duplicate a message.

```bash
pnpm add @mynakit/cloud-api
```

Requires Node 22 or later. ESM only. The only runtime dependency is `zod`.

## Sixty seconds

<!-- example: sixty-seconds -->
```ts
import { CloudApiClient, MetaApiError, NetworkError } from '@mynakit/cloud-api';

const wa = new CloudApiClient({
  accessToken: process.env.WHATSAPP_TOKEN!, // system-user token recommended
  phoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID!, // the phone-number id, not the number
});

try {
  const sent = await wa.messages.sendText({ to: '15551234567', body: 'Hello from Myna' });
  console.log(sent.id); // wamid.… — status webhooks for this message carry the same id
} catch (error) {
  if (error instanceof MetaApiError) {
    console.error(error.category, error.code, error.details, error.fbtraceId);
  } else if (error instanceof NetworkError && error.deliveryUnknown) {
    // The connection dropped mid-send. Meta may have delivered it; Myna will not resend.
  } else {
    throw error;
  }
}
```

A `200` from Meta means the message was **accepted**, not delivered. Delivery, reads and failures arrive later as status webhooks. A free-form message outside the 24-hour customer service window is accepted and then fails with code 131047; only a template may open a conversation.

The examples below use the `wa` client from this one.

## Messages

<!-- example: messages -->
```ts
// A template, the only kind of message allowed outside the customer service window.
await wa.messages.sendTemplate({
  to: '15551234567',
  name: 'order_confirmation',
  language: 'en_US',
  body: { first_name: 'Ana', order_number: 'SKBUP2-4CPIG9' }, // a list for {{1}}, {{2}} templates
  buttons: [{ type: 'quick_reply', index: 0, payload: 'track-order' }],
  callbackData: 'order-4521', // echoed back in this message's status webhooks
});

// Media by public https link, or by the id of an upload (see Media).
await wa.messages.sendImage({
  to: '15551234567',
  link: 'https://example.com/receipt.png',
  caption: 'Your receipt',
});

// Up to three reply buttons. A tap comes back by webhook with the button's id.
await wa.messages.sendReplyButtons({
  to: '15551234567',
  body: 'Did your parcel arrive?',
  buttons: [
    { id: 'arrived', title: 'Yes, thanks' },
    { id: 'missing', title: 'Not yet' },
  ],
});

// Blue ticks on a message you received, and "typing…" while you prepare the answer.
await wa.messages.markRead({ messageId: 'wamid.HBgLMTU1NTEyMzQ1NjcVAgASGBQ', typingIndicator: true });
```

`wa.messages` has a helper per message type: `sendText`, `sendTemplate`, `sendImage`, `sendVideo`, `sendDocument`, `sendAudio`, `sendSticker`, `sendReplyButtons`, `sendList`, `sendCtaUrl`, `sendReaction`, `sendLocation` and `sendContacts`. Each takes `callbackData`, and all but `sendReaction` take `replyTo` to quote an earlier message. Each resolves to `{ id, waId, userId, messageStatus, response }`. `send()` takes any message in Meta's wire format, such as an interactive flow.

Input is checked against Meta's limits (`LIMITS`) before anything is sent. A message that breaks one throws `ValidationError` with the path of each problem, and nothing reaches the network.

## Sending to a business-scoped user id

A WhatsApp user who has adopted a username can message you without sharing a phone number. Meta then names them only by a business-scoped user id (BSUID), such as `US.7302945518260417`. Send to one with `recipient` in place of `to`, giving the id whole, country code and period included.

<!-- example: business-scoped-user-id -->
```ts
const sent = await wa.messages.sendText({
  recipient: 'US.7302945518260417', // the user_id of the inbound message
  body: 'Thanks, your order is on its way',
});
console.log(sent.userId); // the same id; waId is set only for a message sent to a phone number
```

Every send helper and `send()` take `to` or `recipient`, never both, and the types refuse a call that names both or neither. Meta itself accepts both and sends to `to`, ignoring `recipient`. Myna throws `ValidationError` instead, so a message never goes anywhere other than the code says. The id is checked against the shape Meta documents (`BusinessScopedUserIdSchema`): a country code, a period, `ENT.` for a parent BSUID, and up to 128 letters and digits. A BSUID belongs to one business portfolio, so only that portfolio's numbers can use it; a parent BSUID works from every portfolio enrolled together.

One-tap, zero-tap and copy-code authentication templates cannot go to a BSUID. Meta refuses one with error 131062, a `RecipientError` that is not retryable, and sending to `to` is the only fix, so ask the user for their number first if the id is all you have. A send does not carry its template's category, so Myna cannot catch this before sending.

Inbound webhooks go the other way: the phone number may be missing, but `user_id` is always there. A user without a username is always sent with their number. For one who has adopted a username, Meta includes the number only if the business number exchanged messages or calls with them in the last 30 days (counted per business number), or they are in its contact book. A user who changes their phone number gets a new id, which arrives as a system message carrying `previous_user_id`.

## Media

<!-- example: media -->
```ts
import { readFile } from 'node:fs/promises';

const { id } = await wa.media.upload({
  file: await readFile('receipt.png'),
  mimeType: 'image/png',
  filename: 'receipt.png',
});
await wa.messages.sendImage({ to: '15551234567', id, caption: 'Your receipt' });

const info = await wa.media.get(id); // url, mime_type, sha256, file_size
const { bytes, mimeType } = await wa.media.download(id); // checked against info.sha256
console.log(info.file_size, mimeType, bytes.byteLength);

await wa.media.delete(id);
```

An upload is checked against `MEDIA_TYPES`, Meta's list of MIME types and size caps per message type, before it is sent.

A media id belongs to the phone number that uploaded it: only that number can send, read or delete it. It expires about 30 days after the upload. A download URL from `media.get` works for about 5 minutes and only with the access token, so `media.download` takes the media id, fetches a fresh URL each time, and checks the bytes against the SHA-256 Meta reported. It sends the token only to the `baseUrl` host or a trusted host (see `trustedHosts` below).

## Templates

Template management works on the WhatsApp Business Account, so the client needs `businessAccountId`.

<!-- example: templates -->
```ts
import { CloudApiClient } from '@mynakit/cloud-api';

const wa = new CloudApiClient({
  accessToken: process.env.WHATSAPP_TOKEN!,
  phoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID!,
  businessAccountId: process.env.WHATSAPP_BUSINESS_ACCOUNT_ID!,
});

const created = await wa.templates.create({
  name: 'order_shipped',
  language: 'en_US',
  category: 'UTILITY',
  parameter_format: 'NAMED',
  components: [
    {
      type: 'BODY',
      text: 'Hi {{first_name}}, order {{order_number}} is on its way.',
      example: {
        body_text_named_params: [
          { param_name: 'first_name', example: 'Ana' },
          { param_name: 'order_number', example: 'SKBUP2-4CPIG9' },
        ],
      },
    },
    { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Track my order' }] },
  ],
});
console.log(created.id, created.status); // PENDING until Meta's review is done

for await (const template of wa.templates.list({ status: 'PENDING' })) {
  console.log(template.name, template.language, template.category);
}

// An edit replaces every component: read the template, change it, send it all back.
const template = await wa.templates.get(created.id);
await wa.templates.edit(created.id, {
  components: template.components.map((component) =>
    component.type === 'BODY'
      ? { ...component, text: 'Hi {{first_name}}, order {{order_number}} has shipped.' }
      : component,
  ),
});

await wa.templates.delete({ name: 'order_shipped' }); // every language; add `id` for one
```

`list` follows Meta's cursor pages as the loop asks for more: `status` and `name` filter on Meta's side, `limit` sets the page size, and `maxPages` stops early. Locally, Myna checks only the template name format and that the buttons component comes last; everything else is for Meta's review. A media header sample needs a handle from Meta's Resumable Upload API, which `create` passes through as given.

## Phone number and business profile

<!-- example: phone-number -->
```ts
const number = await wa.phoneNumber.get();
console.log(
  number.display_phone_number,
  number.verified_name,
  number.quality_rating, // GREEN, YELLOW or RED
  number.whatsapp_business_manager_messaging_limit, // e.g. TIER_250
);

await wa.businessProfile.update({ about: 'Order help, 9am to 5pm', websites: ['https://example.com'] });
const profile = await wa.businessProfile.get();
console.log(profile.about, profile.websites);
```

Both reads ask for a default list of fields that Meta documents at v25.0; pass `{ fields: [...] }` to ask for others. A profile update sends only the fields given, checked against Meta's limits. The profile picture needs a resumable-upload handle and is not covered yet.

## Options

| Option | Default | |
|---|---|---|
| `accessToken` | required | never logged or attached to errors |
| `phoneNumberId` | required | the phone-number id, not the phone number |
| `businessAccountId` | none | the WhatsApp Business Account id; needed only for template management |
| `apiVersion` | `DEFAULT_GRAPH_API_VERSION` | e.g. `"v25.0"` |
| `retry` | `{ maxAttempts: 3, baseDelayMs: 500, maxDelayMs: 30000 }` | `false` disables |
| `timeoutMs` | `30000` | per attempt |
| `fetch` | global `fetch` | inject for proxies or instrumentation |
| `baseUrl` | `https://graph.facebook.com` | point at the fake in tests |
| `trustedHosts` | none; `DEFAULT_TRUSTED_HOSTS` always apply | extra hostname suffixes (`example.org` also matches `cdn.example.org`) that media downloads may send the token to, over https only; `DEFAULT_TRUSTED_HOSTS` lists Meta's media hosts, and the `baseUrl` host is always trusted |

`wa.transport.request()` makes any other Graph call with the same authentication, retries and error mapping.

## Errors

| Class | Typical codes | `retryable` |
|---|---|---|
| `AuthError` | 190, 10, 0 | no |
| `RateLimitError` | 130429, 131056, 80007, 4 | yes (131048 no) |
| `TemplateError` | 132000, 132001, 132015, 132016 | no |
| `RecipientError` | 131047, 131026, 131030, 131049, 131050, 131062 | no |
| `TransientError` | 131000, 131016, 133004, a bare HTTP 5xx on a read | yes |
| `PermanentError` | 100, 33, 131008, 131042, 133010 | no |
| `NetworkError` | no answer from Meta: the connection failed or timed out, or a gateway answered a send or template create with a 5xx and no Meta error body; `deliveryUnknown` is set for sends and template creates | only when `deliveryUnknown` is false |
| `ValidationError` | input rejected before sending | no |
| `UnexpectedResponseError` | Meta answered 200 with a body Myna does not recognise | no |

Every class extends `MynaError`. A `MetaApiError` keeps Meta's `code`, `subcode`, `details`, `fbtraceId` and the original error object as `body` (parsed with `MetaErrorResponseSchema`). `classifyMetaError({ code })` gives the same answer for the `errors` array of a `failed` status webhook.

Reads, deletes, uploads, template edits, profile updates and mark-as-read are retried on retryable errors, with exponential backoff and jitter, honouring `Retry-After`. A send or a template create is retried only when Meta answered with its own error object, which means Meta refused it. After a dropped connection or a gateway error it throws `NetworkError` with `deliveryUnknown: true`, and Myna never repeats it.

## Testing your code without Meta

`@mynakit/cloud-api/testing` starts a fake Graph API on 127.0.0.1. It speaks Meta's wire format, with the same envelopes, error shapes and codes, and never touches the network.

<!-- example: testing -->
```ts
import { CloudApiClient, TemplateError } from '@mynakit/cloud-api';
import { startFakeGraphApi } from '@mynakit/cloud-api/testing';

const graph = await startFakeGraphApi({
  allowedRecipients: ['15550001111'],
  strictTemplates: true,
  templates: [
    {
      id: '400000000000001',
      name: 'order_update',
      language: 'en_US',
      status: 'APPROVED',
      category: 'UTILITY',
      components: [{ type: 'BODY', text: 'Order {{1}} is on its way.' }],
    },
  ],
  phoneNumber: { quality_rating: 'YELLOW' },
});
const wa = new CloudApiClient({
  accessToken: graph.accessToken,
  phoneNumberId: graph.phoneNumberId,
  businessAccountId: graph.businessAccountId,
  baseUrl: graph.baseUrl,
});

graph.failNext({ kind: 'meta-error', status: 400, code: 130429 }); // throughput limit, then success
await wa.messages.sendTemplate({
  to: '15550001111',
  name: 'order_update',
  language: 'en_US',
  body: ['4521'],
});
console.log(graph.accepted.length); // 1

const missing = await wa.messages
  .sendTemplate({ to: '15550001111', name: 'order_update', language: 'pt_BR' })
  .catch((error: unknown) => error);
console.log(missing instanceof TemplateError); // true: 132001, no such translation

console.log((await wa.phoneNumber.get()).quality_rating); // YELLOW
await graph.close();
```

| Option | Default | |
|---|---|---|
| `accessToken` | `"test-access-token"` | any other token gets 190 |
| `phoneNumberId` | `"100000000000001"` | any other id gets 100/33 |
| `businessAccountId` | `"200000000000001"` | for template management |
| `allowedRecipients` | everyone | as on a Meta test number: other phone numbers in `to` get 131030, and a send by `recipient` gets 131030 whenever the list is set, because test numbers do not deliver to business-scoped user ids |
| `templates` | none | the business account's templates, in list order |
| `templatePageSize` | `25` | page size of a template list that sends no `limit` |
| `strictTemplates` | `false` | a template send naming a template or language the fake does not hold gets 132001, and an `AUTHENTICATION` template sent to a `recipient` gets 131062 |
| `phoneNumber` | display number `+1 555-000-0000`, verified name `Myna Test`, `GREEN`, `TIER_250` | fields merged over the phone number record, in Meta's names |
| `businessProfile` | `about` and `vertical` | fields merged over the business profile, in Meta's names; read-only ones such as `profile_picture_url` too |
| `port` | any free port | |

A send is validated as `messages.send` validates it, so one naming both `to` and `recipient` gets error 100, where Meta would send to `to`. A send to a `recipient` is answered with `user_id` in place of `wa_id`.

The fake keeps what it was sent: `graph.requests` logs every call with its path, query and body (multipart uploads as `FormData`), `graph.accepted` the sends, `graph.readReceipts` the mark-as-read requests, `graph.media` the uploads, `graph.templates` the templates, and `graph.phoneNumber` and `graph.businessProfile` the current records. `graph.failNext()` queues a failure for the next request: a Meta error (`{ kind: 'meta-error', status, code }`, optionally with `subcode`, `details` and `retryAfterSeconds`), a gateway error page (`{ kind: 'gateway-error', status }`) or a dropped connection (`{ kind: 'drop-connection' }`). Its second argument aims the failure: `when` receives each recorded request and decides whether the failure applies to it (other requests pass it by, so one recipient can fail among concurrent sends), and `times` fails that many matching requests. `graph.reset()` clears everything and restores the seeds between tests, and `graph.close()` stops the server.

## Webhook payload types

The bodies Meta POSTs to your webhook are typed here too, in Meta's wire format: `WebhookPayloadSchema` for a whole body, and a schema for each part (`InboundMessageSchema`, `MessageStatusSchema`, `InboundContactSchema`, the template, account, phone number, marketing preference and business username updates), each keeping the fields Meta adds later. A user who has adopted a username can arrive without a phone number, so `from`, `wa_id` and `recipient_id` are optional, with the business-scoped `from_user_id`, `user_id` and `recipient_user_id` next to them, and a parent id (`parent_user_id` and its kin) when the business has parent ids enabled. Statuses arrive out of order and more than once; `nextStatus` folds them so a status only moves forward, and `isTerminalStatus` is true for `failed` and `deleted`, which nothing moves a message out of. The webhook router (signature checks over the raw bytes, typed events, deduplicated dispatch) and the webhook simulator live in `@mynakit/webhooks`, which builds on these types.

<!-- example: webhook-types -->
```ts
import { type DeliveryStatus, MessageStatusSchema, nextStatus } from '@mynakit/cloud-api';

// The statuses of one message as they might arrive: out of order, one of them twice.
const arrivals: unknown[] = [
  { id: 'wamid.HBgL', status: 'read', timestamp: '1790000060', recipient_id: '15551234567' },
  { id: 'wamid.HBgL', status: 'sent', timestamp: '1790000000', recipient_id: '15551234567' },
  { id: 'wamid.HBgL', status: 'read', timestamp: '1790000060', recipient_id: '15551234567' },
];

let current: DeliveryStatus | undefined;
for (const arrival of arrivals) {
  const status = MessageStatusSchema.parse(arrival); // throws a ZodError naming a broken field
  current = nextStatus(current, status.status);
}
console.log(current); // read: the late sent does not move it back
```

## Not yet

- The endpoints around business-scoped user ids: business usernames (reserving, adopting, deleting), the contact book, parent BSUID accounts and blocking users.
- The Flows API beyond sending a flow: creating, publishing and data-exchange endpoints.
- Catalog and commerce messages (product, product list, catalog, order details).
- The Calls API.
- Number registration, two-step verification PIN and display-name changes.
- The Resumable Upload API, which template header samples and profile pictures need.
