---
"@mynakit/cloud-api": minor
---

Webhook payload schemas and types in Meta's wire format.

- `WebhookPayloadSchema` for the whole body, with `WebhookChangeSchema` discriminated on `field` and a value schema per typed field: `MessagesChangeValueSchema`, `TemplateStatusUpdateSchema`, `TemplateQualityUpdateSchema`, `TemplateCategoryUpdateSchema`, `AccountUpdateSchema`, `PhoneNumberQualityUpdateSchema`, `PhoneNumberNameUpdateSchema` and `UserPreferencesUpdateSchema`.
- `InboundMessageSchema` (discriminated on `type`, with interactive replies discriminated on `interactive.type`), `MessageStatusSchema` (on `status`), `InboundContactSchema`, `WebhookMetadataSchema`, `ReferralSchema`, `PricingSchema`, `ConversationSchema` and `WebhookErrorSchema`.
- Users who have adopted a username and whose phone number Meta does not share: `from`, `wa_id` and `recipient_id` are optional, and `from_user_id`, `user_id` (on contacts and marketing preference changes) and `recipient_user_id` carry the business-scoped user id. A contact's profile may carry the `username`.
- Every object keeps unknown fields. Each union ends in a branch for undocumented values, so a new message type, status or field parses instead of failing, while a documented one with a missing field fails at that field.
- `WEBHOOK_FIELDS`, `INBOUND_MESSAGE_TYPES` and `DELIVERY_STATUSES` (now including `played`), with a type for each.
- A forward-only status reducer: `nextStatus(current, incoming)`, `isTerminalStatus(status)` and `DELIVERY_STATUS_RANK`. A late `sent` never overwrites `read`; `failed` and `deleted` are final.
