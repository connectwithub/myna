---
status: accepted
date: 2026-10-11
---

# Identify users by business-scoped user id, phone number as fallback

## Context and problem statement

Until April 2026 a WhatsApp user was their phone number: every webhook named the sender in `from` (or `wa_id`), every send went `to` a number, and an application could key its users on that number. Since April 2026 Meta also sends each user's business-scoped user id (BSUID, the `user_id` of a contact and `from_user_id` of a message): `CC.` and up to 128 letters and digits, unique to the user and tied to one business. Meta can also leave the phone number out. A user who has adopted a WhatsApp username is named by BSUID alone, unless the business number has messaged or called that number, or received a message or call from it, in the last 30 days (counted per business phone number), or the user is in the business's contact book. A user's BSUID is regenerated when they change their phone number.

Three things follow for a toolkit that sat on the phone number:

- A handler that reads `event.from` has nothing to answer or store for a user Meta names only by BSUID.
- The same person can arrive as a phone number on one event and as a BSUID on the next, and the same webhook can be redelivered with the phone number present once and absent once. Anything keyed on the phone number splits one user in two, or one event in two.
- Sends can name a phone number in `to` or a BSUID in `recipient`. Meta accepts both in one request and then sends to `to` without a word about `recipient`, so a message can go somewhere other than the code reads. Meta refuses one-tap, zero-tap and copy-code authentication templates sent by `recipient`, with error 131062, and a send does not say which category its template has.

Meta also used to document a `user_id_update` webhook field for BSUID changes. It was never subscribable, and its page now says so (change log, 11 August 2026): a change arrives on the `messages` field as a system message, of type `user_changed_number` when the new phone number can be shared and `user_changed_user_id` when only the new BSUID can.

## Decision drivers

- An application can store, deduplicate and answer a user whether or not Meta shared their phone number
- One event keeps one deduplication key however many times, and in whatever shape, Meta redelivers it
- Answering a message takes one line and no branching on how the sender was named
- A message goes to the address the code names, never to another one that Meta picked
- Per-type schemas stay building blocks: `.pick`, `.omit` and `.extend` keep working
- No event for something Meta does not send

## Considered options

- **Identity:** keep `from` and add `fromUserId` beside it · replace the phone number by the BSUID everywhere · **one `event.user` with the BSUID first and both ids kept**
- **Sending:** `to` only · `to` or `recipient`, both allowed as Meta allows them · **exactly one of `to` and `recipient`**
- **Where to refuse both and neither:** a refinement on every per-type schema · types only, no runtime check · **a check on the union that `send` validates with**
- **Which id `sendTargetOf` picks:** BSUID first, like the key · **phone number first**
- **Identity changes:** a `user.id_update` event · **an `identityChange` on the `message.system` event**

## Decision outcome

**Identity.** Message, status and preference events carry `user: UserIdentity` next to the fields they had. `UserIdentity` holds `userId`, `parentUserId`, `phone`, `username` and `profileName`, each taken from the item or from its matched contact, and a `key`, which is the BSUID when Meta sent one and the phone number otherwise. `identifyUser` builds it from those fields and returns `undefined` when there is neither a BSUID nor a phone number, as there should not be for a real event. An empty string counts as absent. The key is the id to store a user under, with both ids kept next to it. A status with `recipient_type: "group"` names a group, so its `user` is `undefined`. `from`, `fromUserId`, `recipientId` and `recipientUserId` stay on the events as Meta sent them.

**Sending.** Every send takes exactly one of `to` (a phone number) and `recipient` (a BSUID or parent BSUID, checked by `BusinessScopedUserIdSchema`). The types say so: `SendTarget` is a union, and `Addressed<Message>` puts it on every message type, so naming both or neither does not compile. At runtime, `OutboundMessageSchema`, which `send` validates with, refuses both and neither with an issue on `to` and on `recipient`, and the fake Graph API validates with the same schema, so it refuses both where Meta would accept them. A send to a BSUID resolves with `SentMessage.userId` and no `waId`. A send to a phone number resolves with `waId` and no `userId`: Meta leaves the BSUID out of that response.

**The check sits on the union, and the per-type schemas are looser than their types.** `TextMessageSchema` and the others carry no refinement. Zod refuses `.pick()` and `.omit()` on a schema with a refinement, and users build their own variants from these schemas, so a refined `TextMessageSchema` would break them. The exported types are derived with `Addressed`, so they are stricter than the schema they come from: `TextMessage` forbids a message with both or neither, `TextMessageSchema` parses one. This is a deliberate, narrow departure from [ADR 0002](0002-zod-as-source-of-types.md), where the schema is the single source of the type. It covers the two target fields only, each schema's documentation says so, and the check that matters runs wherever a message is sent. A caller who validates with a per-type schema alone gets no target check.

**Key by BSUID, send to the phone number.** The two orders answer different questions. The key says who the user is, and it has to outlive the phone number being present or absent, so the BSUID comes first. `sendTargetOf(user)` says how to reach them, so the phone number comes first: it returns `{ to: phone }` when the phone number is known and `{ recipient: userId }` otherwise. A send to the phone number counts as an interaction in Meta's 30-day rule, which keeps the number inside the window and in the webhooks that follow, and it is the only address that works for the authentication templates that Meta refuses by BSUID. A user Meta names only by BSUID is sent to by BSUID, which is all there is. The first `sent` status of a send to a phone number carries both ids, which is where to link them.

**Deduplication.** Message keys (`message:{id}`) and status keys (`status:{id}:{status}`) are built from message ids and never depended on the phone number. The marketing preference key, which named the user, now names the BSUID when the item has one and the phone number otherwise, so a redelivery that gains or loses the phone number keeps its key. The two cannot collide, because a BSUID starts with a country code and a period. Nothing had been released with the old key, so there is nothing to migrate.

**Identity changes.** A `message.system` event of type `user_changed_number` or `user_changed_user_id` carries `identityChange`: the type, the ids before the change (`previous_user_id`, `previous_parent_user_id` and the message's `from`) and after it (`user_id`, `parent_user_id` and `wa_id`, which is usually absent for `user_changed_user_id`). The application moves what it keyed on `previous` to `current`. There is no separate event and no `user_id_update` field: Meta delivers the change as a message with its own id, which is claimed and dispatched like any other, and an event for a field that never arrives would be API for nothing. On that event, `user` names whatever the message's sender fields name, usually the identity from before the change, so a handler re-keys from `identityChange` and never from `user`. The simulator builds both system types.

The alternatives lose on one point each. Keeping `from` and adding `fromUserId` leaves every application to work out the key and the send address, and to get them wrong in different ways. Replacing the phone number by the BSUID would turn a user Meta did not rename into a stranger and break every send to a number. Sending to `to` only cannot reach a user whose phone number Meta withholds. Allowing both fields copies Meta's silent preference for `to`. A refinement on each per-type schema would make them unusable as building blocks, and types alone would let a plain JavaScript caller, or a tool filling in fields from a model, name both. A BSUID-first send target would drop the phone number out of Meta's window for every user who has one. A separate identity event would add a name for something Meta delivers as a message.

### Consequences

- Good: one line answers any inbound message, `sendText({ ...sendTargetOf(event.user), body })`, whatever Meta shared.
- Good: a redelivery that gains or loses the phone number is still one event, and one user is still one key.
- Good: a send goes where the code says, and mistakes are `ValidationError`s before any request.
- Good: the per-type schemas keep working as building blocks, and the departure from the schema-is-the-type rule is confined to two fields.
- Bad: a user first seen before April 2026 is stored under their phone number, and the same person seen after it has a BSUID key. Myna does not merge them. Store both ids next to the key, look a user up by either, and link on an `identityChange`, on a later event that carries both, or on the first `sent` status of a send to a phone number.
- Bad: the authentication-template limit cannot be caught before sending. A one-tap, zero-tap or copy-code template sent to a user known only by BSUID fails with 131062, which is classified as a `RecipientError` and is not retryable. `sendTargetOf` helps only when the phone number is known.
- Bad: the per-type schemas accept messages their types reject, so type checking and `parse` disagree on those two fields.
- Bad: Myna is stricter than Meta. A request naming both fields, which Meta accepts, is refused, and the fake Graph API refuses it too, so tests do not reproduce Meta's silent choice.
- Bad: phone-first sending rests on Meta's 30-day rule as the page describes it today. If Meta changes the rule, `sendTargetOf` should be revisited.
- Bad: campaign audiences and the MCP send tools still address recipients by phone number only.

## More information

- Meta, "Business-scoped user IDs": the phone number rules, the `to` and `recipient` fields, error 131062 and the system messages.
- [ADR 0002](0002-zod-as-source-of-types.md): still holds. This record is an exception for the target fields of outbound messages.
- [ADR 0006](0006-webhook-router-and-dedupe.md): the per-event keys, of which only the preference key changed.
- [ADR 0003](0003-error-taxonomy.md): 131062 is classified as a `RecipientError`.
- 2026-10-14: campaign rows and the MCP send tools take `to` or `recipient` as well, so the consequence above about them no longer applies. `CampaignRecipientSchema` carries the same exactly-one refinement, so `.pick()` and `.omit()` throw on it; `.shape` and `.extend` with new keys work.
