---
"@mynakit/cloud-api": minor
---

First release of the typed WhatsApp Cloud API client.

- `CloudApiClient` for one phone number, with Zod schemas in Meta's wire format that keep unknown fields.
- Messages: helpers for text, template, image, video, document, audio, sticker, reply buttons, list, CTA URL, reaction, location and contacts; raw `send()` for any wire-format message; `markRead` with a typing indicator. Input is checked against Meta's limits before anything is sent.
- Media upload, get, download (checked against Meta's SHA-256) and delete.
- Template list (cursor pages as an async iterator), get, create, edit and delete on the business account.
- The phone number's details, and its business profile (read and update).
- A typed error per Meta error category, with Meta's code and `retryable`, and `MetaErrorResponseSchema` for Meta's error body.
- Sends and template creates are never retried blindly, only after Meta's own error; a dropped send throws `NetworkError` with `deliveryUnknown`. The access token goes only in the `Authorization` header, and media downloads send it only to the Graph host or a trusted Meta host.
- `@mynakit/cloud-api/testing`: a fake Graph API for all of the above, with failure injection, a test-number allow list, seeded templates, phone number and profile, and strict template checks.
