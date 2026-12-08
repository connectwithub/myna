# @mynakit/cloud-api

## 0.1.0

### Minor Changes

- 437b124: First release of the typed WhatsApp Cloud API client.
  
  - `CloudApiClient` for one phone number, with Zod schemas in Meta's wire format that keep unknown fields.
  - Messages: helpers for text, template, image, video, document, audio, sticker, reply buttons, list, CTA URL, reaction, location and contacts; raw `send()` for any wire-format message; `markRead` with a typing indicator. Input is checked against Meta's limits before anything is sent.
  - Media upload, get, download (checked against Meta's SHA-256) and delete.
  - Template list (cursor pages as an async iterator), get, create, edit and delete on the business account.
  - The phone number's details, and its business profile (read and update).
  - A typed error per Meta error category, with Meta's code and `retryable`, and `MetaErrorResponseSchema` for Meta's error body.
  - Sends and template creates are never retried blindly, only after Meta's own error; a dropped send throws `NetworkError` with `deliveryUnknown`. The access token goes only in the `Authorization` header, and media downloads send it only to the Graph host or a trusted Meta host.
  - `@mynakit/cloud-api/testing`: a fake Graph API for all of the above, with failure injection, a test-number allow list, seeded templates, phone number and profile, and strict template checks.
- 70e0829: Send to a business-scoped user id: every send helper and `messages.send` take `recipient` as an alternative to `to`, exactly one of the two. Meta accepts both and silently sends to `to`; Myna refuses both so a message never goes elsewhere than the code says. `SentMessage` carries `userId`, `waId` is set only for a send to a phone number, and error 131062 (an authentication template sent to a business-scoped user id) is classified as a non-retryable `RecipientError`. Webhook schemas carry the parent user ids, the user ids on system messages, `recipient_type` and the `business_username_updates` field (`BusinessUsernameUpdateSchema`). The fake Graph API accepts `recipient` and, with `strictTemplates`, answers 131062 for an authentication template sent that way. With `allowedRecipients` set, it refuses every send by `recipient` with 131030, as a Meta test number does.
- c9306a9: The fake Graph API's `failNext(failure, options)` can aim a failure: `when` receives each recorded request and decides whether the failure applies to it, so one recipient can fail among concurrent sends, and `times` fails that many matching requests.
- 0ff1328: Exports for tools built on the client:
  
  - `META_ERROR_CODES` lists every Meta error code Myna's table names, in ascending order, each with the category and the retry advice `classifyMetaError` gives it (`MetaErrorCodeInfo`). It is built from the classifier's own table, so a list of known codes cannot drift from the classification.
  - `CreateTemplateRequestSchema` and `EditTemplateRequestSchema`, the wire-format schemas `templates.create` and `templates.edit` validate with, are exported unchanged, so a caller can validate or describe a template body without declaring it again.
- c832907: Webhook payload schemas and types in Meta's wire format.
  
  - `WebhookPayloadSchema` for the whole body, with `WebhookChangeSchema` discriminated on `field` and a value schema per typed field: `MessagesChangeValueSchema`, `TemplateStatusUpdateSchema`, `TemplateQualityUpdateSchema`, `TemplateCategoryUpdateSchema`, `AccountUpdateSchema`, `PhoneNumberQualityUpdateSchema`, `PhoneNumberNameUpdateSchema` and `UserPreferencesUpdateSchema`.
  - `InboundMessageSchema` (discriminated on `type`, with interactive replies discriminated on `interactive.type`), `MessageStatusSchema` (on `status`), `InboundContactSchema`, `WebhookMetadataSchema`, `ReferralSchema`, `PricingSchema`, `ConversationSchema` and `WebhookErrorSchema`.
  - Users who have adopted a username and whose phone number Meta does not share: `from`, `wa_id` and `recipient_id` are optional, and `from_user_id`, `user_id` (on contacts and marketing preference changes) and `recipient_user_id` carry the business-scoped user id. A contact's profile may carry the `username`.
  - Every object keeps unknown fields. Each union ends in a branch for undocumented values, so a new message type, status or field parses instead of failing, while a documented one with a missing field fails at that field.
  - `WEBHOOK_FIELDS`, `INBOUND_MESSAGE_TYPES` and `DELIVERY_STATUSES` (including `played`), with a type for each.
  - A forward-only status reducer: `nextStatus(current, incoming)`, `isTerminalStatus(status)` and `DELIVERY_STATUS_RANK`. A late `sent` never overwrites `read`; `failed` and `deleted` are final.

### Patch Changes

- 271c5cc: Template objects type `disable_ios_autofill` and `is_primary_device_delivery_only`, the two boolean fields Meta returns on every template. The fake Graph API returns them too, as `false` unless a seeded template sets them.
- 756d982: Inbound media objects type their short-lived `url`, and contact cards in a contacts message type their `vcard` (base64-encoded) and `origin`.
