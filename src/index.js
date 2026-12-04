import {fetchUsage} from "./analytics.js";
import {deliver, getChannels} from "./notifications.js";

const CRON = "0 * * * *";
const DAILY_REPORT_HOUR_UTC = 23;
const ALERT_PERCENT = 80;
const SECONDS_PER_DAY = 86_400;
const COUNTS = new Intl.NumberFormat("en-US");

function isHigh({used, limit}) {
    return used !== null && limit !== null && used >= limit * (ALERT_PERCENT / 100);
}

function formatMetric(metric) {
    const {label, used, limit, unit} = metric;
    if (used === null) return `${label}：不可用`;
    const quantity = value => unit ? `${value.toFixed(3)} ${unit}` : COUNTS.format(value);
    if (limit === null) return `${label}：${quantity(used)}`;
    const flag = isHigh(metric) ? "⚠️ " : "";
    const remaining = Math.max(0, limit - used);
    return `${flag}${label}：已用 ${quantity(used)} / 剩余 ${quantity(remaining)} / 额度 ${quantity(limit)} (${(used / limit * 100).toFixed(1)}%)`;
}

function dailyReport(usage) {
    return [
        "📊 Cloudflare Free Tier 日报",
        "",
        `【当日用量 ${usage.date} UTC】`,
        ...usage.daily.map(formatMetric),
        "",
        `【本月 R2 Standard 用量 ${usage.month} UTC】`,
        ...usage.monthly.map(formatMetric),
    ].join("\n");
}

async function sendAlerts(kv, channels, usage) {
    const metrics = [...usage.daily, ...usage.monthly].filter(isHigh);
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
                `🚨 Cloudflare Free Tier 高用量预警 (≥ ${ALERT_PERCENT}%)`,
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

export default {
    async scheduled(controller, env) {
        if (controller.cron !== CRON) return;

        const scheduled = new Date(controller.scheduledTime);
        if (scheduled.getUTCMinutes() !== 0) return;

        const channels = getChannels(env);
        const usage = await fetchUsage(env, controller.scheduledTime);
        const deliveries = [sendAlerts(env.ALERT_KV, channels, usage)];
        if (scheduled.getUTCHours() === DAILY_REPORT_HOUR_UTC) {
            deliveries.push(deliver(channels, () => ({text: dailyReport(usage)})));
        }
        const outcomes = await Promise.allSettled(deliveries);
        const failure = outcomes.find(outcome => outcome.status === "rejected");
        if (failure) throw failure.reason;
        if (usage.allUnavailable) throw new Error("Cloudflare Analytics 所有数据集均不可用");
    },
};
