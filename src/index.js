import {createHash, timingSafeEqual} from "node:crypto";
import {fetchUsage} from "./analytics.js";
import {deliver, getChannels, getTelegramChannel} from "./notifications.js";

const CRON = "0 * * * *";
const DAILY_REPORT_HOUR_UTC = 23;
const MANUAL_CHECK_PATH = "/api/v1/check";
const ALERT_PERCENT = 80;
const SECONDS_PER_DAY = 86_400;
const COUNTS = new Intl.NumberFormat("en-US");
const FRACTIONS = new Intl.NumberFormat("en-US", {
    minimumFractionDigits: 3,
    maximumFractionDigits: 3,
});
const UNAVAILABLE_METERS = [
    ["Observability ingestion", "0.5 GB/day"],
    ["Analytics Engine read queries", "10,000/day, announced"],
    ["Pages builds", "500/month"],
    ["Workflows storage", "1 GB-month"],
    ["Vectorize queried dimensions", "30,000,000/month"],
    ["Pipelines SQL transforms", "50 GB/month"],
    ["Basin SQL billable data scanned", "10 GB/month"],
    ["Realtime SFU/TURN egress", "1,000 GB/month shared"],
    ["RealtimeKit raw RTP export", "100 min/month"],
];

function isHigh({used, limit}) {
    return used !== null && limit !== null && used >= limit * (ALERT_PERCENT / 100);
}

function formatMetric(metric) {
    const {label, used, limit, unit} = metric;
    const quantity = value => unit ? `${FRACTIONS.format(value)} ${unit}` : COUNTS.format(value);
    if (used === null) {
        const quota = limit === null ? "" : ` (limit ${quantity(limit)})`;
        return `${label}: unavailable${quota}`;
    }
    if (limit === null) return `${label}: ${quantity(used)}`;
    const flag = isHigh(metric) ? "⚠️ " : "";
    const remaining = Math.max(0, limit - used);
    return `${flag}${label}: Used ${quantity(used)} / Remaining ${quantity(remaining)} / Limit ${quantity(limit)} (${(used / limit * 100).toFixed(1)}%)`;
}

function formatReport(usage, title, {hideZeroUsage = false} = {}) {
    const sections = [
        [`Daily usage (${usage.date} UTC)`, usage.daily],
        ["Storage and occupancy estimates (latest sampled UTC day)", usage.snapshot],
        [`Monthly usage (${usage.month} UTC)`, usage.monthly],
    ].flatMap(([heading, metrics]) => {
        const visible = hideZeroUsage ? metrics.filter(({used}) => used !== 0) : metrics;
        return visible.length ? ["", heading, ...visible.map(formatMetric)] : [];
    });

    return [
        `📊 Cloudflare Free Tier ${title}`,
        `As of ${usage.asOf}`,
        ...(sections.length ? sections : ["", "No nonzero usage recorded."]),
        "",
        "Quotas without a verified usage meter",
        ...UNAVAILABLE_METERS.map(([label, limit]) => `${label}: unavailable (limit ${limit})`),
    ].join("\n");
}

async function sendAlerts(kv, channels, usage) {
    const metrics = [...usage.daily, ...usage.monthly, ...usage.snapshot].filter(isHigh);
    if (metrics.length === 0) return;

    await deliver(channels, async channel => {
        const alerts = metrics.map(metric => ({
            metric,
            key: `alert:${channel.key}:${metric.key}:${metric.period}`,
        }));
        const sent = kv ? await kv.get(alerts.map(alert => alert.key)) : new Map();
        const pending = alerts.filter(({key}) => !sent.get(key));
        if (pending.length === 0) return null;
        return {
            pending,
            text: [
                `🚨 Cloudflare Free Tier High Usage Alert (≥ ${ALERT_PERCENT}%)`,
                "",
                ...pending.map(({metric}) => `${formatMetric(metric)} [${metric.period} UTC]`),
            ].join("\n"),
        };
    }, async ({pending}) => {
        if (!kv) return;
        await Promise.all(pending.map(({key, metric}) => kv.put(key, "1", {
            expirationTtl: SECONDS_PER_DAY * (metric.period.length === 10 ? 2 : 32),
        })));
    });
}

function apiResponse(body, status, headers = {}) {
    return Response.json(body, {status, headers: {"Cache-Control": "no-store", ...headers}});
}

function isAuthorized(request, secret) {
    const credentials = request.headers.get("Authorization")?.match(/^Bearer +(\S+)$/i);
    if (!credentials) return false;
    const digest = value => createHash("sha256").update(value).digest();
    return timingSafeEqual(digest(credentials[1]), digest(secret));
}

export default {
    async fetch(request, env) {
        if (new URL(request.url).pathname !== MANUAL_CHECK_PATH) {
            return apiResponse({error: "not_found"}, 404);
        }
        if (request.method !== "POST") {
            return apiResponse({error: "method_not_allowed"}, 405, {Allow: "POST"});
        }
        if (!env.MANUAL_TRIGGER_TOKEN) {
            return apiResponse({error: "manual_trigger_unavailable"}, 503);
        }
        if (!isAuthorized(request, env.MANUAL_TRIGGER_TOKEN)) {
            return apiResponse({error: "unauthorized"}, 401, {"WWW-Authenticate": "Bearer"});
        }

        const telegram = getTelegramChannel(env);
        if (!telegram) {
            return apiResponse({error: "telegram_not_configured"}, 503);
        }

        let usage;
        try {
            usage = await fetchUsage(env, Date.now());
            if (usage.allUnavailable) throw new Error("All Cloudflare Analytics datasets are unavailable");
        } catch (error) {
            console.error("Manual quota check failed during analytics", error);
            return apiResponse({error: "analytics_unavailable"}, 502);
        }

        try {
            await deliver([telegram], () => ({text: formatReport(usage, "Usage Report")}));
            return apiResponse({status: "sent"}, 200);
        } catch (error) {
            console.error("Manual quota check failed during Telegram delivery", error);
            return apiResponse({error: "telegram_delivery_failed"}, 502);
        }
    },

    async scheduled(controller, env) {
        if (controller.cron !== CRON) return;

        const scheduled = new Date(controller.scheduledTime);
        if (scheduled.getUTCMinutes() !== 0) return;

        const channels = getChannels(env);
        const usage = await fetchUsage(env, controller.scheduledTime);
        const deliveries = [sendAlerts(env.ALERT_KV, channels, usage)];
        if (scheduled.getUTCHours() === DAILY_REPORT_HOUR_UTC) {
            deliveries.push(deliver(channels, () => ({
                text: formatReport(usage, "Daily Report", {hideZeroUsage: true}),
            })));
        }
        const outcomes = await Promise.allSettled(deliveries);
        const failure = outcomes.find(outcome => outcome.status === "rejected");
        if (failure) throw failure.reason;
        if (usage.allUnavailable) throw new Error("All Cloudflare Analytics datasets are unavailable");
    },
};
