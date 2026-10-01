# Campaign quickstart

Sends one template to 40 recipients with `@mynakit/campaigns`, start to finish, with no Meta account and no Redis. The fake Graph API stands in for Meta, and the memory store, queue and token bucket stand in for Redis. Three sends go wrong on purpose (one refused, one retried, one that loses its connection), delivery and read statuses are applied the way webhooks would, and the run ends with a table of counters, what the `settle` hook charged and released, and how long it took. The number's throughput is set to 20 messages per second, so the run takes about two seconds: that is the rate limit at work.

From the repository root, on Node 22.18 or later (the `.nvmrc` is newer), which runs TypeScript directly:

```bash
pnpm install
pnpm build
pnpm --filter ./examples/campaign-quickstart start
```

The program is `src/main.ts`. The package's README explains what each part does.
