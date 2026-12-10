# Agent Chrome Browser Routing

On this machine, a dedicated Chrome profile (`~/.local/share/agent-chrome-profile`) is exposed on `127.0.0.1:9333` via the `agent-chrome` plugin's `browser` MCP server (`agent-chrome_browser`) so browser automation never triggers Chrome's blocking "Allow remote debugging?" dialog during Remote Control sessions.

- For live web page tasks (navigating interactive or authenticated sites, clicking, filling forms, taking visual screenshots, inspecting console/network), **use the `agent-chrome` MCP browser tools directly** instead of invoking the `/browser` subagent.
- If the MCP browser tools fail to connect to `127.0.0.1:9333`, load the `agent-chrome` skill to restart/ensure the dedicated Chrome instance and retry.
- Never attempt to bypass CAPTCHAs, MFA, or login screens; start `~/.config/agent-chrome/bin/agent-chrome live --fg` (with `IsDaemon: true` so it stays alive across turns, leaving the target page open in Agent Chrome) and send the returned one-time Tailscale Live View URL to the user so they can sign in remotely without Screen Sharing, then continue once they confirm.
- **Verify login state before editing**: Authenticated web apps (e.g., WeChat MP `mp.weixin.qq.com`, admin panels) expire tokens frequently. Always reload the page or check the live session first before clearing or editing forms/editors in an existing tab; if the session has expired, stop immediately, start `agent-chrome live`, and ask the user to sign in again.
- **Keep tabs clean**: Reuse an existing tab for the same site when possible, and close temporary/one-off tabs you opened (`close_page`) as soon as you finish using them — leave open only tabs the user actively needs for review, sign-in, or ongoing work.
