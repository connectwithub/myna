# Myna

TypeScript toolkit for building on the WhatsApp Cloud API. Typed, tested, and honest about Meta's failure modes.

> Status: pre-release (0.x). APIs may change until the toolkit has carried a real application.

[API reference](https://connectwithub.github.io/myna/) (published with the first release) · [Architecture](docs/architecture.md) · [Decision records](docs/adr/README.md)

## Packages

| Package | What it does | Depends on |
|---|---|---|
| [`@mynakit/cloud-api`](packages/cloud-api) | Typed client: messages, templates, media, typed errors, retries; a fake Graph API for tests | `zod` |
| [`@mynakit/webhooks`](packages/webhooks) | Webhook router with signature checks and idempotent dispatch; local webhook simulator and CLI | `cloud-api` |
| [`@mynakit/campaigns`](packages/campaigns) | BullMQ campaign sender: rate limits, at most one accepted send per recipient, pause/resume/cancel | `cloud-api`, BullMQ; Redis at run time |
| [`@mynakit/mcp`](packages/mcp) | MCP server for one development number: send, template, media and simulator tools, an allow list and a dry run | `cloud-api`, `webhooks`, the MCP SDK |

Each package can be used alone. `cloud-api` is the base: it sends messages and manages templates and media. `webhooks` adds the receiving side, a router for Meta's webhooks plus a simulator that produces signed payloads, so handlers are tested without a Meta account. `campaigns` adds bulk sending of one template on BullMQ and Redis. `mcp` wraps the client and the simulator as tools for an MCP client such as an editor or a desktop assistant.

```
@mynakit/cloud-api          typed client, errors, fake Graph API for tests
├── @mynakit/webhooks       router and simulator, built on cloud-api
│   └── @mynakit/mcp        MCP server, built on cloud-api and webhooks
└── @mynakit/campaigns      bulk sends on BullMQ and Redis, built on cloud-api
```

## Requirements

- Node 22 or later. The packages are ESM only.
- TypeScript is optional. The packages ship their own type declarations and work from plain JavaScript.
- `@mynakit/campaigns` needs a Redis server in production. Its in-memory store, queue and rate limiter, used by the tests and the quickstart example, need none. Everything else needs only Node.

## Install

Pick the packages you need:

```bash
pnpm add @mynakit/cloud-api                                # the client
pnpm add @mynakit/webhooks @mynakit/cloud-api              # a webhook endpoint that replies
pnpm add @mynakit/campaigns @mynakit/cloud-api ioredis     # bulk sends; ioredis is a peer dependency
pnpm add -g @mynakit/mcp                                   # the myna-mcp command, for an MCP client to start
```

With npm, the same names work with `npm install`, for example `npm install @mynakit/cloud-api`. To embed the MCP server in your own program, add `@mynakit/mcp` without `-g`. Each package README has its own sixty-second example and the full guide.

## Sixty seconds

You need a Meta developer app with the WhatsApp product. It gives you a test number, that number's phone-number id and an access token, and it lets you add the recipient's number to the test number's recipient list. In a project with a `package.json` (`pnpm init` makes one), install the client:

```bash
pnpm add @mynakit/cloud-api
```

Put the credentials in a `.env` file, and keep it out of version control:

```bash
WHATSAPP_TOKEN=<access token>
WHATSAPP_PHONE_NUMBER_ID=<phone-number id, not the phone number>
```

Save this as `send.mts`, with your own number in `to` (digits only, with the country code):

```ts
import { CloudApiClient, RecipientError } from '@mynakit/cloud-api';

const wa = new CloudApiClient({
  accessToken: process.env.WHATSAPP_TOKEN!,
  phoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID!,
});

try {
  // hello_world is the sample template Meta gives every test number.
  const sent = await wa.messages.sendTemplate({
    to: '15551234567',
    name: 'hello_world',
    language: 'en_US',
  });
  console.log('accepted', sent.id);
} catch (error) {
  if (error instanceof RecipientError) console.log('cannot reach this user now:', error.code);
  else throw error;
}
```

Run it:

```bash
node --env-file=.env send.mts
```

Node 22.18 or later runs TypeScript files as they are; on an earlier 22.x release, run it with `npx tsx --env-file=.env send.mts` instead. A template is the only kind of message that may start a conversation. Free-form text (`sendText`) works once the person has written to you in the last 24 hours. A `200` from Meta means the message was accepted, not delivered: delivery, reads and failures arrive later as status webhooks, which is what `@mynakit/webhooks` is for.

## Examples

Each runs from the repository root after `pnpm install` and `pnpm build`, with no Meta account.

| Example | What it shows | Run |
|---|---|---|
| [`campaign-quickstart`](examples/campaign-quickstart/README.md) | A 40-recipient campaign against the fake Graph API, with no Redis | `pnpm --filter ./examples/campaign-quickstart start` |
| [`webhook-echo`](examples/webhook-echo/README.md) | A webhook endpoint that marks each inbound text read and echoes it back, fed by the simulator | `pnpm --filter ./examples/webhook-echo start` |
| [`mcp-dry-run`](examples/mcp-dry-run/README.md) | The MCP server in dry-run mode over stdio, driven by the MCP SDK's client | `pnpm --filter ./examples/mcp-dry-run start` |

## Why Myna

- **Every Meta error is classified.** One table maps Meta's codes to six categories (auth, rate limit, template, recipient, transient, permanent), each with a `retryable` flag. The code, subcode and trace id stay on the error.
- **Sends never duplicate by accident.** Meta has no idempotency key for messages, so Myna retries a send only when Meta explicitly rejected it.
- **Wire-format types.** Zod schemas use Meta's own field names, so Meta's reference docs apply as written. Unknown fields pass through.
- **Testable without a Meta account.** `@mynakit/cloud-api/testing` runs a fake Graph API over real HTTP, with injectable failures.

## Status

Myna is at 0.x and pre-release. Until the toolkit has carried a real application, a minor version may change the API: pin the minor version you build on and read the changelog before you upgrade. The four packages are versioned independently and released together: a release publishes every package that has a new version.

## Docs

- [API reference](https://connectwithub.github.io/myna/), generated from the source and published with the first release
- [Architecture](docs/architecture.md): how the packages fit, the data flow and the error model
- [Decision records](docs/adr/README.md): why things are the way they are
- [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Code of conduct](CODE_OF_CONDUCT.md)

## Licence

[MIT](LICENSE)
