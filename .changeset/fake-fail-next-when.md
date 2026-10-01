---
"@mynakit/cloud-api": minor
---

The fake Graph API's `failNext(failure, options)` can aim a failure: `when` receives each recorded request and decides whether the failure applies to it, so one recipient can fail among concurrent sends, and `times` fails that many matching requests. Without options it behaves as before.
