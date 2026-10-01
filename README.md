# Myna

TypeScript toolkit for building on the WhatsApp Cloud API. Typed, tested, and honest about Meta's failure modes.

> Status: pre-release (0.x). APIs may change until the toolkit has carried a real application.

| Package | What it does | Status |
|---|---|---|
| [`@mynakit/cloud-api`](packages/cloud-api) | Typed client: messages, templates, media, typed errors, retries; a fake Graph API for tests | in progress |
| [`@mynakit/webhooks`](packages/webhooks) | Webhook router with signature checks and idempotent dispatch; local webhook simulator and CLI | in progress |
| [`@mynakit/campaigns`](packages/campaigns) | BullMQ campaign sender: rate limits, at most one accepted send per recipient, pause/resume/cancel | in progress |
| [`@mynakit/mcp`](packages/mcp) | MCP server for one development number: send, template, media and simulator tools, an allow list and a dry run | in progress |

## Sixty seconds

```ts
import { CloudApiClient, RecipientError } from '@mynakit/cloud-api';

const wa = new CloudApiClient({
  accessToken: process.env.WHATSAPP_TOKEN!,
  phoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID!,
});

try {
  const sent = await wa.messages.sendText({ to: '15551234567', body: 'Your order has shipped.' });
  console.log('accepted', sent.id);
} catch (error) {
  if (error instanceof RecipientError) console.log('cannot reach this user now:', error.code);
  else throw error;
}
```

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

## Docs

- [Architecture](docs/architecture.md)
- [Decision records](docs/adr/README.md)
- [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Code of conduct](CODE_OF_CONDUCT.md)

## Licence

[MIT](LICENSE)
