# @mynakit/campaigns

Send one approved WhatsApp template to a large audience from any number of application instances: per-recipient jobs on BullMQ and Redis, at most one accepted message per recipient per run, retries driven by Meta's error codes, shared rate limits, pause, resume and cancel, and progress fed by status webhooks.

```bash
pnpm add @mynakit/campaigns @mynakit/cloud-api ioredis
```

Requires Node 22 or later. ESM only. Runtime dependencies: `@mynakit/cloud-api`, `bullmq` and `zod`; `ioredis` is a peer dependency.

This package is under construction and not published yet.

## License

MIT
