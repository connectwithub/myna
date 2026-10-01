# @mynakit/cloud-api

Typed client for the WhatsApp Cloud API. Zod schemas in Meta's wire format, a typed error for every Meta error code, and retries that never duplicate a message.

```bash
pnpm add @mynakit/cloud-api
```

Requires Node 22 or later. ESM only.

## Sixty seconds

```ts
import { CloudApiClient, MetaApiError, NetworkError } from '@mynakit/cloud-api';

const wa = new CloudApiClient({
  accessToken: process.env.WHATSAPP_TOKEN!,         // system-user token recommended
  phoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID!, // the phone-number id, not the number
});

try {
  const sent = await wa.messages.sendText({ to: '15551234567', body: 'Hello from Myna' });
  console.log(sent.id); // wamid.… — status webhooks for this message carry the same id
} catch (error) {
  if (error instanceof MetaApiError) {
    console.error(error.category, error.code, error.details, error.fbtraceId);
  } else if (error instanceof NetworkError && error.deliveryUnknown) {
    // The connection dropped mid-send. Meta may have delivered it; Myna will not resend.
  } else {
    throw error;
  }
}
```

A `200` from Meta means the message was **accepted**, not delivered. Delivery, reads and failures arrive later as status webhooks. A free-form text outside the 24-hour customer service window is accepted and then fails with code 131047.

## Errors

| Class | Typical codes | `retryable` |
|---|---|---|
| `AuthError` | 190, 10, 0 | no |
| `RateLimitError` | 130429, 131056, 80007, 4 | yes (131048 no) |
| `TemplateError` | 132000, 132001, 132015, 132016 | no |
| `RecipientError` | 131047, 131026, 131030, 131049, 131050 | no |
| `TransientError` | 131000, 131016, 133004, HTTP 5xx | yes |
| `PermanentError` | 100, 33, 131008, 131042, 133010 | no |
| `NetworkError` | connection failed, timed out, or a gateway answered without a Meta error body; `deliveryUnknown` is set for sends | only for reads |
| `ValidationError` | input rejected before sending | no |

`classifyMetaError({ code })` gives the same answer for the `errors` array of a `failed` status webhook.

## Options

| Option | Default | |
|---|---|---|
| `accessToken` | required | never logged or attached to errors |
| `phoneNumberId` | required | |
| `businessAccountId` | none | the WhatsApp Business Account id; needed only for template management |
| `apiVersion` | `DEFAULT_GRAPH_API_VERSION` | e.g. `"v25.0"` |
| `retry` | `{ maxAttempts: 3, baseDelayMs: 500, maxDelayMs: 30000 }` | `false` disables |
| `timeoutMs` | `30000` | per attempt |
| `fetch` | global `fetch` | inject for proxies or instrumentation |
| `baseUrl` | `https://graph.facebook.com` | point at the fake in tests |
| `trustedHosts` | none; `DEFAULT_TRUSTED_HOSTS` always apply | extra hostname suffixes (`example.org` also matches `cdn.example.org`) that media downloads may send the token to, over https only (an `http` `baseUrl` host excepted); `DEFAULT_TRUSTED_HOSTS` lists Meta's media hosts and the `baseUrl` host is always trusted |

## Testing your code without Meta

```ts
import { CloudApiClient } from '@mynakit/cloud-api';
import { startFakeGraphApi } from '@mynakit/cloud-api/testing';

const graph = await startFakeGraphApi({ allowedRecipients: ['15550001111'] });
const wa = new CloudApiClient({
  accessToken: graph.accessToken,
  phoneNumberId: graph.phoneNumberId,
  baseUrl: graph.baseUrl,
});

graph.failNext({ kind: 'meta-error', status: 400, code: 130429 }); // throughput limit, then success
await wa.messages.sendText({ to: '15550001111', body: 'hi' });
console.log(graph.accepted.length); // 1
await graph.close();
```

The fake owns one phone number (`100000000000001`) and one business account (`200000000000001`) unless you pass `phoneNumberId` or `businessAccountId`, and answers anything else with Meta's error 100/33. `graph.requests` logs every call with its path, query and body (multipart uploads as `FormData`), and `graph.reset()` clears everything between tests.

## Not yet

Templates, media, interactive and other message types, and business profile and phone-number reads are on the roadmap for 0.1. `messages.send()` takes Meta's wire format, so a flow can be sent that way once interactive messages land; a dedicated Flows helper is planned later.
