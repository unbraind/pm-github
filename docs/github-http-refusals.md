# GitHub HTTP refusals

A GitHub HTTP response that ends a command carries the stable code
`github_api_http_<status>` and a recovery hint. On pm hosts that render
structured error details, JSON stderr includes `details` with the numeric
HTTP status, request method and URL path. The host's TOON mode shows the code
and request information in its text diagnostic on stderr. Response bodies,
headers, URL origins and query strings are excluded from the provider diagnostic.

These refusals exit 1. Import still uses exit 3 when its initial REST issue
fetch returns 404, and `github validate` uses exit 3 when the repository is
inaccessible. A selected issue missing during an import preview appears in
`missingIssues`. If apply is bound to an earlier preview, that same missing
issue invalidates the snapshot.

Rate-limit 403s, HTTP 429s and 5xx responses continue through the existing
bounded retries. Per-item errors in batch commands such as `github sync`
continue to be reported with the batch result. Webhook reconciliation retains
pending deliveries when a provider refusal interrupts the read.
