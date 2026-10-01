# Security policy

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub's **Report a vulnerability** button on the repository's Security tab. Do not open a public issue.

You will get an acknowledgement within three working days and a plan within ten. Fixes are released as patch versions and credited in the changelog unless you prefer otherwise.

## Supported versions

Until 1.0, only the latest minor release of each package receives security fixes.

## Scope notes

- Myna never logs access tokens or app secrets, and never attaches them to errors. A path that does is a vulnerability.
- Webhook signature verification must be constant-time and run over the raw request bytes. Weaknesses there are in scope.
- The fake Graph API and the webhook simulator are test tools. They bind to `127.0.0.1` and are not hardened for exposure to a network.
