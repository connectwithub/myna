---
status: accepted
date: 2026-10-01
---

# Guard the MCP server with explicit recipients, an allow list and a dry run

## Context and problem statement

`@mynakit/mcp` lets an MCP client, such as an agent in an editor or a desktop assistant, call the WhatsApp Cloud API through one `CloudApiClient`. Some of its tools cannot be undone: once Meta accepts a message, it is on a real person's phone, and a deleted or edited template goes back to review.

The model that picks the calls acts on text it reads: tool results, files, webhook payloads and whatever else is in its context, some of it written by people the developer does not know. A call can therefore be steered by content the user never looked at. MCP's tool annotations (`readOnlyHint`, `destructiveHint` and the rest) are hints that clients must treat as untrusted, and how often a client asks before a call is up to the client and its user. The token the server holds can send to anyone, and manage the account's templates and media.

The server is meant for one development or test number, but nothing technical stops someone from giving it a production token. Its safety has to hold without trusting the model, the hints or the client.

## Decision drivers

- No message to a number the developer did not choose, whatever the model is told
- No secret in anything that leaves the process: results, errors, logs or command-line output
- Every tool usable with no Meta account and no risk
- Honest annotations, without depending on them
- A failure the model can act on, including "Meta may or may not have sent it"

## Considered options

- Rely on the client: annotations, and per-call confirmation in the MCP client
- A default recipient in the server's configuration, used when a call names none
- **Explicit recipients checked against a server-side allow list, local send and concurrency limits, redaction of secrets, and a dry run against an in-process fake Graph API**

## Decision outcome

Chosen: **explicit recipients, an allow list, local limits, redaction and a dry run**.

- **Explicit recipients.** Every send tool requires `to`, and no default recipient exists anywhere in the configuration.
- **The allow list.** `MYNA_MCP_ALLOWED_RECIPIENTS` holds the numbers the send tools may message. The check runs after the input schema and before cloud-api's validation or any request: the digits of `to`, without a leading `+`, must equal an entry. A refusal (`recipient_not_allowed`) makes no request and does not count against the send window. A list that is set but empty, or holds an entry that is not a phone number, stops the server at start. When the list is unset every recipient is allowed; in live mode the server logs one warning at start and `doctor` warns. `mark_read`, the media tools and the template tools name no recipient and are not checked.
- **Secrets stay in the process.** The access token, the app secret and the HTTP bearer token come from the environment or from embedding options only: other users of the machine can read a process's arguments, so a flag named like a secret is a usage error whose message never repeats the value. No variable or flag can change the Graph base URL, so nothing can point the token at another host. A redactor built at start replaces each secret in every content block, structured result, JSON-RPC error message and log line. That is a second line of defence: no tool returns a secret in the first place.
- **The dry run.** `MYNA_MCP_DRY_RUN=1` or `--dry-run` starts the fake Graph API from `@mynakit/cloud-api/testing` in the process, on 127.0.0.1, with its own token and ids and three seeded templates. The configured token goes nowhere. Every tool keeps its schema, annotations and checks, the allow list included, so a dry-run session refuses exactly what a live one would. Every result carries `mode`, and every summary starts with `[dry run]`. The dry run is on when either the environment or the flag turns it on: precedence never turns a safety setting off.
- **Three outcomes for a send.** Accepted; rejected, when Meta answered with its error object or a local check refused, and nothing was sent; or `delivery_unknown`, when the request may have reached Meta: a dropped connection, a gateway error page, a success without a message id, or a timeout after the request started. `delivery_unknown` is never retryable, and the result, the summary and the server's instructions all say not to resend automatically, because a resend may deliver twice ([ADR 0003](0003-error-taxonomy.md)).
- **Local limits.** A sliding 60-second window caps sends that passed the allow list (30 by default) and a gate caps Graph calls in flight (4 by default), each call inside its own timeout. They guard against a runaway loop of calls; Meta's own limits still apply.
- **Annotations from fixed profiles.** Every tool sets all four hints from one of eight profiles, because MCP's defaults would call most tools destructive and open-world. `edit_template` is destructive, since Meta replaces a template wholesale. Safety rests on the checks above, never on the hints.
- **Narrow reach.** File paths stay inside one root directory, checked as written and after resolving symbolic links, and downloads never overwrite a file. Simulated webhooks go to loopback addresses only. HTTP mode binds loopback only, checks `Host` and `Origin`, and requires a bearer token in live mode. There is no tool for raw Graph requests: one could send without naming a recipient the server can check, and could not be annotated honestly.

Relying on the client was rejected because hints are untrusted by design and confirmation depends on each client and its settings: a server that can message anyone is one hurried approval away from a message to the wrong person. A default recipient was rejected because a call that leaves out `to`, by mistake or by injection, would still send somewhere, and the person approving the call would not see where.

### Consequences

- Good: a mistaken or injected call cannot message a number outside the list, in either mode.
- Good: every failure is a tool result with a kind and retry advice that the model can read and act on; only an unknown tool, resource or prompt, or a malformed request, is a protocol error.
- Good: anyone can try every tool, and an agent can be developed against the server, without a Meta account.
- Bad: matching is on the digits given in `to`. A user's WhatsApp id can differ from their phone number, so the list must hold numbers in the form the agent will pass.
- Bad: the allow list is optional. Without it a live server can message anyone, which the start log and `doctor` only warn about.
- Bad: the send window and the gate belong to one process; several servers on one token do not share them.

## More information

- MCP specification: "Security Best Practices"; "Tools", whose annotations clients must treat as untrusted unless the server is trusted; and the Streamable HTTP transport, which asks servers to validate `Origin` and to bind to localhost.
- Meta, Cloud API "Error codes": a test number messages only the recipients on its own allow list (131030). The server's list also guards numbers that have none.
- [ADR 0003](0003-error-taxonomy.md): sends are never retried blindly.
- 2026-10-14: since 0.1.0 the send tools take `to` (a phone number) or `recipient` (a business-scoped user id, [ADR 0010](0010-identify-users-by-business-scoped-user-id.md)), exactly one; the allow list holds phone numbers and user ids, each matched against its own kind; and the dry run seeds four templates, one of them an authentication template. The decision stands; the lines above that say `to` and three templates describe the state before that.
