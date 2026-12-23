---
description: Start the wingman voice page of this session (HTTPS on the LAN) and show its URL. Optional argument - a network to also serve the page on, such as tailnet
---

# /wingman:start

Call the `start` tool of the wingman MCP server. The page shows the title of this Claude Code session in the tab title and in its header, so the user can tell the tabs of different sessions apart. When the session title changes, also after `/rename`, the page changes it too.

If the user named a network after the command (`$ARGUMENTS`), give it as the `on` argument: `tailnet` (or `tailscale`) for the Tailscale address of this machine, the name of an interface, or an address. The page is then also served on that address, and the tool returns the URL for it. The default address keeps working. This also works when the page of this session already runs: the token stays the same. Without an argument, leave out `on`.

Also give the `terms` argument: the names of the plugins of this session and their slash commands, from the skill list of this session. For example: `wingman`, `/wingman:start`, `quiver`. The speech recognition then spells these words right when its backend uses a glossary. Leave out `terms` when you cannot read the skill list.

Show the URL that the tool returns to the user, as plain text. Under it, show the QR code that the tool returns, in a code block, exactly as the tool returns it: the user scans it with the camera of the phone. The URL holds the token, so show it only in this session. Also show every other note line of the result, for example the lines about the backends, a line about the server certificate, and a line about a changed `config.json`.

The first start on this machine also starts the wingman daemon. The daemon holds the HTTPS port for all sessions and starts the backends. If the tool reports an error about the daemon, show the error. It gives the path of `daemon.log`.

If the tool reports that wingman is not configured, tell the user to run `/wingman:init`.

Tell the user that messages from the page reach this session only when Claude Code was started with the channel flag. Without it, the page opens, but its messages do not come into the session. Give the command to start Claude Code again with the flag. After `@`, use the name of the marketplace that this install comes from (`claude plugin list` shows it). For the marketplace `caasi-dong3`, the command is:

```bash
claude --dangerously-load-development-channels plugin:wingman@caasi-dong3
```

You may not be able to see how this session was started, so do not say whether the flag is on.

Then follow the `wingman` skill. Until `/wingman:stop`, answer each message of the user from the page with the `reply` tool. Do not answer a notice of the page (`via="page"`). Also answer each message that the user types in the terminal with the `reply` tool.
