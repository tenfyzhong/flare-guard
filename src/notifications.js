export function getChannels(env) {
    const channels = [];
    if (env.FEISHU_WEBHOOK) {
        let url;
        try {
            url = new URL(env.FEISHU_WEBHOOK);
        } catch {
            throw new Error("FEISHU_WEBHOOK 不是有效链接");
        }
        if (url.protocol !== "https:") throw new Error("FEISHU_WEBHOOK 必须使用 HTTPS");
        channels.push({
            name: "飞书",
            key: "feishu",
            url,
            payload: text => ({msg_type: "text", content: {text}}),
            accepted: result => (result?.code ?? result?.StatusCode) === 0,
        });
    }
    if (env.TG_BOT_TOKEN && env.TG_CHAT_ID) {
        const token = encodeURIComponent(env.TG_BOT_TOKEN).replace("%3A", ":");
        channels.push({
            name: "Telegram",
            key: "telegram",
            url: `https://api.telegram.org/bot${token}/sendMessage`,
            payload: text => ({chat_id: env.TG_CHAT_ID, text}),
            accepted: result => result?.ok === true,
        });
    } else if (env.TG_BOT_TOKEN || env.TG_CHAT_ID) {
        throw new Error("Telegram 需要同时配置 TG_BOT_TOKEN 和 TG_CHAT_ID");
    }
    if (channels.length === 0) throw new Error("请至少配置一个飞书或 Telegram 推送渠道");
    return channels;
}

async function send(channel, text) {
    // Keep webhook URLs and bot tokens out of error messages and logs.
    try {
        const response = await fetch(channel.url, {
            method: "POST",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify(channel.payload(text)),
            signal: AbortSignal.timeout(15_000),
            redirect: "error",
        });
        if (!response.ok) {
            await response.body?.cancel();
        } else if (channel.accepted(await response.json())) {
            return;
        }
    } catch {
        throw new Error(`${channel.name} 推送请求失败`);
    }
    throw new Error(`${channel.name} 拒绝推送`);
}

export async function deliver(channels, messageFor, markDelivered = async () => {}) {
    const outcomes = await Promise.allSettled(channels.map(async channel => {
        const message = await messageFor(channel);
        if (!message) return;
        await send(channel, message.text);
        await markDelivered(message);
    }));
    const failures = channels.filter((_, index) => outcomes[index].status === "rejected");
    if (failures.length > 0) {
        throw new Error(`推送或记录失败（${failures.map(channel => channel.name).join("、")}）`);
    }
}
