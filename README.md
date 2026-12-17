# Pi Global Cost Tracker

A local-only [Pi](https://github.com/badlogic/pi-mono) extension that totals persisted Pi usage costs across local sessions and shows cumulative cost in Pi's status area.

```text
Today:$0.000 | Week:$0.000 | Month:$0.000
```

It uses Pi's `ctx.ui.setStatus("global-cost-tracker", ...)`, so Pi's native footer and other extension status entries remain intact.

## Privacy

This repository contains only extension source, tests, documentation, and a sample configuration. It contains **no prompts, responses, session transcripts, spending history, credentials, API keys, or local cache**.

When installed, the extension reads local Pi session usage records and may create this rebuildable local cache:

```text
~/.pi/agent/cache/global-cost-tracker-v1.json
```

The cache includes accounting metadata such as timestamps, model/provider names, token counts, costs, and project paths. It does not include prompts, responses, tool input, or credentials. It is deliberately excluded by `.gitignore`, along with session JSONL files and `config.json`.

## Installation

Copy or clone this directory into Pi's global extension directory:

```text
~/.pi/agent/extensions/pi-global-cost-tracker/
  index.ts
  engine.mjs
```

Reload extensions with `/reload` in Pi, or restart Pi.

### Optional configuration

The extension has safe built-in defaults. To customize its display, copy the sample configuration:

```powershell
Copy-Item config.example.json config.json
```

Edit `config.json`, then run `/cost refresh` in Pi. Your `config.json` remains local and is not tracked by Git.

Supported settings:

- `enabled`
- `showToday`, `showWeek`, `showMonth`
- `refreshIntervalMs` (clamped to 10–300 seconds)
- `currency`
- `decimalPlaces` (0–6)
- `weekStartsOn` — currently must be `"monday"`

## Commands

- `/cost` — full report with period totals and provider/model/project breakdowns
- `/cost today`, `/cost yesterday`, `/cost week`, `/cost month`, `/cost lifetime` — one period
- `/cost models` or `/cost projects` — lifetime breakdowns
- `/cost session` — current persisted-session cost and today's global total
- `/cost refresh` — reload configuration and local pricing, then refresh
- `/cost help` — command help

## Accounting behavior

1. A persisted `usage.cost.total` is used when available.
2. Otherwise, valid usage tokens are priced using rates from local `~/.pi/agent/models.json`.
3. Records with neither a persisted cost nor complete valid pricing are excluded; no cost is invented.
4. Forked/clone session history is deduplicated by Pi entry ID.
5. Assistant messages plus persisted `usage`, `compaction`, and `branch_summary` records are recognized.

Totals use the computer's local calendar and Monday as the first day of the week. They are an offline ledger of local persisted records, not a provider invoice.

## Tests

Run the offline engine tests with Node.js:

```powershell
node .\test-engine.mjs
```

The tests create temporary synthetic session data only and remove it afterward. They do not read your Pi sessions or use the network.

## License

No license has been selected yet. Add a license before accepting outside contributions or reuse.
