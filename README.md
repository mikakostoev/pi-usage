# pi-usage (fork)

Usage limits, quota windows, and balance monitoring for [Pi coding agent](https://github.com/earendil-works/pi).

This repository is a fork of [`mtrojnar/pi-usage`](https://github.com/mtrojnar/pi-usage), which was forked from [`timm-u/pi-usage`](https://github.com/timm-u/pi-usage). It keeps the existing provider checks and adds focused support for **Vercel AI Gateway** and **OpenCode Go**, plus an on-demand `/limit` command.

## Fork highlights

- **Vercel AI Gateway support** via read-only `GET https://ai-gateway.vercel.sh/v1/credits` — no paid model probe, no token cost.
  - Shows Token Pass monthly allowance as a percentage used instead of misleading dollar values.
  - Shows the fixed 5-hour Token Pass window usage and reset time.
  - Shows regular AI Gateway credit balance in USD, separate from Token Pass.
- **OpenCode Go official usage endpoint** via `GET https://opencode.ai/inference/go/v1/usage` — uses the same Go API key, with no browser cookie required.
  - Shows `rolling` (5-hour), `weekly`, and `monthly` limits as percentages with reset times.
  - Keeps the dashboard quota fallback and model probe fallback for compatibility.
  - Adds the required `x-opencode-session` header to raw probe requests and updates the probe model list to current Go models (`deepseek-v4.1-flash` preferred).
- **On-demand `/limit` command** (alias `/limits`) showing Vercel AI Gateway and OpenCode Go limits in one compact, consistent text style. Quota windows use the same aligned `label: value` rows in `/limit`, `/usage`, startup, and widget reports.
- **Clean footer**: the extension no longer writes usage limits to the bottom status bar. Use `/limit` when you want to check limits.
- **OpenCode Zen entry removed** in this fork because the setup targets OpenCode Go only.

## Installation

### Install from GitHub as a Pi package

```bash
pi install git:github.com/mikakostoev/pi-usage
```

Replace an npm installation if needed:

```bash
pi remove npm:@mtrojnar/pi-usage
pi install git:github.com/mikakostoev/pi-usage
```

### Install from a local checkout

```bash
pi install ./pi-usage
```

Or add the local path to `~/.pi/agent/settings.json` under `packages`:

```json
{
  "packages": ["./pi-usage"]
}
```

### One-off run

```bash
pi -e ./pi-usage
```

## Commands

| Command | Description |
| --- | --- |
| `/limit` | Refresh and show **Vercel AI Gateway** and **OpenCode Go** limits in a compact unified report. |
| `/limits` | Alias for `/limit`. |
| `/usage` | Refresh and show the full report for all configured providers. |

Example `/limit` output:

```text
⚡ Limits
────────────────────────────────────────
Vercel AI Gateway
  token pass: 0% used resets in 26d
  5h window:  0% used (inactive)
  credit:     $5.00 · used $0.00
────────────────────────────────────────
OpenCode Go
  rolling:    1% used resets in 4.4h
  weekly:     0% used resets in 2.9d
  monthly:    0% used resets in 30.9d
```

## Display behavior

- **Bottom status bar**: limits are not displayed. The extension clears its `pi-usage` status entry.
- **Startup report**: a one-time report is shown when the persistent widget is disabled.
- **Persistent widget**: opt in with `~/.pi/agent/pi-usage.json`:

```json
{
  "showWidget": true
}
```

Project-local overrides are supported in `.pi/pi-usage.json` after the project is trusted.

Widget flags:

```bash
pi --usage-widget      # Force the persistent widget for this run
pi --no-usage-widget   # Disable the persistent widget for this run
```

## Provider setup

### Vercel AI Gateway

Configure a Vercel AI Gateway credential the same way Pi does (for example under `vercel-ai-gateway` in `~/.pi/agent/auth.json`).

The extension calls only the read-only credits endpoint:

```text
GET https://ai-gateway.vercel.sh/v1/credits
Authorization: Bearer <AI_GATEWAY_API_KEY>
```

The response contains two separate balances:

- `balance` / `total_used` — regular AI Gateway credits in USD.
- `token_pass` — Token Pass allowance:
  - `granted` / `remaining` are shown as `% used`.
  - `window.limit` / `window.used` are shown as `% used` for the 5-hour window.
  - `resets_at` timestamps are shown as reset countdowns.

Note: Token Pass is a monthly subscription allowance, not a spendable USD wallet. The API reports allowance in normalized units, while Vercel's dashboard displays percentages; this fork displays percentages to match the dashboard and avoid confusion.

### OpenCode Go

Store an API key under `opencode-go` in `~/.pi/agent/auth.json` (the same place Pi stores it), or set `OPENCODE_API_KEY`.

Limits are read from OpenCode's official endpoint without making a paid model request:

```text
GET https://opencode.ai/inference/go/v1/usage
Authorization: Bearer <OPENCODE_API_KEY>
```

If the usage endpoint is unavailable, the extension falls back to a minimal model probe. Probe requests include `x-opencode-session`. The optional legacy dashboard-quota configuration (`OPENCODE_GO_WORKSPACE_ID` / `OPENCODE_GO_AUTH_COOKIE`, or `opencode-quota/opencode-go.json`) is still supported when present.

### Other providers

The fork preserves upstream support for Codex, Anthropic Claude, GitHub Copilot, OpenRouter, DeepSeek, Moonshot, MiniMax, Kimi Coding, Z.AI, Qwen Token Plan, and Xiaomi Token Plan providers when configured.

## Configuration

Extension widget settings live in `~/.pi/agent/pi-usage.json` (or project `.pi/pi-usage.json`).

Common environment variables:

| Variable | Default | Description |
| --- | --- | --- |
| `PI_USAGE_REFRESH_MIN` | `30` | Network usage-check interval in minutes. |
| `PI_USAGE_UI_REFRESH_SEC` | `60` | Cached widget/footer re-render interval in seconds. |
| `PI_USAGE_EXPIRED_REFRESH_DEBOUNCE_SEC` | `300` | Minimum interval between automatic refreshes triggered by expired windows. |
| `PI_USAGE_PROACTIVE` | `true` | Run startup, periodic, and expired-window checks. Set `false` for passive headers plus manual commands only. |
| `PI_USAGE_CODEX_RESPONSE_REFRESH` | same as `PI_USAGE_PROACTIVE` | Refresh Codex usage endpoint while Codex responses transfer data. |
| `PI_USAGE_CODEX_RESPONSE_REFRESH_SEC` | `60` | Codex activity-window length. |
| `OPENCODE_GO_WORKSPACE_ID` | — | Optional legacy OpenCode Go dashboard workspace ID. |
| `OPENCODE_GO_AUTH_COOKIE` | — | Optional legacy OpenCode Go dashboard `auth` cookie. |
| `OPENCODE_GO_QUOTA_CONFIG` | — | Optional path to a JSON file with `workspaceId` and `authCookie`. |

## Security

- Credentials are resolved through Pi and remain bound to their provider origin; cross-origin reuse is rejected.
- The Vercel check is read-only and does not send paid generation requests.
- The OpenCode Go usage check uses the API key directly against `https://opencode.ai`.
- Never commit `auth.json`, browser cookies, API keys, or `opencode-go.json` quota configs. Keep any local credential config private (`chmod 600` on POSIX).

## Repository structure

```text
pi-usage/
├── index.ts                  # Pi extension entrypoint and commands
├── src/
│   ├── vercel-ai-gateway.ts  # Vercel AI Gateway credits / Token Pass check
│   ├── opencode-go.ts        # OpenCode Go usage endpoint, dashboard, and probe logic
│   ├── render.ts             # Reports, widget, and /limit formatting
│   ├── subscriptions.ts      # Subscription provider registry
│   └── ...                   # Shared auth, HTTP, provider, and formatting helpers
├── package.json
├── CHANGELOG.md
└── LICENSE
```

## Credits and license

Based on [`mtrojnar/pi-usage`](https://github.com/mtrojnar/pi-usage) by Michał Trojnara, originally forked from [`timm-u/pi-usage`](https://github.com/timm-u/pi-usage) by timm-u.

MIT License. See [LICENSE](./LICENSE).
