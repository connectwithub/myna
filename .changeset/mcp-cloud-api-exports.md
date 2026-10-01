---
"@mynakit/cloud-api": minor
---

Three additions for tools built on the client:

- `META_ERROR_CODES` lists every Meta error code Myna's table names, in ascending order, each with the category and the retry advice `classifyMetaError` gives it (`MetaErrorCodeInfo`). It is built from the classifier's own table, so a list of known codes can no longer drift from the classification.
- `CreateTemplateRequestSchema` and `EditTemplateRequestSchema`, the wire-format schemas `templates.create` and `templates.edit` validate with, are exported unchanged, so a caller can validate or describe a template body without declaring it again.
