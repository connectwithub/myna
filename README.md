# Myna

TypeScript toolkit for building on the WhatsApp Cloud API. Typed, tested, and honest about Meta's failure modes.

> Status: pre-release (0.x). APIs may change until the toolkit has carried a real application.

| Package | What it does | Status |
|---|---|---|
| [`@mynakit/cloud-api`](packages/cloud-api) | Typed client: messages, templates, media, typed errors, retries | in progress |
| `@mynakit/webhooks` | Webhook router with signature checks and idempotent dispatch; local webhook simulator | planned |
| `@mynakit/campaigns` | BullMQ campaign sender: rate limits, idempotent sends, pause/resume/cancel | planned |
| `@mynakit/mcp` | MCP server exposing the client and simulator to agents and editors | planned |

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
