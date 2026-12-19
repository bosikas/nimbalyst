# Browser host

Nimbalyst Desktop serves opt-in browser workspaces while the host app is running. Connect from another computer through an SSH tunnel to read transcripts, send prompts, interrupt turns, and answer tool permissions in the host's selected theme. On a PC the top bar opens Sessions and the available Desk, Backlog, Scout and PR Review views. Press Ctrl+K or Command+K to search by view or session title. With Backlog enabled, workspace search also sends the query to its panel search. Choose a result to open the existing issue sheet without changing the list filters. Back and Forward revisit tickets and their unsent drafts during this connection. Older Backlog versions show a read-only preview with **Open Backlog** instead. Use the arrow keys to select a result and Enter to open it. Escape dismisses the results. Tools opens other extension panels, Automations, installed extensions and the configured workspace PDF when available. Extension panels use their installed UI bundles, host-stored preferences, and their own backend tools. Supported session and worktree controls and catalog-authorized reads of sessions, worktrees, and tracker items are scoped to the connected workspace. Other desktop APIs may be unavailable in the browser.

Create a private configuration file on the Linux PC. Generate the access token with `openssl rand -hex 32` and set the file mode to `600`.

During a PC connection, browser Back and Forward revisit extension panels, sessions and file previews. The list toggle hides Sessions history without clearing its filters. The footer shows connection status and running sessions. With Desk enabled, Scout shows the number of open proposals. The footer displays the scheduler state and reported daily run and coding token budgets. Select the AWM status to open Desk. **Pause all** stops new work from starting and allows running work to finish. **Resume** permits new work. Both actions ask for confirmation, check the displayed AWM configuration again, and send the request to the owning extension. Stale data disables these controls. Select the profile icon to disconnect.

In PC Sessions, **Nimbalyst Development** opens a draft with the bundled development instructions selected. **Start session** creates a conversation that skips workspace defaults for that session only. Choose **Standard** for workspace instructions, or **Session options → New session with options…** for a project Markdown file, summaries and auto-archive. Custom files must resolve inside the workspace. Standard, Nimbalyst Development and Custom keep separate prompts, images and settings during the connection. Cancel or select another session to set a draft aside. Reopen the draft by choosing its profile. Custom appears once you configure session options. Starting a session clears only that profile’s draft.

Select the model in the composer to change models, effort, mode or thinking inline. The choices depend on the enabled host models and provider. During a turn you can adjust reasoning and mode for the next prompt. Switching models becomes available when the turn ends because switching closes the active provider. **Automatic** thinking uses the host default.

The browser Sessions tab uses the desktop session history, workstream header, and session tabs. Open a tab in a workstream or use its **+** button to create a child session on the host. The Linux host also handles supported session commands such as renaming, tagging, pinning, and archiving sessions. The browser refreshes session data automatically while the tab is visible.

Browser extension panels receive workspace folder and Git status updates from the connected host. Extensions with AI permission can embed the same browser agent session panel used by Sessions.

```json
{
  "workspacePath": "/home/you/projects/example",
  "pdfPath": "docs/example.pdf",
  "fileLinkPaths": ["/home/you/projects/example/outputs"],
  "token": "<64 lowercase hexadecimal characters>",
  "port": 17864
}
```

Use the workspace path as shown in Nimbalyst. The optional PDF path is relative to the workspace and the file limit is 32 MB. The port defaults to 17864.

Set the optional `fileLinkPaths` array to share specific absolute files or directories with this browser workspace. Transcript and extension file links preview raster images and text files up to 2 MB. HTML and SVG are shown as source. Shared files up to 32 MB can be downloaded. Paths are checked against the shared files and directories after following symlinks. Each workspace has its own list.

To serve more than one workspace from the same desktop app, make the configuration a JSON array of these objects. Assign distinct ports and forward each port through SSH. Open the workspaces in separate desktop windows so their extension backends can run. On the client, open each forwarded address in its own tab or window.

Set `"auth": "loopback"` in place of `"token"` for a workspace that should open automatically through its forwarded address. This mode trusts local users on the host and anyone who can reach the forwarded loopback port. Workspaces that use `"token"` each need their own value.

Launch a built Nimbalyst desktop app that includes this change with the configuration file path.

```sh
NIMBALYST_BROWSER_HOST_CONFIG="$HOME/.config/nimbalyst-browser-host.json" nimbalyst
```

On your computer, forward the port and open `http://127.0.0.1:17864/` in a browser. Enter the token from the host configuration.

```sh
ssh -N -L 17864:127.0.0.1:17864 you@linux-pc
```

The browser keeps the token in memory until you disconnect or close the page.

## Phone layout

Below 600 pixels, use the bottom tabs to switch between Desk, Sessions and Backlog. Desk opens first when the AWM panel is available. If either extension is missing or disabled, its tab stays hidden. Sessions works on its own.

Sessions lists pending questions and permissions first, then running sessions, then recent conversations by day. Search by title or use the compose button to start a session. Tap a row to open the full conversation and use the back button to return. You can answer a single permission request from the list when it has a command and no warnings or destructive flag. Open chat for other requests. Approvals apply once.

Desk shows decisions first, then running work. Open a run for progress, its session or a question. Backlog hands a ticket to AWM for confirmation. Install updated AWM and Backlog extensions to use these layouts.

## Install on Android over private HTTPS

In Nimbalyst on Linux, open **Settings → Account → Mobile App → Android workspace**. The project name identifies the workspace that the phone controls. Anyone with the token and network access can operate it. Restrict tailnet access to your devices.

1. Choose **Sign in to Tailscale** and finish authentication in your browser. Sign in to the same network on your phone.
2. Choose **Turn on phone access** and accept the operating system prompt if requested. Tailscale needs MagicDNS, HTTPS and a free private HTTPS port 443. Nimbalyst leaves conflicting routes alone.
3. For automatic sign-in, choose **Trust** next to your connected Android phone. Only phones on the desktop owner's Tailscale account are eligible. Anyone using the selected phone can operate the workspace. Other devices still need the token.
4. Scan the address QR code with Android Chrome and use **Install app**. The QR contains only the address. Each automatic request checks the selected device and owner with the local Tailscale service. If verification is unavailable, choose **Show token** on the desktop to sign in manually.
5. Choose **Require token again** to remove automatic sign-in. **Turn off access** also rotates the token and ends access for all phones. Neither action requires restarting Nimbalyst.

For a new Linux installation, provision one separate browser host entry with `"managePhone": true`, a unique port such as 17866, the absolute workspace path and a unique 32-byte hex token. The settings panel manages its `phoneOrigin` and rotates its token. Keep the config file private and writable. Automatic loopback entries cannot be managed or shared this way. For an existing host config, the optional provisioning command creates a new file without changing the original.

```sh
node scripts/prepare-phone.mjs "$HOME/.config/nimbalyst-browser-host.json" /absolute/workspace "$HOME/.config/nimbalyst-phone.json"
```

Set `NIMBALYST_BROWSER_HOST_CONFIG` to that file on the initial desktop launch.

The Sessions bell opts this browser into Web Push. The desktop checks for increases in Desk attention counts and new pending session IDs every 30 seconds. A generic message goes through Google’s push service. It contains no ticket, transcript or workspace details. The worker stores no workspace data. Tap the bell again to unsubscribe. The host keeps private VAPID keys and subscriptions beside the config in a mode-600 file ending in `.17866.push`. Changing the token, workspace or origin resets subscriptions. Re-enable notifications after rotation.

## Schedule automations

Keep the configured workspace open in Nimbalyst on Linux with the Automations extension enabled. In the browser, open **Automations** from the left rail to view schedules and create daily, weekly, or interval runs. Daily and weekly times use the Linux host's time zone. The existing extension stores schedules in the workspace and runs them while the host app is open, including when the browser is disconnected.
