# MCP dry run

Starts the Myna MCP server (`@mynakit/mcp`) in dry-run mode and drives it the way an editor or an agent does: the MCP SDK's client starts `myna-mcp --dry-run` as a child process, talks to it over stdio, lists its tools and calls `doctor`, `send_text`, `list_templates` and `simulate_build`. The dry run answers every call from an in-process fake Graph API, so no Meta account is needed and nothing leaves the machine.

From the repository root, on Node 22.18 or later (the `.nvmrc` is newer), which runs TypeScript directly:

```bash
pnpm install
pnpm build
pnpm --filter ./examples/mcp-dry-run start
```

It prints the number of tools, one line per call with the server's own summary (each starts with `[dry run]`), the message id the fake gave the text, the template names, and the server's log from stderr: its start line and one line per call. It exits 1 if any call returns an error result.

The program is `src/start.ts`. Two things in it carry over to a client of your own:

- The server's `myna-mcp` command is linked only once the package is built, so the example runs the built `dist/cli.js` of `@mynakit/mcp` with node. An installed package gives you `myna-mcp` directly.
- The allow list (`MYNA_MCP_ALLOWED_RECIPIENTS`) holds the one number the example sends to. A send to any other number gets `recipient_not_allowed` and nothing is sent, in a dry run exactly as in live mode.

The package's README shows the client configuration for editors, and how to switch from the dry run to a development number.
