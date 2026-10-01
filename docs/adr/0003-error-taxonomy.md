---
status: accepted
date: 2026-10-01
---

# Classify Meta errors into six categories with a retryable flag; never retry sends blindly

## Context and problem statement

Meta reports failures as numeric codes: more than fifty relevant to WhatsApp, some reused across HTTP statuses, some only meaningful with a subcode. The same codes arrive two ways: synchronously in an API error response, and asynchronously in the `errors` array of a `failed` status webhook. Callers need to decide one thing quickly: retry, fix something, or give up on this recipient. They also need the original code for anything finer.

Separately, the messages endpoint has no idempotency key. Retrying a send that may already have been accepted can deliver the message twice.

## Decision drivers

- One answer to "should I retry?" that every package agrees on
- Keep Meta's code, subcode, details and trace id for debugging and support
- Synchronous and webhook errors classified identically
- Never cause a duplicate message without the caller choosing to

## Considered options

1. Six categories, one code table, subclasses per category, a `retryable` flag
2. One error class with the raw code; callers switch on codes
3. Per-code error classes

## Decision outcome

Chosen: **option 1**.

| Category | Meaning | Retryable |
|---|---|---|
| `auth` | credentials or permissions | no |
| `rate_limit` | app, account, number or pair limits | yes, except long restrictions such as 131048 |
| `template` | template missing, paused, disabled, parameters do not fit | no |
| `recipient` | this recipient, this message, now: window closed, undeliverable, not allow-listed, marketing limit | no |
| `transient` | Meta-side trouble | yes |
| `permanent` | invalid request or account cannot send | no |

- **One table.** It maps codes to categories in `cloud-api`. `classifyMetaError()` is exported for webhook statuses, and the campaign sender layers *actions* (retry, fail recipient, halt run, pause for limit) on top of the categories, with per-code overrides.
- **Unknown codes.** They fall back to the HTTP status (401/403 → auth, 429 → rate limit, 5xx → transient), then Meta's `is_transient` hint, then `permanent`. Refusing to retry is the safe default.
- **`instanceof`.** Each category is a subclass of `MetaApiError` (`RateLimitError`, `RecipientError`, …), so `catch` blocks read naturally.
- **Sends are retried only on a Meta error response.** When Meta returns its own error object it rejected the request, so retrying cannot duplicate. A dropped connection, a timeout or a gateway error page without a Meta body is ambiguous: the send is not retried and surfaces with `deliveryUnknown: true`. Reads retry on all transient failures.
- **Backoff.** Exponential with full jitter, three attempts by default, `Retry-After` honoured when present and capped.

Option 2 pushes Meta's table into every application. Option 3 creates dozens of classes nobody can enumerate in a `catch`.

### Consequences

- Good: campaign retry logic and an inbox's failure badge agree, because both read the same table.
- Good: a code reclassification is a one-line change with a test.
- Bad: categories are a judgement call for a few codes. 131049, the per-user marketing limit, is `recipient`, not `rate_limit`, because retrying the same user soon does not help. Such calls are documented next to the code.
- Bad: callers who want automatic resend after a network failure must opt in and accept duplicates.

## More information

Codes come from Meta's public "Cloud API error codes" and "Graph API error handling" pages.
