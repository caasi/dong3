---
description: Stop the wingman voice page of this session
---

# /wingman:stop

Call the `stop` tool of the wingman MCP server. Tell the user the result in one line. After the stop, the URL and the token of this session do not work. The next `/wingman:start` makes a new URL and a new token.

The pages of other sessions continue to work. If this session was the last one, the wingman daemon exits about 10 seconds later. When it exits, it stops the ASR and TTS backends.

If the user asks to stop the daemon at once, run this command. The data directory is `${CLAUDE_PLUGIN_DATA}`:

```bash
node ${CLAUDE_PLUGIN_ROOT}/bin/wingman-daemon stop ${CLAUDE_PLUGIN_DATA}
```

A session that still runs starts a new daemon at once.
