# @mynakit/mcp

## 0.1.0

### Minor Changes

- 97f6643: First release of `@mynakit/mcp`: a Model Context Protocol server for one WhatsApp development number, built on `@mynakit/cloud-api`, the `@mynakit/webhooks` simulator and the MCP TypeScript SDK.
  
  - Thirty tools: `doctor`, which checks the configuration without sending anything, and twenty-nine in five toolsets. `messages`: a send for every message type (text, template, image, video, document, audio, sticker, reply buttons, list, CTA URL, reaction, location, contacts) and `mark_read`. `media`: upload, get, download and delete. `templates`: list, get, create, edit and delete. `account`: the phone number and its business profile. `simulator`: `simulate_event`, `simulate_build`, `simulate_replay` and `simulate_loop`, which deliver signed webhooks to a local endpoint and turn the sends the fake accepted into status webhooks. `MYNA_MCP_TOOLSETS` serves a subset.
  - Every tool sets all four annotation hints from a fixed profile and returns structured content with `mode`, a short summary and the same data as JSON. A failure is a tool result with a `kind`, retry advice, Meta's code, subcode and category when there are any, and a hint for what to check next.
  - Five resources (`myna://phone-number`, `myna://business-profile`, `myna://templates`, `myna://errors`, `myna://limits`) and two prompts (`draft_template`, `diagnose_failed_send`).
  - Safe by default. Every send names its recipient in `to` or `recipient`; an allow list (`MYNA_MCP_ALLOWED_RECIPIENTS`) refuses every other recipient before any request, and stops the server at start when it is set but empty. A sliding window caps sends per minute and a gate caps Graph calls in flight. A send whose outcome is unknown comes back as `delivery_unknown` and is never resent automatically. Secrets come from the environment only and are redacted from every result, error message and log line; file paths stay inside one root, and simulated webhooks go to loopback addresses only.
  - A dry run (`--dry-run` or `MYNA_MCP_DRY_RUN=1`) starts the fake Graph API in the server's process, with four seeded templates, so every tool can be tried with no Meta account. It refuses exactly what a live server would.
  - The `myna-mcp` command serves stdio, or stateless Streamable HTTP on a loopback address with `--http`, which checks `Host` and `Origin`, caps the body and requires a bearer token in live mode. Both serve clients of the 2025 and the 2026-07-28 protocol revisions, and HTTP answers with JSON in both. SIGINT and SIGTERM close the server within five seconds.
  - `createMynaMcpServer` embeds the same server: `createServer()` makes an SDK server per connection for the SDK's era-negotiating entries, `server` is one SDK server for a direct connection in the 2025 revisions, and `serveStdio()`, `serveHttp()` and `close()` run it. `resolveMynaMcpConfig` applies the command's configuration rules, and `TOOL_NAMES`, `TOOLSETS`, `RESOURCE_URIS`, `PROMPT_NAMES` and `MYNA_MCP_DEFAULTS` hold the public names and limits.
- b0023d5: The send tools address a user by phone number or by business-scoped user id. Every send tool, `send_reaction` included, takes `recipient` beside `to`, exactly one of the two: a call with neither or both is refused before any request, with a message that names both fields. `SendResult` echoes the target as given and whichever id Meta returned, `waId` for a send by `to` and `userId` for a send by `recipient`.
  
  An entry of `MYNA_MCP_ALLOWED_RECIPIENTS` is a phone number or a business-scoped user id, kept whole and compared with its letter case; `to` is checked against the phone numbers and `recipient` against the user ids, and a lowercase user id stops the server at start with the entry's index. The server's instructions, the field descriptions and `send_template` say that one-tap, zero-tap and copy-code authentication templates need `to` (Meta's error 131062). `simulate_loop` matches a send by its `recipient` and takes a user id in a failure's `to`. The dry run's seeded templates include `login_code`, an authentication template that shows the 131062 refusal.

### Patch Changes

- 70e0829: The error guidance covers Meta error 131062, an authentication template sent to a business-scoped user id: send it to the user's phone number instead.
- f2f2165: The simulator tool builds the `phone_number.username` event and takes `username`, `parentUserId` and `systemType`, plus `null` for a phone number or a business-scoped user id, which builds a user named by id alone or by phone number alone.
