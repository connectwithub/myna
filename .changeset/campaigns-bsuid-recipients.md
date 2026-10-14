---
'@mynakit/campaigns': minor
---

Campaign recipients can be business-scoped user ids: a row names exactly one of `to` (a phone number) and `recipient` (a business-scoped user id, whole), and a row with both or neither is recorded `skipped` (`invalid_recipient`). `CampaignRecipient` is now cloud-api's `SendTarget` with `key`, `header`, `body` and `buttons`; a row without a `key` is keyed by the digits of `to` or by the user id, so recipient keys and callback data take up to 135 characters. Error 131062 (an authentication template sent by user id) and 131030 (a test number's allowed list) fail only that recipient and never count toward the breaker.
