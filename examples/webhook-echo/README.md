# Webhook echo

A webhook endpoint built with `@mynakit/webhooks` that answers every inbound text: it marks the message read, then replies with the same text through `@mynakit/cloud-api`, quoting the message it answers. It also follows the status of each reply with `nextStatus`, so a late `sent` never overwrites `read`. The endpoint itself is `src/echo.ts`.

## Who it answers

A user with a WhatsApp username may share no phone number with a business, and Meta then names them only by a business-scoped user id. The endpoint does not need to care which it got: it addresses each reply with `sendTargetOf(event.user)` and logs the sender as `event.user.key`.

```ts
router.on('message.text', async (event) => {
  if (event.user === undefined) return;
  await client.messages.sendText({
    ...sendTargetOf(event.user), // { to } with a phone number, else { recipient }
    body: `You said: ${event.text}`,
    replyTo: event.messageId,
  });
});
```

`sendTargetOf` uses the phone number whenever Meta sent it, so a user who has one is answered by that number, and falls back to the business-scoped user id (`recipient`) for a user who has none. The key is the business-scoped user id when Meta sent one and the phone number otherwise; it is the id to store a user under, whichever way they are answered.

## Without a Meta account

From the repository root, on Node 22.18 or later (the `.nvmrc` is newer), which runs TypeScript directly:

```bash
pnpm install
pnpm build
pnpm --filter ./examples/webhook-echo start
```

`src/start.ts` starts the fake Graph API and the endpoint on 127.0.0.1, delivers one signed inbound text with the webhook simulator, and waits for the reply. The simulated sender has a phone number and a business-scoped user id, as most senders do, so the reply goes to the number. Then the simulator's status loop turns the reply into `sent`, `delivered` and `read` webhooks for the endpoint. The script prints the inbound text, the reply's message id and its final status, and exits 0 when the reply quoted the inbound message and ended `read`.

## With your development number

```bash
export WHATSAPP_TOKEN=…            # access token of the development number
export WHATSAPP_PHONE_NUMBER_ID=…  # the number to reply from
export MYNA_APP_SECRET=…           # App settings > Basic in the Meta App Dashboard
export WHATSAPP_VERIFY_TOKEN=…     # any string; give Meta the same one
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

A `simulate_event` call with `message.text` then reaches the endpoint, signed, and the endpoint answers it. The simulated sender is the first number on `MYNA_MCP_ALLOWED_RECIPIENTS`, which is why your own number goes there: the simulated message carries that number, so the endpoint answers it by number and the reply reaches your phone. With `from` set to `null` the simulated sender has only a business-scoped user id, and the endpoint answers with `recipient`. Meta delivers that only to a real user's id: the simulator's sample id reaches no one on a live number. In a dry run the MCP server's own sends stay in its fake Graph API.
