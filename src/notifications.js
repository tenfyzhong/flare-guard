const TELEGRAM_MAX_LENGTH = 4_096;

export function getTelegramChannel(env) {
    if (!env.TG_BOT_TOKEN || !env.TG_CHAT_ID) return null;

    const token = encodeURIComponent(env.TG_BOT_TOKEN).replace("%3A", ":");
    return {
        name: "Telegram",
        key: "telegram",
        maxLength: TELEGRAM_MAX_LENGTH,
        url: `https://api.telegram.org/bot${token}/sendMessage`,
        payload: text => ({chat_id: env.TG_CHAT_ID, text}),
        accepted: result => result?.ok === true,
    };
}

export function getChannels(env) {
    const channels = [];
    if (env.FEISHU_WEBHOOK) {
        let url;
        try {
            url = new URL(env.FEISHU_WEBHOOK);
        } catch {
            throw new Error("FEISHU_WEBHOOK must be a valid URL");
        }
        if (url.protocol !== "https:") throw new Error("FEISHU_WEBHOOK must use HTTPS");
        channels.push({
            name: "Feishu",
            key: "feishu",
            url,
            payload: text => ({msg_type: "text", content: {text}}),
            accepted: result => (result?.code ?? result?.StatusCode) === 0,
        });
    }
    const telegram = getTelegramChannel(env);
    if (telegram) {
        channels.push(telegram);
    } else if (env.TG_BOT_TOKEN || env.TG_CHAT_ID) {
        throw new Error("Configure both TG_BOT_TOKEN and TG_CHAT_ID for Telegram");
    }
    if (channels.length === 0) throw new Error("Configure at least one Feishu or Telegram delivery channel");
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
        throw new Error(`${channel.name} notification request failed`);
    }
    throw new Error(`${channel.name} rejected the notification`);
}

function* messageParts(text, limit = Infinity) {
    while (text.length > limit) {
        const newline = text.lastIndexOf("\n", limit);
        const end = newline > 0 ? newline : limit;
        yield text.slice(0, end);
        text = text.slice(newline > 0 ? end + 1 : end);
    }
    yield text;
}

export async function deliver(channels, messageFor, markDelivered = async () => {}) {
    const outcomes = await Promise.allSettled(channels.map(async channel => {
        const message = await messageFor(channel);
        if (!message) return;
        for (const part of messageParts(message.text, channel.maxLength)) {
            await send(channel, part);
        }
        await markDelivered(message);
    }));
    const failures = channels.filter((_, index) => outcomes[index].status === "rejected");
    if (failures.length > 0) {
        throw new Error(`Delivery or recording failed (${failures.map(channel => channel.name).join(", ")})`);
    }
}
