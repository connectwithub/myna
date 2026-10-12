---
'@mynakit/cloud-api': minor
---

Send to a business-scoped user id: every send helper and `messages.send` take `recipient` in place of `to`, exactly one of the two. Meta accepts both and silently sends to `to`; Myna refuses both so a message never goes elsewhere than the code says. `SentMessage` gains `userId`, `waId` is set only for a send to a phone number, and error 131062 (an authentication template sent to a business-scoped user id) is classified as a non-retryable `RecipientError`. Webhook schemas gain the parent user ids, the user ids on system messages, `recipient_type` and the `business_username_updates` field (`BusinessUsernameUpdateSchema`). The fake Graph API accepts `recipient` and, with `strictTemplates`, answers 131062 for an authentication template sent that way. With `allowedRecipients` set, it refuses every send by `recipient` with 131030, as a Meta test number does.
