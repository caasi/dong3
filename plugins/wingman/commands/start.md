---
description: Start the wingman voice page of this session (HTTPS on the LAN) and show its URL. Optional argument - a name for the session
---

# /wingman:start

Call the `start` tool of the wingman MCP server. If the user gave a name after the command (`$ARGUMENTS`), give it as the `name` argument. Without a name, leave out `name`: the tool uses the name of the working directory. The name shows in the tab title and the header of the page, so the user can tell the tabs of different sessions apart.

Show the URL that the tool returns to the user, as plain text. The URL holds the token, so show it only in this session. Also show every other note line of the result, for example the lines about the backends, a line about the server certificate, and a line about a changed `config.json`.

The first start on this machine also starts the wingman daemon. The daemon holds the HTTPS port for all sessions and starts the backends. If the tool reports an error about the daemon, show the error. It gives the path of `daemon.log`.

If the tool reports that wingman is not configured, tell the user to run `/wingman:init`.

Tell the user that messages from the page reach this session only when Claude Code was started with the channel flag. Without it, the page opens, but its messages do not come into the session. Give the command to start Claude Code again with the flag. After `@`, use the name of the marketplace that this install comes from (`claude plugin list` shows it). For the marketplace `caasi-dong3`, the command is:

```bash
claude --dangerously-load-development-channels plugin:wingman@caasi-dong3
```

You may not be able to see how this session was started, so do not say whether the flag is on.

Then follow the `wingman` skill. Until `/wingman:stop`, answer each message from the page with the `reply` tool. Also answer each message that the user types in the terminal with the `reply` tool.
