# @mynakit/mcp

A [Model Context Protocol](https://modelcontextprotocol.io) server for one WhatsApp development number: tools to send every message type, manage templates and media, read the phone number and its business profile, and deliver simulated webhooks to a local endpoint, with a `doctor` check, five resources, two prompts and a dry run that needs no Meta account. Every tool maps to a call in `@mynakit/cloud-api` or `@mynakit/webhooks`, and it is safe by default: every send names its recipient, an allow list refuses everyone else, and the token never leaves the process.

```bash
pnpm add -g @mynakit/mcp   # the myna-mcp command, for an MCP client to start
pnpm add @mynakit/mcp @mynakit/cloud-api   # createMynaMcpServer, to embed the server in your own program
```

Requires Node 22 or later. ESM only. The runtime dependencies are `@mynakit/cloud-api`, `@mynakit/webhooks`, the MCP SDK's server packages and `zod`.

The server is built for a development or test number. Nothing technical stops you from giving it a production token, so set an allow list (see Safety).

## Sixty seconds

You need no Meta account. Add the server to your MCP client's configuration, in dry-run mode:

<!-- client-config: dry-run -->
```json
{
  "mcpServers": {
    "myna": {
      "command": "myna-mcp",
      "env": {
        "MYNA_MCP_DRY_RUN": "1",
        "MYNA_MCP_ALLOWED_RECIPIENTS": "15550001111",
        "MYNA_APP_SECRET": "<the secret your local endpoint verifies with>",
        "MYNA_MCP_WEBHOOK_URL": "http://127.0.0.1:3000/webhook"
      }
    }
  }
}
```

`MYNA_MCP_DRY_RUN=1 myna-mcp` is the same from a shell. In a dry run the server starts a fake Graph API inside its own process, on 127.0.0.1, and every tool answers from it: nothing leaves your machine, and no token is needed. Restart the client, then ask your assistant to run `doctor`, send a hello to 15550001111 and simulate an incoming text. It makes these three calls and reads these results (`…` marks what is cut here):

<!-- transcript: sixty-seconds -->
```text
> doctor
{"mode": "dry_run", "ok": true, "checks": [{"id": "mode", "status": "info", …}, …]}

> send_text {"to": "15550001111", "body": "Hello from my assistant"}
{"mode": "dry_run", "accepted": true, "deliveryUnknown": false, "messageId": "wamid.…", "to": "15550001111"}

> simulate_event {"event": "message.text", "input": {"body": "Hi!"}}
{"mode": "dry_run", "event": "message.text", "url": "http://127.0.0.1:3000/webhook", "status": 200, "messageId": "wamid.…"}
```

Each result is a one-line summary for the model followed by the same data as JSON. `mode` says `dry_run`, and the summary starts with `[dry run]`. The third call needs an endpoint to deliver to: `MYNA_MCP_WEBHOOK_URL` is the app you are building, and `MYNA_APP_SECRET` the secret it verifies signatures with (see Simulating webhooks). Without a client at hand, `examples/mcp-dry-run` in the repository starts the server over stdio and makes a few calls.

For a real development number, drop the dry run and give the server your credentials:

<!-- client-config: live -->
```json
{
  "mcpServers": {
    "myna": {
      "command": "myna-mcp",
      "env": {
        "WHATSAPP_TOKEN": "<system-user access token>",
        "WHATSAPP_PHONE_NUMBER_ID": "<phone-number id>",
        "WHATSAPP_BUSINESS_ACCOUNT_ID": "<business account id>",
        "MYNA_MCP_ALLOWED_RECIPIENTS": "15550001111,15550002222"
      }
    }
  }
}
```

That file now holds your token: keep it out of version control. If `myna-mcp` is not on the client's `PATH`, as after a project-local install, use `npx` as the command and `myna-mcp` as its first argument.

## Configuration

`myna-mcp` takes each setting from the environment first, then from a flag, then from its default. `createMynaMcpServer` takes the same settings as options and never reads the environment (see Embedding).

| Variable | Flag | Default | Meaning |
|---|---|---|---|
| `WHATSAPP_TOKEN` | — | required in live mode | Access token of the development number; a system-user token is recommended |
| `WHATSAPP_PHONE_NUMBER_ID` | `--phone-number-id <id>` | required in live mode | The phone-number id to send from (digits) |
| `WHATSAPP_BUSINESS_ACCOUNT_ID` | `--business-account-id <id>` | unset | The WhatsApp Business Account id; the template tools need it |
| `MYNA_MCP_GRAPH_API_VERSION` | `--graph-api-version <v>` | v25.0 | Graph API version, `v<major>.<minor>` |
| `MYNA_MCP_DRY_RUN` | `--dry-run` | off | Use an in-process fake Graph API; 1 or true turns it on, from either source |
| `MYNA_MCP_ALLOWED_RECIPIENTS` | `--allowed-recipients <list>` | unset: every recipient | Comma-separated recipients (phone numbers or business-scoped user ids) the send tools may message |
| `MYNA_APP_SECRET` | — | unset | App secret simulated webhooks are signed with; must match the local endpoint |
| `MYNA_MCP_WEBHOOK_URL` | `--webhook-url <url>` | unset | Loopback URL of the local webhook endpoint the `simulate_*` tools deliver to |
| `MYNA_MCP_ROOT` | `--root <dir>` | the working directory | Directory every file path must stay inside |
| `MYNA_MCP_TOOLSETS` | `--toolsets <list>` | all | Comma-separated: messages, media, templates, account, simulator; `doctor` is always on |
| `MYNA_MCP_TOOL_TIMEOUT_MS` | `--tool-timeout-ms <ms>` | 45000 | How long one tool call may run: 1000 to 300000 |
| `MYNA_MCP_MAX_SENDS_PER_MINUTE` | `--max-sends-per-minute <n>` | 30 | Sends allowed in any 60 s window: 1 to 600 |
| `MYNA_MCP_HTTP_TOKEN` | — | unset | Bearer token for HTTP mode; required in live mode, at least 32 characters |
| — | `--http` | stdio | Serve Streamable HTTP on a loopback address instead of stdio |
| — | `--host <loopback>` | 127.0.0.1 | HTTP address: 127.0.0.1, ::1 or localhost |
| — | `--port <n>` | 8790 | HTTP port; 0 picks a free one |
| — | `--path <p>` | /mcp | HTTP path |

```text
myna-mcp [--dry-run] [--allowed-recipients <list>] [--phone-number-id <id>] [--business-account-id <id>]
         [--graph-api-version <v>] [--webhook-url <url>] [--root <dir>] [--toolsets <list>]
         [--tool-timeout-ms <ms>] [--max-sends-per-minute <n>]
         [--http [--host <loopback>] [--port <n>] [--path <p>]]
myna-mcp --help
myna-mcp --version
```

The exit code is 0 after a clean shutdown, 1 on a runtime failure (a port in use, or a shutdown that overran) and 2 on a usage or configuration error. `--help` lists every flag and every variable.

When both a variable and its flag are set, the variable wins and a warning names the flag. An unknown `MYNA_MCP_*` variable is a warning too, as a guard against typos. An invalid value stops the server at start and names the setting.

**Secrets come from the environment only.** `WHATSAPP_TOKEN`, `MYNA_APP_SECRET` and `MYNA_MCP_HTTP_TOKEN` have no flag, because other users of the machine can read a process's arguments but not its environment. A flag named like a secret (`--token`, `--access-token`, `--app-secret`, `--http-token`) is a usage error, and its message never repeats the value. The Graph API's base URL and the `fetch` the client uses are embedding options only: no variable or flag can point the token at another host.

**The dry run.** `MYNA_MCP_DRY_RUN=1` or `--dry-run` starts the fake Graph API from `@mynakit/cloud-api/testing` in the server's process, on 127.0.0.1, with its own token and ids. The configured token goes nowhere: `doctor` checks its shape and nothing more. The fake holds four templates, all `en_US` and approved: `hello_world` (utility, no variables, the name of the sample template Meta gives test numbers, so the same `send_template` call works in both modes), `order_update` (utility, positional variables and a quick-reply button), `seasonal_offer` (marketing, a named variable and a URL button with a variable) and `login_code` (authentication, one variable and a copy-code button). Sent by `recipient`, `login_code` gets 131062, as Meta refuses an authentication template that way. A template send for any other name or language gets 132001, as it would from Meta. Every tool keeps its schema, annotations, checks and limits, the allow list included, so a dry-run session refuses exactly what a live one would. The dry run is on when either the variable or the flag turns it on: `MYNA_MCP_DRY_RUN=0` together with `--dry-run` is a dry run, because precedence never turns a safety setting off.

**The allow list.** `MYNA_MCP_ALLOWED_RECIPIENTS` is a comma-separated list of recipients, each a phone number or a business-scoped user id (BSUID). In a phone number, spaces, `-`, `(`, `)` and a leading `+` are ignored, and what is left must be 6 to 20 digits. A BSUID is a two-letter country code in capitals, a period and up to 128 letters and digits, such as `US.abc123`, with `ENT.` after the period for a parent BSUID; it is trimmed and kept whole, and compared with its letter case. A send tool accepts a `to` whose digits, without a leading `+`, equal a phone entry exactly, and a `recipient` that equals a BSUID entry exactly; a phone entry never allows a `recipient`, nor a BSUID entry a `to`. The list fails closed: one that is set but holds no entries, or an entry that is neither a phone number nor a BSUID (a lowercase country code, for one), stops the server at start instead of being ignored, because a typo must never widen who the server may message. Unset, every recipient is allowed; in live mode the server then logs a warning at start and `doctor` warns. List recipients in the form the agent will pass in `to` or `recipient`, because a user's WhatsApp id can differ from their phone number, and a BSUID names a user only to the business portfolio that received it. A Meta test number has an allow list of its own (code 131030), which still applies, and a test number refuses every send by BSUID; the server's list guards numbers that have none.

**Toolsets.** Thirty tools are a lot for some clients, so `MYNA_MCP_TOOLSETS=messages,templates` serves only those toolsets and `doctor`. Switching a toolset off removes its tools from `tools/list`; it never changes a tool that stays. An unknown toolset name is an error.

**Files.** `upload_media`, `download_media` and `simulate_replay` read and write files only inside `MYNA_MCP_ROOT`, which defaults to the directory the server starts in. A client may start the server in a directory you did not expect, so set it.

## Tools

Thirty tools: `doctor`, which is always on, and five toolsets. `tools/list` returns them in the order of the tables below, and `TOOL_NAMES` holds the names in the same order. The names, schemas and annotations are the same in both modes.

- Every send tool names its recipient in exactly one of `to` (a phone number) and `recipient` (a business-scoped user id, whole, such as `US.abc123`): a call with neither, or with both, is refused before any request, and the JSON Schema marks both optional because it cannot say "exactly one". One-tap, zero-tap and copy-code authentication templates need `to`, because Meta refuses them by `recipient` with error 131062. They also take `callbackData` (your own string, up to the cap in `myna://limits`, echoed in the message's status webhooks) and, except `send_reaction`, `replyTo` to quote a message you received.
- Media is named by exactly one of `mediaId` (media uploaded to this number) and `link` (a public https URL).
- Every field of every input schema has a description, and caps come from cloud-api's `LIMITS` and `MEDIA_TYPES`, so `tools/list` and `myna://limits` are the reference for inputs.

A send result carries the recipient as the call gave it, `to` or `recipient`, and the id Meta reported for it: `waId` for a send by `to`, `userId` for a send by `recipient`. In a dry run the fake answers as Meta does, so this runs as written:

<!-- example: recipient -->
```ts
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createMynaMcpServer } from '@mynakit/mcp';

const myna = await createMynaMcpServer({
  dryRun: true,
  allowedRecipients: ['US.abc123', '15550001111'],
});
const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
const connection = serveStdio(() => myna.createServer(), { transport: serverSide });
const client = new Client(
  { name: 'my-agent', version: '1.0.0' },
  { versionNegotiation: { mode: 'auto' } },
);
await client.connect(clientSide);

// A send by business-scoped user id: the result echoes recipient and Meta's userId.
const text = await client.callTool({
  name: 'send_text',
  arguments: { recipient: 'US.abc123', body: 'Hello from my agent' },
});
const result = text.structuredContent as { recipient?: string; userId?: string; to?: string };
console.log(result.recipient, result.userId, result.to); // US.abc123 US.abc123 undefined

// An authentication template needs the phone number: Meta refuses it by recipient (131062).
const code = await client.callTool({
  name: 'send_template',
  arguments: { recipient: 'US.abc123', name: 'login_code', language: 'en_US', body: ['123456'] },
});
const detail = code.content[1];
console.log(code.isError, detail?.type === 'text' ? JSON.parse(detail.text).error.code : ''); // true 131062

// Both fields at once are refused before any request, so only the first send was accepted.
const both = await client.callTool({
  name: 'send_text',
  arguments: { to: '15550001111', recipient: 'US.abc123', body: 'Hello' },
});
console.log(both.isError, myna.graph?.accepted.length); // true 1

await client.close();
await connection.close();
await myna.close();
```

Every tool sets all four annotation hints, from one of eight profiles. MCP's own defaults (destructive, open world) would mislabel most tools. Hints are advice for clients that ask before a call; the server's safety never rests on them. `openWorldHint` describes live mode, where a call reaches Meta: the simulator tools reach only loopback, so it is false for them.

| Profile | `readOnlyHint` | `destructiveHint` | `idempotentHint` | `openWorldHint` |
|---|---|---|---|---|
| `read` | true | false | true | true |
| `read-local` | true | false | true | false |
| `send` | false | false | false | true |
| `write` | false | false | false | true |
| `write-idempotent` | false | false | true | true |
| `destroy` | false | true | true | true |
| `local` | false | false | false | false |
| `local-idempotent` | false | false | true | false |

### doctor

| Tool | What it does | Hints | Side effect and cost |
|---|---|---|---|
| `doctor` | Checks the configuration and the access to the number, the templates and the webhook URL | `read` | None: GET requests only, and reading is free |

### messages

Thirteen send tools and `mark_read`. A send is accepted or rejected by Meta; acceptance is not delivery, which arrives later as status webhooks. Free-form messages reach a user only within 24 hours of their last message to the number, and cost nothing there; Meta may charge for template messages, by category. Everything else in the tables below is free: reads, media, template management and the simulator, which never reaches Meta.

| Tool | What it does | Hints | Side effect and cost |
|---|---|---|---|
| `send_text` | A text message, with an optional link preview | `send` | Sends a message |
| `send_template` | An approved template by name and language, with values for its header, body and buttons, or Meta's own `components` | `send` | Sends a message; the only kind allowed outside the 24-hour window, and Meta may charge for it |
| `send_image` | An image, by media id or public link, with an optional caption | `send` | Sends a message |
| `send_video` | A video, by media id or public link, with an optional caption | `send` | Sends a message |
| `send_document` | A document, by media id or public link, with an optional caption and file name | `send` | Sends a message |
| `send_audio` | An audio file, or a voice message with `voice` | `send` | Sends a message |
| `send_sticker` | A sticker, by media id or public link | `send` | Sends a message |
| `send_reply_buttons` | A message with one to three reply buttons and an optional header and footer | `send` | Sends a message |
| `send_list` | A message whose button opens a list of choices in sections | `send` | Sends a message |
| `send_cta_url` | A message with one button that opens a URL | `send` | Sends a message |
| `send_reaction` | An emoji reaction to a message; an empty emoji removes an earlier one | `send` | Sends a message |
| `send_location` | A location pin, with an optional name and address | `send` | Sends a message |
| `send_contacts` | One or more contact cards, in Meta's wire format | `send` | Sends a message |
| `mark_read` | Marks a message you received as read, optionally with a typing indicator | `write-idempotent` | Shows blue ticks to the sender; names no recipient, so the allow list does not apply |

### media

| Tool | What it does | Hints | Side effect and cost |
|---|---|---|---|
| `upload_media` | Uploads a file under the root, or inline base64, as media of this number | `write` | Stores the file with Meta; the id expires after about 30 days |
| `get_media` | The MIME type, SHA-256 and size of media; Meta's short-lived download URL is left out | `read` | None |
| `download_media` | Downloads media: images and audio up to 2 MiB come back inline, anything else needs `saveTo` | `write-idempotent` | Creates a new file under the root when `saveTo` is set; never overwrites |
| `delete_media` | Deletes uploaded media | `destroy` | Deletes the media |

### templates

These tools work on the business account, so they need `WHATSAPP_BUSINESS_ACCOUNT_ID`. Without it each answers with a `config` error that names the variable, and the dry run uses the fake's account.

| Tool | What it does | Hints | Side effect and cost |
|---|---|---|---|
| `list_templates` | Lists templates, filtered by name or status, up to `maxItems`; components only when asked for | `read` | None |
| `get_template` | One template by id, as Meta returns it | `read` | None |
| `create_template` | Creates a template from Meta's wire format | `write` | Submits the template to Meta's review |
| `edit_template` | Replaces a template's components, and optionally its category or time to live | `destroy` | Replaces the template wholesale; an approved template goes back to review |
| `delete_template` | Deletes a template by name, which removes every language, or with `id` one language only | `destroy` | Deletes the template |

### account

| Tool | What it does | Hints | Side effect and cost |
|---|---|---|---|
| `get_phone_number` | The number's display number, verified name, quality rating and messaging limit | `read` | None |
| `get_business_profile` | The number's business profile | `read` | None |

### simulator

These tools send webhooks the way Meta would, to your own endpoint on this machine. See Simulating webhooks.

| Tool | What it does | Hints | Side effect and cost |
|---|---|---|---|
| `simulate_event` | Builds one webhook event, any name in `WEBHOOK_EVENT_NAMES`, signs it and POSTs it to the local endpoint | `local` | Your endpoint receives the event and runs its handlers |
| `simulate_build` | Builds the payload of one event, as Meta would send it, without signing or delivering it | `read-local` | None |
| `simulate_replay` | Re-signs recorded webhooks from a file or directory under the root and delivers them in file-name order | `local` | Your endpoint receives each recording |
| `simulate_loop` | Turns the sends the fake accepted since the last call into `sent`, `delivered` and `read` webhooks, or into failures you name; dry run only | `local-idempotent` | Your endpoint receives the statuses; in live mode the call is refused |

## Resources

Five read-only resources, all `application/json`, each returned as one text content. A read that fails becomes a JSON-RPC error whose message carries Meta's code and category, with secrets redacted; it is never an empty result.

| URI | Content | Listed |
|---|---|---|
| `myna://phone-number` | The phone number's record: display number, verified name, quality rating and messaging limit | always |
| `myna://business-profile` | The number's business profile | always |
| `myna://templates` | Every template with its components, at most 250 | only with a business account id |
| `myna://errors` | The six error categories, with what they mean and what to do, and every Meta error code Myna classifies, with notes | always |
| `myna://limits` | The length, count and media-size caps of messages and templates, and the Graph API version | always |

## Prompts

Prompt arguments are strings; `?` marks an optional one. An invalid argument is a JSON-RPC error, -32602.

| Prompt | Arguments | What it returns |
|---|---|---|
| `draft_template` | `purpose`, `category?`, `language?`, `parameterFormat?`, `buttons?` | One user message that asks for a `create_template` input in Meta's wire format and states the rules: a lowercase name with underscores, positional or named variables and never both, an example for every variable, a URL button's variable at the end of its URL, the buttons component last. It tells the model to look at `list_templates` first and to edit an existing template rather than re-create it, to call `create_template` only after you approve the draft, and it embeds `myna://limits`. |
| `diagnose_failed_send` | `code`, `subcode?`, `details?`, `tool?` | One user message: the error's category and whether it is retryable, whether Myna's table knows the code, what it means, the likely causes, and the next calls to make (`doctor`, `get_template`, `list_templates`, `get_phone_number`). It repeats the rule that a `delivery_unknown` send is never resent automatically. |

## Results and errors

A successful call returns three things: `structuredContent`, an object that conforms to the tool's output schema and always carries `mode` (`live` or `dry_run`); a first text content, a summary of at most 300 characters; and a second text content with the same object as compact JSON, for clients that read only `content`. Summaries never repeat a message body, caption, contact card or file content, which are already in the agent's input. In a dry run every summary starts with `[dry run]`. `download_media` may add an `image` or `audio` content block.

A failed call has `isError: true`, a summary first, and `{ "error": … }` as JSON second. It has no `structuredContent`: a client validates any structured content it receives against the tool's output schema, and an error object would make it throw instead of showing the model what went wrong. The error has `kind`, `message`, `retryable`, `tool` and `mode`, and when they apply `deliveryUnknown`, Meta's `code`, `subcode`, `category`, `details` and `fbtraceId`, `httpStatus`, `retryAfterMs`, `issues` (each validation problem with its path) and a `hint` with what to check next. `retryable` is the server's advice to the agent.

Protocol errors are only for an unknown tool, resource or prompt, an invalid prompt argument and a malformed request. Everything that goes wrong inside a call is a tool error the model can read and act on.

| Kind | When | Retryable |
|---|---|---|
| `meta` | Meta answered with its error object; for a send, nothing was sent | the error's own |
| `delivery_unknown` | A send may or may not have reached Meta | no |
| `network` | A call that is not a send got no answer | yes |
| `validation` | The input failed a check after the schema's own, or cloud-api's; also a send that names neither or both of `to` and `recipient` and skipped the schema | no |
| `recipient_not_allowed` | `to` or `recipient` is not on the allow list | no |
| `local_rate_limit` | The server's send window is full; `retryAfterMs` says when it frees | yes |
| `config` | A setting the tool needs is missing: the business account id, the app secret or the webhook URL | no |
| `dry_run_only` | A dry-run-only tool was called in live mode | no |
| `path_not_allowed` | A path leads outside the root, directly or through a symbolic link | no |
| `file` | A missing file, a `saveTo` that exists, or a file over its cap | no |
| `url_not_loopback` | A simulated webhook would leave this machine | no |
| `endpoint_rejected` | The local endpoint answered with a status other than 2xx | no |
| `timeout` | The call ran out of time, or was cancelled before it started | yes |
| `internal` | Anything else; the server log has the details | no |

## Safety

The server is meant to run next to a model that acts on text it reads, some of it written by people you do not know, so its safety holds without trusting the model, the annotations or the client. [ADR 0008](https://github.com/connectwithub/myna/blob/main/docs/adr/0008-mcp-safety-model.md) has the reasoning.

- **Explicit recipients.** Every send names its recipient in exactly one of `to` and `recipient`, and no default recipient exists anywhere in the configuration. A call that names neither is an error, not a send to someone, and one that names both is an error too, because Meta would send to `to` and ignore `recipient`. The server checks this itself, before the allow list, for input that did not pass through the schema.
- **An allow list.** The check runs after the input schema and before cloud-api's validation or any request, on `to` against the phone entries and on `recipient` against the BSUID entries. A refusal is `recipient_not_allowed`: no request is made, and it does not count against the send window. See Configuration for the rules, and why a list that is set but empty stops the server.
- **Secrets stay in the process.** The token goes only to the Graph client, which sends it only to the Graph API and Meta's media hosts. A redactor built at start replaces the token, the app secret and the HTTP token with `[redacted]` in every content block, structured result, JSON-RPC error message and log line. That is the second line of defence: no tool returns a secret in the first place.
- **A dry run.** Every tool can be tried with no account and no risk. See Configuration.
- **Three outcomes for a send.** *Accepted*: the result has `accepted: true` and `deliveryUnknown: false`, and says that acceptance is not delivery. *Rejected*: Meta answered with its error object, or a local check refused; `deliveryUnknown` is false and nothing was sent. *Unknown*: `kind: "delivery_unknown"`, `deliveryUnknown: true`, `retryable: false`. That covers a dropped connection, a gateway error page, a success without a message id, and a timeout or cancellation after the request started. **A send whose outcome is unknown is never resent automatically.** It may have been delivered, and a second send would deliver twice: check the recipient's chat or wait for a status webhook. The result, its summary and the server's instructions to the model all say so.
- **Local limits.** A sliding 60-second window allows 30 sends a minute that passed the allow list (`MYNA_MCP_MAX_SENDS_PER_MINUTE`), and at most 4 Graph calls run at once, across tools, resources and `doctor`. They guard against a runaway loop of calls; Meta's own limits still apply. One call is bounded too: the Graph client gives each attempt 15 seconds and makes at most two, waiting at most 5 seconds between them, which ends inside the 45 seconds a tool may run. A send is still retried only after Meta's own error object. Cloud-api takes no abort signal, so a call that times out is not stopped: its late result is discarded and logged, and a cancellation is honoured only until the Graph call starts.
- **Narrow reach.** File paths stay inside the root, checked as written and again after symbolic links are resolved, and a download never overwrites a file or creates a directory. An upload's size is checked before the file is read. Simulated webhooks go to loopback addresses only. HTTP mode binds loopback only, checks `Host` and `Origin`, and requires a bearer token in live mode.
- **No raw Graph tool.** Neither a raw request nor a raw send of an arbitrary message exists. A raw `POST` to the messages endpoint is a send that names no recipient the server can check, and one tool could not be annotated honestly when it may read, write or delete anything the token reaches.
- **Quiet logs.** Logs go to stderr, one line per tool call: the tool, the outcome, the duration and the message or media id. The recipient, bodies, captions, contact cards, payloads and file contents are never logged.

## Simulating webhooks

The app you are building receives status webhooks and inbound messages from Meta. The simulator tools let an agent send those to a local endpoint, signed with your app secret, so the whole loop of send, status and reply can be exercised without a tunnel.

- `simulate_event` builds one event with realistic defaults, signs it and POSTs it. `event` is any name in `WEBHOOK_EVENT_NAMES` (`message.text`, `status.read`, `status.failed`, `template.status` and the rest), and `input` overrides the builder's defaults, such as `{ "body": "Hi!" }` for `message.text`. `includePayload` returns the payload as well.
- `simulate_build` returns the payload without signing or delivering it, so it needs neither the app secret nor an endpoint.
- `simulate_replay` re-signs recorded webhooks (a file, or a directory read in file-name order, at most 500 files) and delivers them. `timing: "recorded"` keeps Meta's spacing, divided by `speed` and capped by `maxDelayMs`, which is at most 5 000. A recording is a `.json` file of the form `{ meta: { recordedOn, receivedAt? }, body }`, the format `myna-webhooks replay` reads. A malformed file is an error that names it, and nothing is delivered; once delivery starts, it stops at the first refusal.
- `simulate_loop` closes the loop in a dry run: it turns every send the fake accepted since the last call into `sent`, `delivered` and `read` webhooks for the endpoint, each with the send's `callbackData`. `order: "reverse"` delivers `read`, `delivered`, `sent`, to check that your handler folds out-of-order statuses. `failures` (each with `to` or `messageId`, and a Meta `code`) make the next flush that sees a matching message deliver a `failed` status with that code instead of its usual statuses, and are then spent. A send is matched by its `to` or by its `recipient`: a phone number in a failure's `to` is compared by its digits, a business-scoped user id (such as `US.abc123`) whole. The server keeps one status loop per URL and order, so a second call delivers only what is new. It is a bounded flush, never a background timer. In live mode the call is refused with `dry_run_only`.

The three signing tools need `MYNA_APP_SECRET`, set to the secret the endpoint verifies with, and an endpoint: `url` on the call, or `MYNA_MCP_WEBHOOK_URL`. Only loopback URLs are accepted (`localhost`, `127.0.0.0/8`, `[::1]`): any other is `url_not_loopback`, and having no URL at all is `config`. An endpoint that answers outside 2xx is `endpoint_rejected` with its status; 401 means it verifies with a different secret. The simulated user is the first phone number on the allow list, and the ids are the configured ones, or the fake's in a dry run.

This runs the loop in process: a router on loopback, a dry-run server, and an agent that sends a message and asks for its statuses.

<!-- example: simulate-loop -->
```ts
import { once } from 'node:events';
import { createServer } from 'node:http';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import type { DeliveryStatus } from '@mynakit/cloud-api';
import { createMynaMcpServer } from '@mynakit/mcp';
import { nextStatus, toNodeListener, WebhookRouter } from '@mynakit/webhooks';

// The endpoint under development: it verifies signatures and folds each message's statuses.
const appSecret = process.env.MYNA_APP_SECRET!;
const router = new WebhookRouter({ appSecret, verifyToken: 'dev-verify-token' });
const progress = new Map<string, DeliveryStatus>();
router.on('status', (event) => {
  const next = nextStatus(progress.get(event.messageId), event.status);
  if (next !== undefined) progress.set(event.messageId, next);
});
const endpoint = createServer(toNodeListener(router)).listen(0, '127.0.0.1');
await once(endpoint, 'listening');
const { port } = endpoint.address() as { port: number };

const myna = await createMynaMcpServer({
  dryRun: true,
  allowedRecipients: ['15550001111'],
  appSecret,
  webhookUrl: `http://127.0.0.1:${port}/webhook`,
});
const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
await myna.server.connect(serverSide);
const client = new Client({ name: 'my-agent', version: '1.0.0' });
await client.connect(clientSide);

const sent = await client.callTool({
  name: 'send_text',
  arguments: { to: '15550001111', body: 'Your order has shipped', callbackData: 'order-4521' },
});
const { messageId } = sent.structuredContent as { messageId: string };

// The fake accepted the send; the loop turns it into sent, delivered and read webhooks.
const loop = await client.callTool({ name: 'simulate_loop', arguments: {} });
const { delivered } = loop.structuredContent as { delivered: number };
console.log(delivered, progress.get(messageId)); // 3 read

await client.close();
await myna.close();
endpoint.close();
```

`examples/webhook-echo` in the repository is a complete endpoint of this kind: it marks each inbound text read and replies to it, and folds the statuses of the reply. Its `serve` script listens on 127.0.0.1 for your own tunnel, and `MYNA_MCP_WEBHOOK_URL` can point at it.

## Troubleshooting

Run `doctor` first, and again after any auth or id error. It makes GET requests only: it never sends, uploads, writes or deletes. A check is `pass`, `warn`, `fail`, `skip` or `info`, with a message and often a hint, and `ok` is false exactly when a check is `fail`. No check reports any character of a secret, its length or a hash of it.

| Check | What it looks at |
|---|---|
| `mode` | Live or dry run, and the Graph API version or the fake's address |
| `token` | A missing token; whitespace or quotes in it, a copy-paste error; a token that is all digits, an id pasted as a token; a token not shaped like a Meta access token is a warning |
| `phone_number_id` | Digits only |
| `business_account_id` | Skipped when unset, because the template tools then are unavailable; digits only; a warning when it equals the phone-number id |
| `phone_number` | The number answers: verified name, display number, quality rating and messaging limit. A failure comes with a hint for the code |
| `templates` | One template can be listed; skipped without a business account id |
| `graph_api_version` | A warning when it differs from the version Myna is tested with |
| `allow_list` | A warning when unset; otherwise the number of entries |
| `app_secret` | A warning when unset, because the signing `simulate_*` tools need it |
| `webhook_url` | Loopback only; a GET to it, where any HTTP answer is a pass and a refused connection a warning |

In a dry run the network checks run against the fake, and the token and ids are checked offline when they are set, and skipped when they are not.

| You see | It means | What to do |
|---|---|---|
| Code 190, usually on `phone_number` | The token is invalid or has expired. A user token expires, and a password change or removal from the business account invalidates it | Create a system-user token, which does not expire the way a user token does, and set `WHATSAPP_TOKEN` |
| Code 100 with subcode 33 on `phone_number` | This token sees no number with that id, often because the business account id was pasted as the phone-number id | `WHATSAPP_PHONE_NUMBER_ID` is the id of the number as WhatsApp Manager shows it; the business account id goes in `WHATSAPP_BUSINESS_ACCOUNT_ID` |
| Code 131030 from a send | Meta's own allow list for a test number: it can message only the recipients added to it in your Meta app, up to five, and it refuses every send by `recipient`. This is not the server's `recipient_not_allowed` | Add the recipient to the test number's list in the app's WhatsApp setup, and send to a phone number with `to` |
| Code 131047, usually in a `failed` status | A free-form message more than 24 hours after the user last wrote to the number. Meta accepts it, then reports the failure by webhook | Send an approved template with `send_template`; the `diagnose_failed_send` prompt explains the code |
| Code 131062 from a send | An authentication template (one-tap, zero-tap or copy-code) was sent by `recipient`, and Meta needs the user's phone number for those | Send it with `to`. If only the BSUID is known, the user has to share their phone number with the business first |
| Code 132001 | The template does not exist in that language: the name and language code must match a translation exactly | `list_templates` and `get_template` show what exists. The dry run answers 132001 for a name or language outside its four templates |
| `recipient_not_allowed` | The server's allow list refused `to` or `recipient`, and nothing was sent | Add the phone number or BSUID to `MYNA_MCP_ALLOWED_RECIPIENTS` and restart the server |
| `delivery_unknown` | The send may or may not have been delivered | Do not resend; check the recipient's chat or wait for a status webhook |

For a failure that arrives later as a `failed` status webhook, give the `diagnose_failed_send` prompt the code from the webhook, and `simulate_loop` with `failures` shows your handler one.

## Embedding

`createMynaMcpServer` builds the same server in your own process. It never reads `process.env`: pass options, or build them with `resolveMynaMcpConfig`, which applies the CLI's rules. Its options are `accessToken`, `phoneNumberId`, `businessAccountId`, `graphApiVersion`, `dryRun`, `allowedRecipients` (a list), `appSecret`, `webhookUrl`, `root`, `toolsets` (a list), `toolTimeoutMs`, `maxSendsPerMinute` and `httpToken`, as in the table above, and four for embedding and tests only: `maxConcurrentCalls`, `maxInlineBytes`, `log` (a function that takes one line; the default writes to stderr), `baseUrl` and `fetch`. Invalid options throw cloud-api's `ValidationError` with the path of each problem, such as `['allowedRecipients', 2]`, and never a secret.

The server it returns has two ways to reach its tools, resources and prompts. `createServer()` makes a new SDK `McpServer` for one connection, and is the factory to hand to the SDK's era-negotiating entries: `serveStdio(() => myna.createServer(), { transport })` from `@modelcontextprotocol/server/stdio`, for any transport, or `createMcpHandler(() => myna.createServer())` from `@modelcontextprotocol/server`, for HTTP. Those entries serve a client of either protocol era, 2025 or 2026-07-28. `server` is one `McpServer`, made once, for `server.connect(transport)`; connected directly like that, it speaks the 2025 revisions only. Either way, every connection shares one Graph client, one dry-run fake, one simulator and one set of limits. Import the SDK packages you use (`@modelcontextprotocol/server`, `@modelcontextprotocol/client`) as dependencies of your own.

The server also has `info`, which holds the version, the mode, the ids, the allow list's size, the toolsets and the tool names, and no secret; `graph`, the dry run's fake Graph API, to see what the tools did; `serveStdio()`, which serves the process's standard input and output and resolves when the input ends, and `serveHttp()`, both through `createServer()`; and `close()`, which stops the transports, the status loops and the fake.

<!-- example: embedding -->
```ts
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createMynaMcpServer } from '@mynakit/mcp';

// A dry run needs no token or ids: a fake Graph API in this process answers.
const myna = await createMynaMcpServer({ dryRun: true, allowedRecipients: ['15550001111'] });

// The SDK's era-negotiating entry, over an in-memory pair instead of stdio,
// with a new SDK server from myna.createServer() for the connection.
const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
const connection = serveStdio(() => myna.createServer(), { transport: serverSide });
const client = new Client(
  { name: 'my-agent', version: '1.0.0' },
  { versionNegotiation: { mode: 'auto' } },
);
await client.connect(clientSide);
console.log(client.getProtocolEra()); // modern

const report = await client.callTool({ name: 'doctor', arguments: {} });
console.log((report.structuredContent as { ok: boolean }).ok); // true

const sent = await client.callTool({
  name: 'send_text',
  arguments: { to: '15550001111', body: 'Hello from my agent' },
});
const { messageId } = sent.structuredContent as { messageId: string };
console.log(messageId, myna.graph?.accepted.length); // wamid.… 1

// Not on the allow list: refused before any request is made.
const refused = await client.callTool({
  name: 'send_text',
  arguments: { to: '15550002222', body: 'Hello' },
});
const detail = refused.content[1];
console.log(refused.isError, detail?.type === 'text' ? JSON.parse(detail.text).error.kind : '');
console.log(myna.graph?.accepted.length); // still 1

await client.close();
await connection.close();
await myna.close();
```

`resolveMynaMcpConfig({ env, argv })` is the CLI's configuration step, exported so an embedder can share its rules. It returns `{ command, options, transport, sources, warnings }`: `options` is ready for `createMynaMcpServer`, `transport` says whether to serve stdio or HTTP, and `sources` says for each setting whether it came from `env`, a `flag` or the `default`. The CLI passes `process.env` and `process.argv.slice(2)`.

<!-- example: resolve-config -->
```ts
import { createMynaMcpServer, resolveMynaMcpConfig } from '@mynakit/mcp';

const config = resolveMynaMcpConfig({
  env: { MYNA_MCP_DRY_RUN: '1', MYNA_MCP_ALLOWED_RECIPIENTS: '+1 (555) 000-1111' },
  argv: ['--toolsets', 'messages,account'],
});
console.log(config.command, config.transport.kind); // serve stdio
console.log(config.sources.dryRun, config.sources.toolsets); // env flag

const myna = await createMynaMcpServer(config.options);
console.log(myna.info.mode, myna.info.allowList); // dry_run { enabled: true, size: 1 }
console.log(myna.info.toolsets.join(',')); // messages,account
await myna.close();
```

The package also exports `TOOL_NAMES`, `TOOLSETS`, `RESOURCE_URIS` and `PROMPT_NAMES`, the public names of the server, which keep their order, and `MYNA_MCP_DEFAULTS`, its limits.

## Transports

### stdio

stdio is the default. Standard output carries MCP messages and nothing else: before the server starts, `console.log`, `console.info` and `console.debug` are redirected to standard error, so a stray log from any module cannot corrupt the stream. Logs go to standard error, and a start line says the package version, the mode, the phone-number id, the size of the allow list and the toolsets. When the input ends the server closes and the process exits 0. On SIGINT or SIGTERM it closes within 5 seconds and exits 0; if the shutdown takes longer it exits 1, and the process ends no more than 5 seconds after that even if something still holds it open. From code, `await myna.serveStdio()` does the same on the process's standard input and output.

### HTTP mode

`myna-mcp --http` serves the Streamable HTTP transport instead, for a client that connects to a running server. It answers on `http://127.0.0.1:8790/mcp` by default.

```bash
myna-mcp --dry-run --http --port 8790     # a dry run needs no token

read -rs MYNA_MCP_HTTP_TOKEN && export MYNA_MCP_HTTP_TOKEN   # at least 32 characters, read without echo
myna-mcp --http                                              # live: also needs WHATSAPP_TOKEN and the number's id
```

- **Loopback only.** `--host` is `127.0.0.1` (the default), `::1` or `localhost`. Anything else is a usage error, and `serveHttp()` throws `ValidationError`. There is no TLS, no CORS and no OAuth: no CORS headers are ever sent.
- **A bearer token.** Loopback binding and the `Host` and `Origin` checks stop remote hosts and web pages, but not other processes or users on the same machine, and a live server can send messages and delete templates. So `MYNA_MCP_HTTP_TOKEN` is required in live mode, where the server refuses to start without it, and optional in a dry run. It is compared in constant time, and clients send it as `Authorization: Bearer <token>`.
- **Checks in order.** Each request is checked before it reaches a tool: the path (404), the method, which must be POST (405, with `allow: POST`), `Host`, which must be the bound host or `localhost` with the port (403), `Origin`, which must be absent or a loopback origin with the port (403), the bearer token (401), and the body, at most 4 MiB (413).
- **Stateless.** Every request, from a client of either protocol era, gets a new SDK server from `createServer()` over the shared client, fake, simulator and limits, and is answered with JSON; no stream is opened. The send window and the concurrency limit belong to the process, so they are shared by every request.

<!-- example: http -->
```ts
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createMynaMcpServer } from '@mynakit/mcp';

const httpToken = process.env.MYNA_MCP_HTTP_TOKEN!; // at least 32 characters
const myna = await createMynaMcpServer({ dryRun: true, httpToken });
const endpoint = await myna.serveHttp({ port: 0 }); // 127.0.0.1 and a free port; the default is 8790

const client = new Client({ name: 'my-agent', version: '1.0.0' });
await client.connect(
  new StreamableHTTPClientTransport(new URL(endpoint.url), {
    requestInit: { headers: { authorization: `Bearer ${httpToken}` } },
  }),
);
const report = await client.callTool({ name: 'doctor', arguments: {} });
const { ok } = report.structuredContent as { ok: boolean };
console.log(endpoint.url.endsWith('/mcp'), ok); // true true

await client.close();
await endpoint.close();
await myna.close();
```

## Not yet

- More than one phone number or token per server, switching numbers, and hosting the server for several users.
- Remote HTTP: binding anything but loopback, TLS, CORS and MCP's OAuth authorisation flow.
- Tools that change the account beyond templates and media: business profile updates and pictures, number registration, the two-step verification PIN, display names and `subscribed_apps`.
- A raw Graph request tool, and a raw send of an arbitrary message. Flows and the other wire-only message types stay in the library.
- Flows, calls and commerce messages, and the Resumable Upload API: a template header sample needs a handle that the caller supplies.
- Campaign tools. `@mynakit/campaigns` is a separate package.
- Receiving real webhooks in the server, as an inbox or a "wait for the reply" tool. That needs a public endpoint; the server only sends simulated webhooks to your local one.
- Background work: a timer-driven status loop, MCP tasks and progress notifications.
- MCP features that are deprecated or not needed here: roots, sampling, logging, elicitation, completions, resource templates, resource subscriptions and list-changed notifications.
- Persisting anything across restarts: sent messages, loop cursors and the send window.
- Packaging for MCP registries or as a desktop extension bundle.
- Media id caching and re-upload.
- A local check of the 24-hour window before free-form sends. Meta answers 131047, and `diagnose_failed_send` explains it.
