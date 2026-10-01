# Webhook echo

A webhook endpoint built with `@mynakit/webhooks` that answers every inbound text: it marks the message read, then replies with the same text through `@mynakit/cloud-api`, quoting the message it answers. It also follows the status of each reply with `nextStatus`, so a late `sent` never overwrites `read`. The endpoint itself is `src/echo.ts`.

## Without a Meta account

From the repository root, on Node 22.18 or later (the `.nvmrc` is newer), which runs TypeScript directly:

```bash
pnpm install
pnpm build
pnpm --filter ./examples/webhook-echo start
```

`src/start.ts` starts the fake Graph API and the endpoint on 127.0.0.1, delivers one signed inbound text with the webhook simulator, and waits for the reply. Then the simulator's status loop turns the reply into `sent`, `delivered` and `read` webhooks for the endpoint. The script prints the inbound text, the reply's message id and its final status, and exits 0 when the reply quoted the inbound message and ended `read`.

## With your development number

```bash
export WHATSAPP_TOKEN=…            # access token of the development number
export WHATSAPP_PHONE_NUMBER_ID=…  # the number to reply from
export MYNA_APP_SECRET=…           # App settings > Basic in the Meta App Dashboard
export MYNA_VERIFY_TOKEN=…         # any string; give Meta the same one
pnpm --filter ./examples/webhook-echo serve
```

`src/serve.ts` listens on `http://127.0.0.1:3000/webhook` (set `PORT` to change the port). It binds 127.0.0.1 only, so put your own tunnel in front of it and give Meta the tunnel's public URL as the callback URL, with your verify token. Without the four variables it lists them and exits 2. It never prints their values.

## Driving it from the MCP server

`@mynakit/mcp` delivers simulated webhooks to a local endpoint, so an agent can exercise this one without anyone typing on a phone. Start `serve` as above, and give the MCP server the endpoint's URL and the same app secret in the environment your MCP client starts it with (the command is `myna-mcp` once the package is installed, or `node packages/mcp/dist/cli.js` in this repository):

```bash
MYNA_MCP_WEBHOOK_URL=http://127.0.0.1:3000/webhook
MYNA_APP_SECRET=…               # the endpoint's app secret
MYNA_MCP_ALLOWED_RECIPIENTS=…   # your own number
MYNA_MCP_DRY_RUN=1
```

A `simulate_event` call with `message.text` then reaches the endpoint, signed, and the endpoint answers it. The simulated sender is the first number on `MYNA_MCP_ALLOWED_RECIPIENTS`, which is why your own number goes there: the endpoint replies through the number in its own environment, so the reply reaches your phone. In a dry run the MCP server's own sends stay in its fake Graph API.
