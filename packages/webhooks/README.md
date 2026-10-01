# @mynakit/webhooks

WhatsApp Cloud API webhooks for TypeScript: a framework-free router that verifies Meta's signature over the raw bytes, splits every payload into typed events, drops redeliveries per event and dispatches to your handlers, plus a webhook simulator for tests and local development.

```bash
pnpm add @mynakit/webhooks
```

Requires Node 22 or later. ESM only. The only runtime dependency is `@mynakit/cloud-api`.
