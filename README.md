# Hollowbeat Ping

Check in with [Hollowbeat](https://hollowbeat.com/?utm_source=github&utm_medium=marketplace&utm_campaign=ping-action) at the end of a GitHub Actions job and report how many rows or items the job **really** produced.

A scheduled sync, export, or scraper can finish green and still return nothing: an expired API key, a changed filter, an empty file. GitHub sees exit code 0 and sends no failure email. This action sends the real count to Hollowbeat, so a run that came back empty still raises an alert. If the workflow stops running altogether, Hollowbeat notices the missing check-in.

- Zero dependencies, runs on the Node 24 action runtime.
- Reports `start`, `ok`, and `fail`, with timeouts and retries.
- Masks your watch token in the logs.
- Never turns a hollow result into a failed step by itself: Hollowbeat records the outcome and sends the alert.

## Quick start

1. Create a watch at [hollowbeat.com](https://hollowbeat.com/?utm_source=github&utm_medium=marketplace&utm_campaign=ping-action) that matches your workflow schedule.
2. Copy the watch ping URL (`https://hollowbeat.com/api/ping/YOUR-TOKEN`) into a repository secret named `HOLLOWBEAT_URL`. Treat it like a password.
3. Add the check-in step at the end of your job:

```yaml
      - name: Hollowbeat check-in
        if: always()
        uses: hollowbeat-app/hollowbeat-ping-action@v1
        with:
          url: ${{ secrets.HOLLOWBEAT_URL }}
          job-status: ${{ job.status }}
```

By default `status` is `auto`: the action sends an **ok** ping when `job-status` is `success`, and a **fail** ping otherwise. `if: always()` makes sure the step still runs when an earlier step failed, so Hollowbeat hears about the failure right away.

## Report the real row count

Pass `rows` with the number of rows or items the job produced. A `rows` value of `0` is still sent, as `{"count": 0, "status": "empty"}`.

```yaml
      - name: Export orders
        id: export
        run: |
          python export_orders.py > orders.json
          echo "count=$(jq 'length' orders.json)" >> "$GITHUB_OUTPUT"

      - name: Hollowbeat check-in
        if: always()
        uses: hollowbeat-app/hollowbeat-ping-action@v1
        with:
          url: ${{ secrets.HOLLOWBEAT_URL }}
          job-status: ${{ job.status }}
          rows: ${{ steps.export.outputs.count }}
```

To be alerted when the count is 0, turn on **minimum count** (for example 1) in the watch. Outcome checks such as minimum count are part of Hollowbeat Pro and Team. On every plan, including Free, Hollowbeat alerts when a check-in is missing or a fail ping arrives.

## Examples

### Scheduled cron job

```yaml
name: Nightly report

on:
  schedule:
    - cron: '0 6 * * *'
  workflow_dispatch:

jobs:
  report:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - name: Build report
        run: python build_report.py

      - name: Hollowbeat check-in
        if: always()
        uses: hollowbeat-app/hollowbeat-ping-action@v1
        with:
          url: ${{ secrets.HOLLOWBEAT_URL }}
          job-status: ${{ job.status }}
```

### Backup size check

A backup can "succeed" and write an empty or tiny file. Check the file size yourself and fail that step when the backup is suspiciously small. The check-in then reports the failure, and sends the size to Hollowbeat as the `output` note so it shows in the ping history:

```yaml
      - name: Back up database
        id: backup
        run: |
          pg_dump "$DATABASE_URL" | gzip > backup.sql.gz
          SIZE=$(stat -c %s backup.sql.gz)
          echo "size=$SIZE" >> "$GITHUB_OUTPUT"
          if [ "$SIZE" -lt 1024 ]; then
            echo "Backup is suspiciously small: $SIZE bytes" >&2
            exit 1
          fi

      - name: Hollowbeat check-in
        if: always()
        uses: hollowbeat-app/hollowbeat-ping-action@v1
        with:
          url: ${{ secrets.HOLLOWBEAT_URL }}
          job-status: ${{ job.status }}
          output: backup size ${{ steps.backup.outputs.size }} bytes
```

### Zero-row ETL check

```yaml
      - name: Run ETL
        id: etl
        run: |
          python etl.py --out rows.csv
          echo "count=$(($(wc -l < rows.csv) - 1))" >> "$GITHUB_OUTPUT"

      - name: Hollowbeat check-in
        if: always()
        uses: hollowbeat-app/hollowbeat-ping-action@v1
        with:
          url: ${{ secrets.HOLLOWBEAT_URL }}
          job-status: ${{ job.status }}
          rows: ${{ steps.etl.outputs.count }}
          output: ETL rows loaded
```

If the ETL step fails, `steps.etl.outputs.count` is empty and the action sends a fail ping because `job-status` is `failure`.

### Measure how long a job runs

```yaml
      - name: Hollowbeat start
        uses: hollowbeat-app/hollowbeat-ping-action@v1
        with:
          url: ${{ secrets.HOLLOWBEAT_URL }}
          status: start

      # ... your job ...

      - name: Hollowbeat check-in
        if: always()
        uses: hollowbeat-app/hollowbeat-ping-action@v1
        with:
          url: ${{ secrets.HOLLOWBEAT_URL }}
          job-status: ${{ job.status }}
```

If a run starts but never finishes within the watch's run timeout, Hollowbeat sends one "started but never finished" alert.

## Inputs

| Input | Default | Description |
| --- | --- | --- |
| `url` | | Your watch ping URL, `https://hollowbeat.com/api/ping/YOUR-TOKEN`. Store it as a secret. A trailing `/start` or `/fail` is ignored. |
| `monitor-url` | | Alias for `url`, used when `url` is empty. |
| `status` | `auto` | `auto`, `start`, `ok`, or `fail`. `auto` uses `job-status`. |
| `job-status` | | Set to `${{ job.status }}`. Required when `status` is `auto`. |
| `rows` | | Rows or items the job produced. Sent as `count`. `0` is sent as `status: "empty"`. |
| `payload` | | JSON object, JSON array, or plain text to send. A JSON array is counted by its length unless `rows` is set. |
| `body` | | Alias for `payload`, used when `payload` is empty. |
| `output` | | Short note stored with the ping. Do not include secrets. |
| `timeout` | `10` | Seconds per attempt. |
| `retries` | `3` | Extra attempts after the first, for network errors, timeouts, HTTP 429 and 5xx. 404 and 400 are not retried. |
| `fail-on-error` | `true` | Fail the step if the ping cannot be delivered. Set `false` to log a warning instead. |

## Outputs

| Output | Description |
| --- | --- |
| `delivered` | `true` when Hollowbeat accepted the ping (HTTP 200). |
| `http-status` | HTTP status from Hollowbeat, or `0` if there was no response. |
| `outcome` | `ok`, `bad` (hollow), `fail`, `started`, or `ignored` (watch paused or over plan limit). |
| `reason` | Why Hollowbeat marked the run bad, failed, or ignored. |
| `watch` | Name of the watch. |
| `kind` | `start`, `ok`, or `fail`. |
| `count` | The count that was sent, if any. |

## What gets sent

The action sends `POST` with `Content-Type: application/json` to:

- `https://hollowbeat.com/api/ping/YOUR-TOKEN` for `ok`
- `https://hollowbeat.com/api/ping/YOUR-TOKEN/start` for `start`
- `https://hollowbeat.com/api/ping/YOUR-TOKEN/fail` for `fail`

Hollowbeat reads `count`, `status`, and `output`. A recognized ping returns HTTP 200 even when Hollowbeat judges the result hollow, so the action only fails the step when the ping could not be delivered (for example an unknown token, which returns 404).

## Development

```bash
npm test
```

The tests start a local mock of the Hollowbeat ping API and check the exact request URL, headers, body, retries, timeouts, and exit codes.

## License

MIT
