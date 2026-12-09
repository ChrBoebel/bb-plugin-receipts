# Receipts

See which coding threads use the most tokens across your [bb](https://github.com/get-bb/bb) machines.
Receipts supports Claude Code, Codex, Hermes Agent, OpenCode, Pi and optional Cursor.

Requires bb `>= 0.51.0`.

[![Receipts dashboard with sample data. Play the 20-second demo.](./screenshots/machines.png)](https://github.com/ChrBoebel/bb-plugin-receipts/releases/download/v0.1.4/receipts-demo.mp4)

[Watch the 20-second demo](https://github.com/ChrBoebel/bb-plugin-receipts/releases/download/v0.1.4/receipts-demo.mp4) · [See the thread view](./screenshots/threads.png)

## Install

Find **Receipts** under **Extensions** in bb and install it from the Community marketplace.

Or install from GitHub:

```bash
bb plugin install https://github.com/ChrBoebel/bb-plugin-receipts
```

That tracks `main`. Pin a branch, tag, or commit with:

```bash
bb plugin install git:https://github.com/ChrBoebel/bb-plugin-receipts.git@main
```

From a local checkout:

```bash
bb plugin install .
```

Open **Usage** in the bb sidebar, or run:

```bash
bb receipts show [--days 7|30|90] [--force]
```

## Features

- Usage panel with presets, custom dates, previous-period comparison and CSV export
- Select a day in the chart or table to see models and projects for that day
- Open a project to see usage by thread. Unmatched provider sessions remain visible.
- Filter by machine or see usage from all connected enrolled machines
- Open **Weekly recap** to compare the last two completed weeks and see your three busiest linked threads
- Project rows map to bb projects when possible; personal `env_*` workspaces
  link to their thread; `~/Documents/Codex/*` chats merge into **Unassociated
  Codex chats**; unmatched folders stay as their own rows
- Durable transcript checkpoints let growing logs resume at the last complete line
- 7 / 30 / 90 day switches slice a warm 90-day base (no re-scan)
- Cursor dashboard results are reused for 15 minutes and are invalidated when
  the auth database path changes

## Data sources

Usage is read locally on the BB server and on connected enrolled machines.
Enrolled machines send usage totals, not transcript contents. Cursor is queried
once from the BB server. Offline machines appear in Sources.

| Provider     | Source                                                    | Cost                             |
| ------------ | --------------------------------------------------------- | -------------------------------- |
| Claude Code  | `~/.claude/projects/**/*.jsonl` (and `CLAUDE_CONFIG_DIR`) | Transcript `costUSD` or rates    |
| Codex        | `~/.codex/sessions/**/*.jsonl` (or `CODEX_HOME`)          | LiteLLM model rates              |
| Hermes Agent | `~/.hermes/state.db` (or `HERMES_STATE_DB`)               | `actual_cost_usd`, else estimate |
| OpenCode     | `~/.local/share/opencode/opencode.db` (or `OPENCODE_DATABASE_PATH`) | OpenCode-recorded cost |
| Pi           | `~/.bb/pi-bridge-sessions`, `~/.pi/agent/sessions`        | `message.usage.cost.total`       |
| Cursor       | Cursor dashboard API using local desktop auth             | Cursor-reported cents            |

The two SQLite sources are opened read-only through `node:sqlite`, with a short
busy timeout so a running agent is never blocked. A missing database is normal
"no data", not an error. OpenCode's default path also honours `XDG_DATA_HOME`.

### Hermes project attribution

Hermes fills `sessions.cwd` only for CLI runs. Sessions that bb launches are
ACP sessions, which leave that column null and record the working directory
inside `model_config` instead; subagents record neither and inherit it from the
session that delegated to them. Receipts resolves the directory in that order —
column, then `model_config`, then by walking `parent_session_id` — so ACP
sessions and their subagents land on the right project instead of in
**Unknown**.

### OpenCode cost

OpenCode usage follows message dates. Any remaining session totals are dated to the session start. Hermes provides session totals, which Receipts dates to session start.

OpenCode records the cost itself and Receipts takes that number as-is. A `0` is
meaningful: OpenCode's free and subscription-included models genuinely cost
nothing, and re-pricing them at API rates would invent spend that was never
billed. Sessions on those models therefore show real token counts against
`$0.00`.

### Cursor

Cursor support is opt-in under bb Settings → Plugins → Receipts. It reads the
Cursor desktop `state.vscdb` database in read-only mode and derives a
short-lived dashboard cookie in memory; the access token is not persisted by
this plugin. Cursor usage is account-level, so it cannot be attributed to
individual projects or sessions. The dashboard API is an undocumented web
endpoint and may change independently of the plugin.

## On-disk cache

All durable state lives under `~/.bb/plugins/receipts/`:

| File               | Purpose                                                          |
| ------------------ | ---------------------------------------------------------------- |
| `scan-cache.json`  | Per-transcript parse cache (records keyed by path + size + mtime) |
| `base-cache.json`  | Aggregated 90-day buckets/sessions for instant window slices      |
| `model-rates.json` | Cached LiteLLM pricing table                                      |

Refresh checks for updates. **Sources → Rebuild cache** or `--force` rebuilds from the original data.

## Develop

```bash
npm install
bb plugin install .
bb plugin dev
npm run typecheck
npm test
```

`dist/` is a local build artifact (gitignored). Git installs build from source.

## Notes

- Costs are **raw API-equivalent** estimates, not subscription invoices.
- `<synthetic>` Claude transcript rows are ignored (local/non-billed).
- After the first scan, unchanged loads are fingerprint hits (no re-parse / no re-aggregate).
- In-memory window slices stay instant; a short hot TTL avoids filesystem walks on day toggles.

## Credits

Receipts is a fork of
[`iamEvanYT/bb-usage-page`](https://github.com/iamEvanYT/bb-usage-page), which
is itself inspired by [t3code](https://github.com/pingdotgg/t3code)'s Usage
page. The Claude Code, Codex, Pi and Cursor scanners, the caching layer and the
dashboard are its work; this fork adds the Hermes Agent and OpenCode sources
and the provider brand marks. The original copyright is retained in `LICENSE`.

Provider logos are tinted from the
[True Colors](https://github.com/ChrBoebel/bb-plugin-provider-brand-marks)
palette when that plugin is installed, and fall back to built-in brand colours
otherwise.

## Feedback

Tried this plugin? Share what worked and what got in the way using the
[feedback form](https://github.com/ChrBoebel/bb-plugin-receipts/issues/new?template=feedback.yml).
Include your bb version, plugin version and operating system if known.
Feedback is voluntary and public; omit private project paths, transcripts and credentials.

## License

MIT
