# Flare Guard

Flare Guard is a Cloudflare Worker that sends developer platform usage reports and high-usage alerts to Feishu or Telegram. It compares account-wide usage with the published Workers Free limits or the product's standalone free allocation.

| Period | Metrics |
| --- | --- |
| UTC day | Workers and Pages Functions shared requests, KV operations, D1 reads and writes, Workers AI Neurons, Durable Objects requests, duration and SQLite reads and writes, Queues billable operations, Hyperdrive queries, Browser Run time, Workflows steps, and Analytics Engine data points written |
| Latest sampled UTC day | KV, D1 and Durable Objects SQLite storage, Vectorize stored dimensions, and AI Gateway legacy log occupancy |
| UTC month | R2 Standard storage and operations, Workers Builds minutes, shared Images and Media Transformations, AI Search tokens, storage and queries, Basin Pipelines sink delivery, Basin Catalog requests and compaction, and RealtimeKit participant and export minutes |

The Worker checks usage on the hour and sends an alert when any metric reaches **80%**. The daily report is sent at **23:00 UTC** (**07:00 the next day in UTC+8**). The daily report and the alert check share a single set of Analytics queries at that hour. The midnight check uses the UTC day that just ended and, on the first day of a month, the month that just ended.

The daily report omits zero-usage metrics and empty sections. When every tracked metric reports zero, it includes a short status message. The on-demand Telegram report includes zero-usage metrics. Both reports mark failed datasets as unavailable.

Workers AI includes **10,000 Neurons per UTC day**. The free quota resets at **00:00 UTC**, and Flare Guard alerts at **8,000 Neurons**. Flare Guard uses Cloudflare Analytics to report account-wide Neurons used and remaining. [Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/)

Durable Objects on Workers Free includes **100,000 requests**, **13,000 GB-s**, **5 million SQLite rows read**, and **100,000 SQLite rows written** per UTC day, plus **5 GB** of SQLite storage per account. Request estimates count Analytics invocation events. Cloudflare billing applies different rules to WebSocket messages. [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/), [Durable Objects Analytics](https://developers.cloudflare.com/durable-objects/observability/metrics-and-analytics/)

R2 Standard includes **10 GB-month** of storage per month. Flare Guard adds the daily peaks of the Standard buckets and divides the cumulative total by 30 days. It also reports the largest combined daily peak in GB. Bucket peaks can occur at different times, and Analytics data can be sampled or delayed. Use the Cloudflare bill for billing totals. [R2 pricing](https://developers.cloudflare.com/r2/pricing/), [R2 metrics and analytics](https://developers.cloudflare.com/r2/platform/metrics-analytics/)

Storage and occupancy estimates sum each resource's peak on the latest day with samples from the report day or the preceding UTC day. A missing sample appears as unavailable. Images and Media Transformations use the latest cumulative Analytics sample for the month. AI Search storage is estimated from sampled byte-hours. Analytics, Free-plan enforcement, and paid billing cycles can differ. [Cloudflare GraphQL Analytics](https://developers.cloudflare.com/analytics/graphql-api/), [Images pricing](https://developers.cloudflare.com/images/pricing/), [Stream and Media Transformations pricing](https://developers.cloudflare.com/stream/pricing/)

### Quotas without a verified usage meter

The report shows the published limit and marks usage unavailable when the account Analytics API lacks a verified equivalent. These entries are skipped when checking the alert threshold.

| Product | Published limits shown in the report |
| --- | --- |
| [Observability](https://developers.cloudflare.com/observability/pricing/) | 0.5 GB of ingestion per day |
| [Analytics Engine](https://developers.cloudflare.com/analytics/analytics-engine/pricing/) | 10,000 SQL read queries per day under the announced pricing |
| [Pages](https://developers.cloudflare.com/pages/platform/limits/) | 500 builds per month |
| [Workflows](https://developers.cloudflare.com/workflows/reference/pricing/) | 1 GB-month of persisted state |
| [Vectorize](https://developers.cloudflare.com/vectorize/platform/pricing/) | 30 million queried dimensions per month. The Vectorize v2 query count does not measure billed dimensions |
| [Basin](https://developers.cloudflare.com/basin/platform/pricing/) | 50 GB of Pipeline SQL transforms and 10 GB of billable Basin SQL scans per month |
| [Realtime](https://developers.cloudflare.com/realtime/sfu/platform/pricing/) | 1,000 GB per month shared across SFU and TURN. Raw egress counters cannot deduplicate shared traffic |
| [RealtimeKit](https://developers.cloudflare.com/realtime/realtimekit/platform/pricing/) | 100 minutes of raw RTP exports per month |

Cloudflare Email on Workers Free includes sends to verified destinations and unlimited Email Routing. Services with pricing available only on paid plans, unlimited free usage, and per-resource or per-invocation configuration limits are outside the usage report. [Email Service pricing](https://developers.cloudflare.com/email-service/platform/pricing/)

## Deploy with GitHub Actions

The workflow runs the tests and a Wrangler dry run on pull requests and branch pushes. A successful run on `main` deploys `flare-guard`. Set these GitHub Actions secrets in the repository.

| Secret | Value |
| --- | --- |
| `CLOUDFLARE_ACCOUNT_ID` | The target Cloudflare account ID |
| `CLOUDFLARE_API_TOKEN` | A deployment token scoped to that account, with Workers Scripts Write and Account Settings Read permissions |

The workflow passes the account ID to the Worker as `CF_ACCOUNT_ID`. [Cloudflare's GitHub Actions guide](https://developers.cloudflare.com/workers/ci-cd/external-cicd/github-actions/)

### Configure Worker secrets

After the first deployment, add these secrets to the `flare-guard` Worker under **Settings → Variables and Secrets**. Set at least one notification channel. Set both Telegram fields if using Telegram.

| Secret | Value |
| --- | --- |
| `CF_API_TOKEN` | A token with Account Analytics Read on the target account |
| `FEISHU_WEBHOOK` | A Feishu group bot webhook. If the bot uses keyword validation, use `Cloudflare` |
| `TG_BOT_TOKEN` | A Telegram bot token |
| `TG_CHAT_ID` | The destination Telegram chat ID |
| `MANUAL_TRIGGER_TOKEN` | A dedicated random token for the manual API. Generate one with `openssl rand -hex 32` |

You can also add a secret with `npx wrangler secret put <NAME>`. [Cloudflare Worker secrets](https://developers.cloudflare.com/workers/configuration/secrets/)

## Send a report on demand

Send a `POST` request to `/api/v1/check` with `Authorization: Bearer <MANUAL_TRIGGER_TOKEN>` and an empty body. The Worker queries Cloudflare Analytics at request time and sends a timestamped report to Telegram at any usage level. Long reports are sent in consecutive messages. Configure `TG_BOT_TOKEN` and `TG_CHAT_ID` to enable this delivery. A successful response is `{"status":"sent"}`. Use the deployed Worker URL shown in the Cloudflare dashboard. The request and response contract is in [openapi.yaml](openapi.yaml).

If the API returns `analytics_unavailable`, verify the Worker's `CF_ACCOUNT_ID` and `CF_API_TOKEN` and check Workers Logs for the failed datasets. If it returns `telegram_delivery_failed`, verify the bot token and chat ID, and confirm the bot can send messages to the target chat.

```fish
read -sP 'Manual trigger token: ' manual_trigger_token
printf 'Authorization: Bearer %s\n' "$manual_trigger_token" \
    | curl --fail-with-body --request POST --header @- \
        'https://flare-guard.YOUR-SUBDOMAIN.workers.dev/api/v1/check'
set -e manual_trigger_token
```

### Optional alert deduplication

Create a KV namespace and set its ID under `ALERT_KV` in `wrangler.toml`. After a successful delivery, the Worker records the alert by metric, UTC period, and channel. A failed channel can retry the following hour. KV is eventually consistent, so overlapping runs may deliver duplicates. Without KV, an alert can repeat each hour while a metric meets the threshold. Daily reports still run on schedule.

## Test locally

Use Node.js 22.12 or later. Unit tests mock Analytics and notification providers.

```sh
npm ci
npm test
npm run check
```

For a live local check, copy `.dev.vars.example` to `.dev.vars`, add the Cloudflare account ID, the Analytics token, and your channel settings. Add `MANUAL_TRIGGER_TOKEN` to test the manual API. Run `npm run dev` and use `http://localhost:8787/api/v1/check` in the example above. To invoke the scheduled handler, use the commands below. These requests query Analytics and may send real notifications.

```fish
set hourly_time (node -p 'new Date().setUTCMinutes(0, 0, 0)')
set daily_time (node -p 'const now = Date.now(); const t = new Date(now).setUTCHours(23, 0, 0, 0); t > now ? t - 86400000 : t')
curl -G --data-urlencode 'cron=0 * * * *' --data-urlencode "time=$hourly_time" 'http://localhost:8787/cdn-cgi/local/scheduled'
curl -G --data-urlencode 'cron=0 * * * *' --data-urlencode "time=$daily_time" 'http://localhost:8787/cdn-cgi/local/scheduled'
```
