## What you get

Compare usage from Claude Code, Codex, Hermes Agent, OpenCode, Pi and optional
Cursor in the Usage sidebar panel. Choose a date range, compare it with the
previous period, or export CSV. Filter by machine and open a project to see its threads.
Open **Weekly recap** to compare the last two completed weeks and jump to the three
linked threads that used the most tokens.

## Cost meaning

The dashboard shows recorded costs, estimates and unpriced tokens. Estimates
use API rates. OpenCode uses its recorded cost, including zero for free or
included models. Cursor usage is account-level.

## Data and requirements

Requires bb 0.51 or newer. Reads usage from the BB server and connected enrolled
machines. Hermes and OpenCode databases are opened read-only. Parsed usage is
cached on each machine.

Cursor is opt-in in plugin settings and requires a signed-in Cursor desktop
installation plus access to Cursor's dashboard service. Its dashboard endpoint
is undocumented and can change. The plugin does not persist the access token.

## Feedback and source

Share a workflow or report a problem using the
[feedback form](https://github.com/ChrBoebel/bb-plugin-receipts/issues/new?template=feedback.yml).
Feedback is voluntary and public; omit private paths, transcripts and credentials.

Receipts builds on [bb-usage-page](https://github.com/iamEvanYT/bb-usage-page).
This fork adds Hermes Agent and OpenCode data sources and provider brand marks.
The [README](https://github.com/ChrBoebel/bb-plugin-receipts#readme)
describes source paths, caches and attribution details.
