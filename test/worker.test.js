import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import test from "node:test";
import worker from "../src/index.js";

const CRON = "0 * * * *";
const HOURLY = {cron: CRON, time: "2026-12-04T22:00:00Z"};
const DAILY = {cron: CRON, time: "2026-12-04T23:00:00Z"};
const ENV = {
    CF_ACCOUNT_ID: "account-id",
    CF_API_TOKEN: "analytics-test-token",
    FEISHU_WEBHOOK: "https://open.feishu.cn/open-apis/bot/v2/hook/test",
};
const TELEGRAM = {TG_BOT_TOKEN: "123456:test-token", TG_CHAT_ID: "test-chat"};
const GRAPHQL = "https://api.cloudflare.com/client/v4/graphql";

const operation = (actionType, requests, storageClass = "Standard") => ({
    dimensions: {actionType, storageClass},
    sum: {requests},
});
const storage = (date, bucketName, payloadSize, storageClass = "Standard", metadataSize = 0) => ({
    dimensions: {date, bucketName, storageClass},
    max: {payloadSize, metadataSize},
});

function mockServices(t, {data = {}, unavailable = [], notify} = {}) {
    const metrics = {
        workersInvocationsAdaptive: [{sum: {requests: 60_000}}],
        kvOperationsAdaptiveGroups: ["read", "write", "delete", "list"].map((actionType, index) =>
            operation(actionType, 100 + index)),
        d1AnalyticsAdaptiveGroups: [{sum: {rowsRead: 1_000_000, rowsWritten: 9_000}}],
        aiInferenceAdaptiveGroups: [{sum: {totalNeurons: 1_250}}],
        r2OperationsAdaptiveGroups: [
            operation("PutObject", 200_000),
            operation("GetObject", 300_000),
            operation("DeleteObject", 900_000),
            operation("GetObject", 10_000_000, "InfrequentAccess"),
        ],
        r2StorageAdaptiveGroups: [
            storage("2026-12-01", "a", 7e9, "Standard", 1e9),
            storage("2026-12-01", "b", 4e9),
            storage("2026-12-02", "a", 3e9),
            storage("2026-12-02", "b", 99e9, "InfrequentAccess"),
        ],
        ...data,
    };
    const queries = [];
    const messages = [];
    t.mock.method(globalThis, "fetch", async (url, options) => {
        const body = JSON.parse(options.body);
        if (url === GRAPHQL) {
            assert.equal(options.headers.Authorization, "Bearer analytics-test-token");
            const dataset = Object.keys(metrics).find(name => body.query.includes(name + "("));
            assert.ok(dataset, body.query);
            if (dataset === "aiInferenceAdaptiveGroups") {
                assert.match(body.query, /sum\s*\{\s*totalNeurons\s*\}/);
            }
            queries.push({dataset, ...body.variables});
            if (unavailable.includes(dataset)) {
                return Response.json({data: null, errors: [{message: "dataset unavailable"}]});
            }
            return Response.json({data: {viewer: {accounts: [{[dataset]: metrics[dataset]}]}}});
        }
        const channel = new URL(url).hostname === "api.telegram.org" ? "telegram" : "feishu";
        if (channel === "telegram") {
            assert.equal(new URL(url).pathname, "/bot123456:test-token/sendMessage");
            assert.equal(body.chat_id, TELEGRAM.TG_CHAT_ID);
        }
        const text = body.text ?? body.content.text;
        messages.push({channel, text});
        return Response.json(notify?.(channel) ?? (channel === "telegram" ? {ok: true} : {code: 0}));
    });
    return {queries, messages};
}

function memoryKV() {
    const values = new Map();
    return {
        async get(keys) {
            return new Map(keys.map(key => [key, values.get(key) ?? null]));
        },
        async put(key, value) {
            values.set(key, value);
        },
    };
}

function run({cron, time: defaultTime}, env = ENV, time = defaultTime) {
    return worker.scheduled({cron, scheduledTime: Date.parse(time)}, env);
}

test("Wrangler enables fail-closed redirects for authenticated provider requests", async () => {
    const config = await readFile(new URL("../wrangler.toml", import.meta.url), "utf8");
    assert.match(config, /compatibility_flags\s*=\s*\[[^\]]*"fetch_redirect_error"[^\]]*\]/);
});

test("the configured daily trigger delivers all quota metrics and the R2 storage peak", async t => {
    const config = await readFile(new URL("../wrangler.toml", import.meta.url), "utf8");
    assert.match(config, /crons\s*=\s*\[\s*"0 \* \* \* \*"\s*\]/);
    const {messages, queries} = mockServices(t);
    await run(DAILY, {...ENV, ...TELEGRAM});
    assert.deepEqual(messages.map(message => message.channel).sort(), ["feishu", "telegram"]);
    assert.equal(messages[0].text, messages[1].text);
    const {text} = messages[0];
    assert.match(text, /Daily Report/);
    assert.match(text, /2026-12-04 UTC/);
    assert.match(text, /Workers requests.*60,000.*40,000.*60\.0%/);
    assert.match(text, /KV reads.*100.*99,900/);
    assert.match(text, /KV writes.*101.*899/);
    assert.match(text, /KV deletes.*102.*898/);
    assert.match(text, /KV list operations.*103.*897/);
    assert.match(text, /D1 rows read.*1,000,000.*4,000,000/);
    assert.match(text, /D1 rows written.*9,000.*91,000/);
    assert.match(text, /Workers AI Neurons: Used 1,250 \/ Remaining 8,750 \/ Limit 10,000 \(12\.5%\)/);
    assert.match(text, /R2 storage estimate.*0\.500 GB-month.*9\.500 GB-month/);
    assert.match(text, /R2 monthly storage peak.*12\.000 GB/);
    assert.match(text, /R2 Class A.*200,000.*800,000/);
    assert.match(text, /R2 Class B.*300,000.*9,700,000/);
    const starts = Object.fromEntries(queries.map(({dataset, start}) => [dataset, start]));
    assert.match(starts.workersInvocationsAdaptive, /^2026-12-04T00:00:00/);
    assert.equal(starts.aiInferenceAdaptiveGroups, "2026-12-04T00:00:00.000Z");
    assert.match(starts.r2StorageAdaptiveGroups, /^2026-12-01T00:00:00/);
});

test("23:00 UTC sends the daily report and a high-usage alert from one set of analytics queries", async t => {
    const {messages, queries} = mockServices(t, {data: {
        workersInvocationsAdaptive: [{sum: {requests: 80_000}}],
    }});
    await run(DAILY);

    assert.equal(queries.length, 6);
    assert.ok(queries.every(query => query.end === "2026-12-04T23:00:00.000Z"));
    assert.equal(messages.length, 2);
    assert.ok(messages.some(({text}) => /Daily Report/.test(text)));
    assert.ok(messages.some(({text}) => /High Usage Alert/.test(text) && /Workers requests/.test(text)));
});

test("the hourly trigger includes metrics at 80% and above, without rounding into an alert", async t => {
    const {messages} = mockServices(t, {data: {
        workersInvocationsAdaptive: [{sum: {requests: 80_000}}],
        d1AnalyticsAdaptiveGroups: [{sum: {rowsRead: 3_999_999, rowsWritten: 105_000}}],
        aiInferenceAdaptiveGroups: [{sum: {totalNeurons: 8_000}}],
    }});
    await run(HOURLY);
    assert.equal(messages.length, 1);
    assert.match(messages[0].text, /High Usage Alert/);
    assert.match(messages[0].text, /Workers requests.*80\.0%/);
    assert.match(messages[0].text, /D1 rows written.*Remaining 0.*105\.0%/);
    assert.match(messages[0].text, /Workers AI Neurons: Used 8,000 \/ Remaining 2,000 \/ Limit 10,000 \(80\.0%\) \[2026-12-04 UTC\]/);
    assert.doesNotMatch(messages[0].text, /D1 rows read|R2|KV/);
});

test("unused times and unknown triggers skip all external work", async t => {
    const {queries, messages} = mockServices(t);
    await run({cron: "30 12 * * *", time: HOURLY.time});
    await run({cron: "0,50 * * * *", time: "2026-12-04T23:50:00Z"}, {});
    await run(DAILY, {}, "2026-12-04T23:50:00Z");
    assert.equal(queries.length, 0);
    assert.deepEqual(messages, []);
});

test("hourly checks with no breach do not send messages", async t => {
    const {queries, messages} = mockServices(t, {data: {
        aiInferenceAdaptiveGroups: [{sum: {totalNeurons: 7_999}}],
    }});
    await run(HOURLY);
    assert.equal(queries.length, 6);
    assert.deepEqual(messages, []);
});

test("midnight closes the ending UTC day and month before the next hour starts the new period", async t => {
    const {queries} = mockServices(t);
    await run(HOURLY, ENV, "2027-01-01T00:00:00Z");
    await run(HOURLY, ENV, "2027-01-01T01:00:00Z");
    const dayWindows = [
        ["2026-12-31T00:00:00.000Z", "2027-01-01T00:00:00.000Z"],
        ["2027-01-01T00:00:00.000Z", "2027-01-01T01:00:00.000Z"],
    ];
    for (const dataset of ["workersInvocationsAdaptive", "aiInferenceAdaptiveGroups"]) {
        assert.deepEqual(queries.filter(query => query.dataset === dataset)
            .map(({start, end}) => [start, end]), dayWindows);
    }
    assert.deepEqual(queries.filter(query => query.dataset === "r2OperationsAdaptiveGroups")
        .map(query => query.start), ["2026-12-01T00:00:00.000Z", "2027-01-01T00:00:00.000Z"]);
});

test("optional KV deduplicates each metric by channel and period after successful delivery", async t => {
    const {messages} = mockServices(t, {data: {
        workersInvocationsAdaptive: [{sum: {requests: 90_000}}],
        r2OperationsAdaptiveGroups: [operation("GetObject", 8_000_000)],
    }});
    const env = {...ENV, ...TELEGRAM, ALERT_KV: memoryKV()};
    await run(HOURLY, env);
    await run(HOURLY, env);
    assert.equal(messages.length, 2);
    await run(HOURLY, env, "2026-12-05T01:00:00Z");
    assert.equal(messages.length, 4);
    for (const message of messages.slice(2)) {
        assert.match(message.text, /Workers requests/);
        assert.doesNotMatch(message.text, /R2 Class B/);
    }
    await run(DAILY, env);
    assert.equal(messages.length, 6);
    assert.match(messages[4].text, /R2 Class B/);
});

test("a provider rejection is retried next hour without re-sending a successful channel", async t => {
    let telegramAttempts = 0;
    const {messages} = mockServices(t, {
        data: {workersInvocationsAdaptive: [{sum: {requests: 90_000}}]},
        notify: channel => channel === "feishu" ? {code: 0} : {ok: ++telegramAttempts > 1},
    });
    const env = {...ENV, ...TELEGRAM, ALERT_KV: memoryKV()};
    await assert.rejects(run(HOURLY, env), /Telegram/);
    await run(HOURLY, env);
    assert.equal(messages.filter(message => message.channel === "feishu").length, 1);
    assert.equal(messages.filter(message => message.channel === "telegram").length, 2);
});

test("an unavailable dataset is reported clearly while other modules can still alert", async t => {
    const {messages} = mockServices(t, {
        unavailable: ["r2OperationsAdaptiveGroups", "aiInferenceAdaptiveGroups"],
        data: {workersInvocationsAdaptive: [{sum: {requests: 90_000}}]},
    });
    await run(DAILY);
    await run(HOURLY);
    const report = messages.find(({text}) => /Daily Report/.test(text));
    assert.match(report.text, /R2 Class A.*unavailable/);
    assert.match(report.text, /R2 Class B.*unavailable/);
    assert.match(report.text, /R2 storage estimate.*0\.500/);
    assert.match(report.text, /Workers AI Neurons: unavailable/);
    const alerts = messages.filter(({text}) => /High Usage Alert/.test(text));
    assert.equal(alerts.length, 2);
    for (const alert of alerts) {
        assert.match(alert.text, /Workers requests/);
        assert.doesNotMatch(alert.text, /R2 Class|Workers AI Neurons/);
    }
});

test("an empty Workers AI dataset reports zero Neurons used", async t => {
    const {messages} = mockServices(t, {data: {aiInferenceAdaptiveGroups: []}});
    await run(DAILY);

    assert.match(messages[0].text, /Workers AI Neurons: Used 0 \/ Remaining 10,000 \/ Limit 10,000 \(0\.0%\)/);
});

test("a missing destination fails before issuing analytics queries", async t => {
    const {queries} = mockServices(t);
    await assert.rejects(run(DAILY, {...ENV, FEISHU_WEBHOOK: undefined}), /Feishu.*Telegram/);
    assert.deepEqual(queries, []);
});

const MANUAL_TRIGGER_TOKEN = "manual-test-token";
const MANUAL_ENV = {...ENV, ...TELEGRAM, MANUAL_TRIGGER_TOKEN};

function manualCheck({method = "POST", token = MANUAL_TRIGGER_TOKEN, path = "/api/v1/check", env = MANUAL_ENV} = {}) {
    const headers = token ? {Authorization: "Bearer " + token} : {};
    return worker.fetch(new Request("https://flare-guard.example" + path, {method, headers}), env);
}

test("a manual check sends one timestamped snapshot to Telegram below the alert threshold", async t => {
    const {queries, messages} = mockServices(t, {data: {
        workersInvocationsAdaptive: [{sum: {requests: 9_000}}],
    }});
    const startedAt = Date.now();
    const response = await manualCheck();

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {status: "sent"});
    assert.equal(queries.length, 6);
    assert.deepEqual(messages.map(({channel}) => channel), ["telegram"]);
    assert.match(messages[0].text, /Cloudflare Free Tier Usage Report/);
    assert.match(messages[0].text, /Workers requests.*9,000.*9\.0%/);
    assert.match(messages[0].text, /Workers AI Neurons: Used 1,250 \/ Remaining 8,750 \/ Limit 10,000 \(12\.5%\)/);
    const end = queries[0].end;
    assert.ok(Date.parse(end) >= startedAt);
    assert.ok(queries.every(query => query.end === end));
    assert.ok(messages[0].text.includes("As of " + end));
});

test("manual check validates the route, method, and credentials before making upstream calls", async t => {
    const {queries, messages} = mockServices(t);
    assert.equal((await manualCheck({path: "/missing"})).status, 404);
    const wrongMethod = await manualCheck({method: "GET"});
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.headers.get("Allow"), "POST");
    assert.equal((await manualCheck({env: ENV})).status, 503);
    assert.equal((await manualCheck({token: ""})).status, 401);
    const unauthorized = await manualCheck({token: "different-token"});
    assert.equal(unauthorized.status, 401);
    assert.equal(unauthorized.headers.get("WWW-Authenticate"), "Bearer");
    const noTelegram = await manualCheck({env: {...ENV, MANUAL_TRIGGER_TOKEN}});
    assert.equal(noTelegram.status, 503);
    assert.deepEqual(await noTelegram.json(), {error: "telegram_not_configured"});
    assert.deepEqual(queries, []);
    assert.deepEqual(messages, []);
});

test("a manual check does not send an empty report if all analytics datasets fail", async t => {
    const {messages} = mockServices(t, {
        unavailable: [
            "workersInvocationsAdaptive", "kvOperationsAdaptiveGroups", "d1AnalyticsAdaptiveGroups",
            "aiInferenceAdaptiveGroups", "r2OperationsAdaptiveGroups", "r2StorageAdaptiveGroups",
        ],
    });

    const response = await manualCheck();
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), {error: "analytics_unavailable"});
    assert.deepEqual(messages, []);
});

test("manual checks report a rejected delivery without returning provider details", async t => {
    const {messages} = mockServices(t, {notify: () => ({ok: false, description: "provider details"})});
    const response = await manualCheck();

    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), {error: "telegram_delivery_failed"});
    assert.equal(messages.length, 1);
    assert.equal(messages[0].channel, "telegram");
});
