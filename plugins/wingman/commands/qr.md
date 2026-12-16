---
description: Show the URL of the wingman voice page of this session again, with a QR code. Optional argument - light (for a light background such as the Claude app) or image (a PNG to send)
---

# /wingman:qr

Call the `qr` tool of the wingman MCP server. Choose `form` from the argument (`$ARGUMENTS`) and from what the user said:

- No argument, or `terminal`: leave out `form`. The code is for a terminal with a dark background.
- `light`, or the user mentions the Claude app: `form` `"light"`. The code is for a light background.
- `image`, or the user mentions Remote Control: `form` `"image"`. Remote Control shows the session in the Claude app, so when the user mentions both, use `"image"`. The tool writes a PNG file and gives its path. Send the file to the user with your tool for files, if you have one. If you have none, give the user the path.

Show the URL that the tool returns to the user, as plain text. For a text form, show the QR code under it, in a code block, exactly as the tool returns it. The URL holds the token, so show it only in this session.

If the tool reports that wingman is not running, tell the user to run `/wingman:start`.
