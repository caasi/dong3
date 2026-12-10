---
description: Apply a change of the wingman configuration while wingman runs. Optional argument - the change in plain words, such as "use another voice" or "speak Japanese"
---

# /wingman:reload

The `reload` tool of the wingman MCP server applies a change of `${CLAUDE_PLUGIN_DATA}/config.json` while the sessions run. Each session keeps its token. It also keeps its URL, unless `host` or `port` changed. Only a backend whose `command` changed starts again.

## Without an argument

The user already changed `config.json`, for example with their own tool. Do these steps:

1. Call `reload` without `apply`. This is a check: it changes nothing. It lists the changes, what restarts, and what the running TTS backend can do.
2. If the result says that `config.json` is not valid, tell the user the problem. Stop: an apply refuses the file.
3. If the result says `No change` or `Nothing restarts`, call `reload` with `apply: true` at once. Do not ask the user. An apply with no change also starts a backend that did not start before.
4. If a backend restarts, or the result says `Full restart`, tell the user what restarts and what stops while it restarts. Then ask for a yes. A backend can take a minute to load its model.
5. After the yes, call `reload` with `apply: true`.
6. Show the result to the user. After a full restart, show the URL as plain text. The URL holds the token: show it only in this session. If the result says that the daemon did not come back, give the user the path of its log.

## With an argument (`$ARGUMENTS`)

The user describes the change. Do these steps:

1. Call `reload` without `apply`. Read what the running TTS backend can do: its voices and its languages.
2. If the change is within that list, edit `config.json` for the change. Change only the keys that the change needs:
   - A language: set `language`.
   - A voice, only with `tts.api` `"openai"`: set `tts.ref_wav`, or the voice in `tts.request`. `tts.gain_db` belongs to one recording: if the user gives the gain of the new recording, set it. Otherwise remove `tts.gain_db`, and tell the user.
3. If the change is not within that list, do not edit `config.json`. That change is outside the plugin. Tell the user. Examples:
   - A language that no listed voice has.
   - Another voice of a backend of the TTS contract (`/say`): its command sets the voice.
   - Another TTS engine.
   - The result gives no languages: the backend does not list them, and `tts.languages` is not set.

   If the user has their own tool to change the TTS configuration, the user's own instructions name it. After that tool changed `config.json`, continue with the steps "Without an argument".
4. After the edit of step 2, do the steps "Without an argument".

## Notes

- A reload in one session changes the backends of every session on this machine. The other sessions are not told. The agent of another session continues to write `speech` in the language that its `start` gave.
- A change of `host`, `port` or `tls` restarts the daemon and all backends. The page of each session stops while the daemon restarts. After a change of `host` or `port`, a page does not move to the new URL by itself. Each session writes its new URL to `${CLAUDE_PLUGIN_DATA}/sessions/<id>.url`.
- With `tts.api` `"openai"`, a new `tts.ref_wav`, a new `tts.gain_db` or a new voice in `tts.request` restarts nothing: each session makes a new speech client. A new recording at the same path is not read again: give it a new file name.
- If the change is another TTS engine, give it its own port. With the same port, the new backend can fail to bind for about 60 seconds (see "The port of a TTS backend" in `skills/wingman/references/backends.md`).
