# GitHub Actions Quota — Orca plugin

An [Orca](https://orca.dev) sidebar panel and status bar indicator showing how much of your included **GitHub Actions** compute and storage is left this billing month.

This is a community plugin. It is not made or endorsed by GitHub or Orca.

![Remaining Actions minutes, storage and the monthly summary](assets/screenshot-overview.png)

## What it shows

- Remaining included minutes (expressed as Linux-runner minutes), percentage used and days until the monthly reset.
- Included Actions storage.
- A monthly summary (gross, included discount, amount due), usage per runner type and a daily history.
- A personal account / organization switcher, when your GitHub session can see organization settings.
- A status bar item with the remaining minutes of the selected account.

## Requirements

- Orca 1.4.248 or later, desktop app, with plugins turned on (Settings → Plugins).
- A workspace open in Orca, and a GitHub sign-in in Orca's built-in browser. The panel offers a sign-in button if you are signed out.
- For an organization: the owner or billing manager role.
- GitHub's enhanced billing platform on the account.

No `gh` CLI and no access token is needed. The plugin has been used on macOS only. Linux and Windows are handled in the code but have not been tested on a real machine.

## Installation

```bash
orca plugin install hakimsjo/orca-github-actions-quota
```

The plugin runs code, so Orca first lists the access it asks for and prints an approval fingerprint. If you accept, run:

```bash
orca plugin install hakimsjo/orca-github-actions-quota --approve <fingerprint>
orca plugin open hakimsjo.github-actions-quota
```

On Linux the command is `orca-ide`.

## Access and data

**Access Orca asks you to approve:** a `trusted-worker`, which is a Node.js process running with your user account's access to your machine, and the `storage:own` capability.

**What the plugin does with it:**

- Runs the Orca CLI to list workspaces and browser tabs, and to open, read and close tabs in Orca's built-in browser.
- Runs a script in a `github.com` tab in that browser. It reuses an open GitHub tab, or opens a temporary one and closes it afterwards. The script reads, with your signed-in session:
  - your billing settings page (account login, display name, plan),
  - your organization settings page (organization names, for the switcher),
  - the billing page's discount and usage data for the selected account.
- Stores the latest result for each account, and your selected account, in the plugin's own storage on your machine.

It sends requests to `github.com` only. It has no analytics and it does not read, store or send passwords, cookies or tokens.

The billing data comes from the endpoints GitHub's own web pages use, not from a documented public API, so a change on GitHub's side can break the plugin.

## Development

```bash
orca plugin validate .
orca plugin test .
orca plugin check .
orca plugin dev load .

# Type check (orca plugin dev load writes the Orca types to .orca/)
npm install --no-save typescript@5 @types/node@22
npx tsc -p .
```

- `orca-plugin.json` — manifest
- `src/worker.ts` — reads billing data through Orca's browser and updates the status bar
- `src/parser.ts` — turns the billing data into a quota snapshot
- `src/panel.tsx` — panel UI
- `src/protocol.ts` — contract between panel and worker

## License

[MIT](LICENSE) © 2026 Hakim Sjöström
