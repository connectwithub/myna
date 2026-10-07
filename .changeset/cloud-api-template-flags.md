---
'@mynakit/cloud-api': patch
---

Template objects now type `disable_ios_autofill` and `is_primary_device_delivery_only`, the two boolean fields Meta returns on every template. The fake Graph API returns them too, as `false` unless a seeded template sets them.
