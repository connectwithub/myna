---
'@mynakit/mcp': minor
---

The send tools address a user by phone number or by business-scoped user id. Every send tool, `send_reaction` included, takes `recipient` beside `to`, exactly one of the two: a call with neither or both is refused before any request, with a message that names both fields. `SendResult` echoes the target as given and whichever id Meta returned, `waId` for a send by `to` and `userId` for a send by `recipient`.

An entry of `MYNA_MCP_ALLOWED_RECIPIENTS` is a phone number or a business-scoped user id, kept whole and compared with its letter case; `to` is checked against the phone numbers and `recipient` against the user ids, and a lowercase user id stops the server at start with the entry's index. The server's instructions, the field descriptions and `send_template` say that one-tap, zero-tap and copy-code authentication templates need `to` (Meta's error 131062). `simulate_loop` matches a send by its `recipient` and takes a user id in a failure's `to`. The dry run seeds a fourth template, `login_code`, an authentication template that shows the 131062 refusal.
