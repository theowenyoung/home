---
name: agent-chrome
description: Manage and recover the dedicated local Agent Chrome profile (127.0.0.1:9333) used by the agent-chrome MCP server. Use when agent-chrome MCP fails to connect, needs a restart, or when guiding the user to sign in manually.
---

# Agent Chrome Runbook

This machine runs a dedicated Google Chrome instance isolated from the user's primary Chrome profile:

- **CDP endpoint**: `http://127.0.0.1:9333` (avoids port `9222`, which may be occupied by Chrome's built-in remote debugging)
- **Persistent profile**: `~/.local/share/agent-chrome-profile` (cookies and sign-ins persist across restarts; never commit to Git)
- **Control CLI**: `~/.config/agent-chrome/bin/agent-chrome` (symlinked to `~/.local/bin/agent-chrome`)

## Recovery Procedure

When an `agent-chrome` MCP tool reports a connection refused / browser closed error:

1. Check status and start if needed:
   ```bash
   ~/.config/agent-chrome/bin/agent-chrome ensure
   ```
2. Verify CDP responds:
   ```bash
   ~/.config/agent-chrome/bin/agent-chrome status
   ```
3. Retry the `agent-chrome` MCP tool call.

## Sign-In / CAPTCHA Handoff (Remote Live View)

1. Leave the target login or verification page open in the Agent Chrome window (or pass its URL directly to `agent-chrome live <url>`).
2. Start the temporary token-protected CDP Live View server so the user can sign in from any Tailscale device (phone or laptop) without macOS Screen Sharing:
   - From an agent `run_command` tool, run in foreground mode as a daemon (`IsDaemon: true`, `WaitMsBeforeAsync: 3000`) so the process stays alive across turns until the user clicks **完成并关闭**:
     ```bash
     ~/.config/agent-chrome/bin/agent-chrome live --fg
     ```
     *(Optionally pass a URL to open in a new tab: `agent-chrome live --fg https://mp.weixin.qq.com`.)*
   - From an interactive terminal, `agent-chrome live` backgrounds itself automatically.
3. Send the printed Tailscale URL (`http://<tailscale-ip>:9334/?t=<one-time-token>`) to the user and tell them which site needs sign-in or verification.
4. Wait for the user to finish (they can click **完成并关闭** in the toolbar to shut down the live server immediately; it also auto-exits after 15 minutes of inactivity, or you can run `agent-chrome live-stop`), then continue using `agent-chrome` MCP tools on the same authenticated session.

## Session Check & Tab Hygiene

- Before modifying content in an already-open authenticated tab (especially `mp.weixin.qq.com` or admin dashboards), reload or visit the home URL first to confirm the session/token is still valid; never clear or paste into a stale/expired editor tab.
- Reuse existing tabs on the same site instead of opening duplicates, and call `close_page` on temporary tabs as soon as your task is done so unused tabs do not accumulate.

## Stopping or Re-registering

- Stop only the dedicated instance (does not touch the user's main Chrome):
  ```bash
  ~/.config/agent-chrome/bin/agent-chrome stop
  ```
- Re-run machine setup (LaunchAgent + `~/.gemini/config/plugins.json`):
  ```bash
  ~/.config/agent-chrome/setup.sh
  ```
