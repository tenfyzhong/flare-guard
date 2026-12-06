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
const snapshot = (date, resourceField, resource, usageField, usage) => ({
    dimensions: {date, [resourceField]: resource},
    max: {[usageField]: usage},
});

function mockServices(t, {data = {}, unavailable = [], notify, mockTotal} = {}) {
    const defaults = {
        workersInvocationsAdaptive: [{sum: {requests: 60_000}}],
        pagesFunctionsInvocationsAdaptiveGroups: [],
        kvOperationsAdaptiveGroups: ["read", "write", "delete", "list"].map((actionType, index) =>
            operation(actionType, 100 + index)),
        d1AnalyticsAdaptiveGroups: [{sum: {rowsRead: 1_000_000, rowsWritten: 9_000}}],
        aiInferenceAdaptiveGroups: [{sum: {totalNeurons: 1_250}}],
        durableObjectsInvocationsAdaptiveGroups: [{sum: {requests: 2_000}}],
        durableObjectsPeriodicGroups: [{sum: {duration: 240.5, rowsRead: 4_000, rowsWritten: 500}}],
        durableObjectsSqlStorageGroups: [
            snapshot("2026-12-03", "namespaceId", "a", "storedBytes", 4e9),
            snapshot("2026-12-04", "namespaceId", "a", "storedBytes", 2e9),
            snapshot("2026-12-04", "namespaceId", "b", "storedBytes", 1e9),
        ],
        kvStorageAdaptiveGroups: [snapshot("2026-12-04", "namespaceId", "a", "byteCount", 0.5e9)],
        d1StorageAdaptiveGroups: [snapshot("2026-12-04", "databaseId", "a", "databaseSizeBytes", 0.4e9)],
        queueMessageOperationsAdaptiveGroups: [{count: 2_000, sum: {billableOperations: 4_000}}],
        hyperdriveQueriesAdaptiveGroups: [{count: 6_000}],
        browserRenderingBrowserTimeUsageAdaptiveGroups: [{sum: {totalSessionDurationMs: 120_000}}],
        workflowsAdaptiveGroups: [{sum: {allStepCount: 200}}],
        vectorizeV2StorageAdaptiveGroups: [
            snapshot("2026-12-04", "indexName", "docs", "storedVectorDimensions", 1_000),
        ],
        workersBuildsBuildMinutesAdaptiveGroups: [{sum: {buildMinutes: 200.25}}],
        imagesUniqueTransformationsAccumulatedSinceStartOfMonth: [{date: "2026-12-03", transformations: 400}],
        mediaUniqueTransformationsAccumulatedSinceStartOfMonth: [],
        aiSearchSemanticQueriesAdaptiveGroups: [{count: 50}],
        aiSearchFulltextQueriesAdaptiveGroups: [{count: 150}],
        aiSearchIngestionTokensAdaptiveGroups: [{sum: {tokens: 500_000}}],
        aiSearchImageProcessingTokensAdaptiveGroups: [{sum: {tokens: 100_000}}],
        aiSearchStorageAdaptiveGroups: [{sum: {byteHours: 720e9}}],
        pipelinesSinkAdaptiveGroups: [{sum: {uncompressedBytesWritten: 0.2e9}}],
        r2CatalogDataOperationsAdaptiveGroups: [{count: 25_000}],
        r2CatalogTableMaintenanceAdaptiveGroups: [{
            sum: {inputBytes: 3e9, outputBytes: 2e9, filesProcessed: 250_000},
        }],
        realtimeKitUsageAdaptiveGroups: [{
            sum: {mediaMinutes: 100, audioMinutes: 200, exportMinutes: 10, exportAudioMinutes: 5},
        }],
        workersAnalyticsEngineAdaptiveGroups: [{count: 3_000}],
        aiGatewaySizeAdaptiveGroups: [snapshot("2026-12-04", "gateway", "a", "rows", 2_000)],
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
    const metrics = mockTotal === undefined ? defaults : JSON.parse(JSON.stringify(defaults, (key, value) =>
        typeof value === "number" ? mockTotal : value));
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
            if (dataset === "r2CatalogTableMaintenanceAdaptiveGroups") {
                assert.match(body.query, /jobType: "compaction", success: 1/);
            }
            queries.push({dataset, ...body.variables});
            if (unavailable === "all" || unavailable.includes(dataset)) {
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
    const feishu = messages.filter(message => message.channel === "feishu");
    const telegram = messages.filter(message => message.channel === "telegram");
    assert.equal(feishu.length, 1);
    const {text} = feishu[0];
    assert.equal(telegram.map(message => message.text).join("\n"), text);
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

    assert.equal(new Set(queries.map(({dataset}) => dataset)).size, queries.length);
    assert.ok(queries.filter(query => "end" in query).every(query => query.end === "2026-12-04T23:00:00.000Z"));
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
    assert.ok(queries.some(({dataset}) => dataset === "aiInferenceAdaptiveGroups"));
    assert.deepEqual(messages, []);
});

test("the daily report covers additional developer products and identifies unavailable quota meters", async t => {
    const {messages, queries} = mockServices(t, {data: {
        pagesFunctionsInvocationsAdaptiveGroups: [{sum: {requests: 15_000}}],
    }});
    await run(DAILY);

    assert.equal(messages.length, 1);
    const {text} = messages[0];
    assert.match(text, /Workers requests.*75,000.*25,000.*75\.0%/);
    assert.match(text, /Durable Objects requests \(estimate\).*2,000.*98,000.*100,000/);
    assert.match(text, /Durable Objects duration.*240\.500 GB-s.*13,000\.000 GB-s/);
    assert.match(text, /Durable Objects rows read.*4,000.*5,000,000/);
    assert.match(text, /Durable Objects rows written.*500.*100,000/);
    assert.match(text, /Durable Objects SQLite storage.*3\.000 GB.*2\.000 GB.*5\.000 GB/);
    assert.match(text, /KV storage.*0\.500 GB.*1\.000 GB/);
    assert.match(text, /D1 storage.*0\.400 GB.*5\.000 GB/);
    assert.match(text, /Queues billable operations.*4,000.*6,000.*10,000/);
    assert.match(text, /Hyperdrive queries.*6,000.*94,000.*100,000/);
    assert.match(text, /Browser Run time.*120\.000 s.*600\.000 s/);
    assert.match(text, /Workflows steps.*200.*3,000/);
    assert.match(text, /Vectorize stored dimensions.*1,000.*5,000,000/);
    assert.match(text, /Workers Builds time.*200\.250 min.*3,000\.000 min/);
    assert.match(text, /Images unique transformations.*400.*5,000/);
    assert.match(text, /AI Search semantic queries.*50.*1,000/);
    assert.match(text, /AI Search full-text queries.*150.*1,000/);
    assert.match(text, /AI Search ingestion tokens.*600,000.*5,000,000/);
    assert.match(text, /AI Search storage.*1\.000 GB-month.*10\.000 GB-month/);
    assert.match(text, /Pipelines sink delivery.*0\.200 GB.*50\.000 GB/);
    assert.match(text, /Basin Catalog operations.*25,000.*1,000,000/);
    assert.match(text, /Basin Catalog compaction data.*5\.000 GB.*10\.000 GB/);
    assert.match(text, /Basin Catalog compaction objects.*250,000.*1,000,000/);
    assert.match(text, /RealtimeKit audio-only participant time.*200\.000 min.*10,000\.000 min/);
    assert.match(text, /RealtimeKit audio\/video participant time.*100\.000 min.*10,000\.000 min/);
    assert.match(text, /RealtimeKit audio\/video export time.*10\.000 min.*100\.000 min/);
    assert.match(text, /RealtimeKit audio-only export time.*5\.000 min.*100\.000 min/);
    assert.match(text, /Analytics Engine data points written.*3,000.*100,000/);
    assert.match(text, /AI Gateway stored logs.*2,000.*100,000/);
    assert.match(text, /Vectorize queried dimensions.*unavailable/);
    assert.match(text, /Observability ingestion.*unavailable/);
    assert.match(text, /Pages builds.*unavailable/);
    const byDataset = Object.fromEntries(queries.map(query => [query.dataset, query]));
    assert.equal(byDataset.durableObjectsPeriodicGroups.start, "2026-12-04T00:00:00.000Z");
    assert.equal(byDataset.durableObjectsSqlStorageGroups.start, "2026-12-03T00:00:00.000Z");
    assert.equal(byDataset.workersBuildsBuildMinutesAdaptiveGroups.start, "2026-12-01T00:00:00.000Z");
    assert.equal(byDataset.imagesUniqueTransformationsAccumulatedSinceStartOfMonth.date, "2026-12-04");
    assert.equal(byDataset.imagesUniqueTransformationsAccumulatedSinceStartOfMonth.month, "2026-12-01");
});

test("an hourly check alerts at a new limit and leaves a missing storage sample unavailable", async t => {
    const {messages} = mockServices(t, {data: {
        queueMessageOperationsAdaptiveGroups: [{sum: {billableOperations: 8_000}}],
        durableObjectsPeriodicGroups: [{sum: {duration: 10_400, rowsRead: 10, rowsWritten: 79_999}}],
        durableObjectsSqlStorageGroups: [],
    }});
    await run(HOURLY);
    assert.equal(messages.length, 1);
    assert.match(messages[0].text, /Queues billable operations.*8,000.*80\.0%/);
    assert.match(messages[0].text, /Durable Objects duration.*10,400\.000 GB-s.*80\.0%/);
    assert.doesNotMatch(messages[0].text, /Durable Objects rows written|SQLite storage/);

    const response = await manualCheck();
    assert.equal(response.status, 200);
    assert.match(messages[1].text, /Durable Objects SQLite storage: unavailable.*5\.000 GB/);
    assert.match(messages[1].text, /Queues billable operations.*8,000/);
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
    assert.deepEqual(queries.filter(query => query.dataset === "imagesUniqueTransformationsAccumulatedSinceStartOfMonth")
        .map(({month, date}) => [month, date]), [["2026-12-01", "2026-12-31"], ["2027-01-01", "2027-01-01"]]);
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
    assert.equal(messages.slice(4).filter(({text}) => /Daily Report/.test(text)).length, 2);
    assert.ok(messages.slice(4).every(({text}) => !text.includes("High Usage Alert")));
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

test("the daily report hides zero metrics across all usage groups", async t => {
    const {messages} = mockServices(t, {data: {
        aiInferenceAdaptiveGroups: [],
        vectorizeV2StorageAdaptiveGroups: [
            snapshot("2026-12-04", "indexName", "docs", "storedVectorDimensions", 0),
        ],
        r2OperationsAdaptiveGroups: [],
        r2StorageAdaptiveGroups: [],
    }});
    await run(DAILY);

    const {text} = messages[0];
    assert.doesNotMatch(text, /Workers AI Neurons|Vectorize stored dimensions|R2 Class [AB]|R2 storage estimate|R2 monthly storage peak/);
    assert.match(text, /Workers requests.*60,000/);
    assert.match(text, /KV storage.*0\.500 GB/);
    assert.match(text, /AI Search semantic queries.*50/);
});

test("the daily report omits empty usage groups when all measured usage is zero", async t => {
    const {messages} = mockServices(t, {mockTotal: 0});
    await run(DAILY);

    assert.equal(messages.length, 1);
    const {text} = messages[0];
    assert.match(text, /Daily Report/);
    assert.match(text, /No nonzero usage recorded\./);
    assert.doesNotMatch(text, /Daily usage|Storage and occupancy estimates|Monthly usage|Workers requests|R2 monthly storage peak/);
    assert.match(text, /Quotas without a verified usage meter/);
});

test("a failed Pages query leaves the shared request quota unavailable instead of reporting a partial total", async t => {
    const {messages} = mockServices(t, {unavailable: ["pagesFunctionsInvocationsAdaptiveGroups"]});
    await run(DAILY);

    assert.match(messages[0].text, /Workers requests.*unavailable \(limit 100,000\)/);
    assert.match(messages[0].text, /Workers AI Neurons: Used 1,250/);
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

test("a manual check sends one timestamped snapshot to Telegram with zero-usage metrics omitted", async t => {
    const {queries, messages} = mockServices(t, {
        data: {
            workersInvocationsAdaptive: [{sum: {requests: 9_000}}],
            kvOperationsAdaptiveGroups: [],
            r2OperationsAdaptiveGroups: [],
        },
        unavailable: ["kvStorageAdaptiveGroups"],
    });
    const startedAt = Date.now();
    const response = await manualCheck();

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {status: "sent"});
    assert.ok(queries.some(({dataset}) => dataset === "aiInferenceAdaptiveGroups"));
    assert.ok(messages.every(({channel}) => channel === "telegram"));
    const report = messages.map(({text}) => text).join("\n");
    assert.equal(report.match(/Cloudflare Free Tier Usage Report/g)?.length, 1);
    assert.match(report, /Workers requests.*9,000.*9\.0%/);
    assert.doesNotMatch(report, /KV reads|KV writes|KV deletes|KV list operations|R2 Class [AB]/);
    assert.match(report, /KV storage: unavailable/);
    assert.match(report, /Workers AI Neurons: Used 1,250 \/ Remaining 8,750 \/ Limit 10,000 \(12\.5%\)/);
    const end = queries[0].end;
    assert.ok(Date.parse(end) >= startedAt);
    assert.ok(queries.filter(query => "end" in query).every(query => query.end === end));
    assert.ok(report.includes("As of " + end));
});

test("a manual check sends a short report when all measured usage is zero", async t => {
    const {messages} = mockServices(t, {mockTotal: 0});
    const response = await manualCheck();

    assert.equal(response.status, 200);
    assert.equal(messages.length, 1);
    const {text} = messages[0];
    assert.match(text, /No nonzero usage recorded\./);
    assert.doesNotMatch(text, /Daily usage|Storage and occupancy estimates|Monthly usage|Workers requests/);
});

test("large Telegram reports are delivered in order within Telegram's message limit", async t => {
    const {messages} = mockServices(t, {
        mockTotal: 1e16,
        notify: () => ({ok: messages.at(-1).text.length <= 4_096}),
    });
    const response = await manualCheck();

    assert.equal(response.status, 200);
    assert.ok(messages.length > 1);
    assert.ok(messages.every(({channel, text}) => channel === "telegram" && text.length <= 4_096));
    assert.match(messages[0].text, /Cloudflare Free Tier Usage Report/);
    assert.match(messages.at(-1).text, /RealtimeKit raw RTP export/);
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
    const {messages} = mockServices(t, {unavailable: "all"});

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
