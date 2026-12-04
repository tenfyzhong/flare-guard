const GRAPHQL_URL = "https://api.cloudflare.com/client/v4/graphql";
const BYTES_PER_GB = 1e9;
const STORAGE_BILLING_DAYS = 30;
const MS_PER_DAY = 86_400_000;
const MAX_ANALYTICS_CONNECTIONS = 6;

const CLASS_A = new Set([
    "listbuckets", "putbucket", "listobjects", "putobject", "copyobject",
    "completemultipartupload", "createmultipartupload", "lifecyclestoragetiertransition",
    "listmultipartuploads", "uploadpart", "uploadpartcopy", "listparts",
    "putbucketencryption", "putbucketcors", "putbucketlifecycleconfiguration",
]);
const CLASS_B = new Set([
    "headbucket", "headobject", "getobject", "usagesummary", "getbucketencryption",
    "getbucketlocation", "getbucketcors", "getbucketlifecycleconfiguration",
]);

function number(value) {
    if (!Number.isFinite(value) || value < 0) throw new Error("Invalid analytics value");
    return value;
}

function total(rows, field) {
    return rows.reduce((sum, row) => sum + number(row.sum[field]), 0);
}

function countDataset(name, metric, options = {}) {
    return {
        name, fields: "count", limit: 1, metrics: [metric],
        values: rows => [rows.reduce((sum, row) => sum + number(row.count), 0)],
        ...options,
    };
}

function sumDataset(name, fields, metrics, {divisor = 1, ...options} = {}) {
    return {
        name, fields: "sum { " + fields.join(" ") + " }", limit: 1, metrics,
        values: rows => fields.map(field => total(rows, field) / divisor),
        ...options,
    };
}

function storageDataset(name, resource, field, metric, divisor = 1) {
    return {
        name, fields: "dimensions { date " + resource + " } max { " + field + " }",
        limit: 1_000, metrics: [metric], window: "snapshot",
        values(rows) {
            if (rows.length === 0) return [null];
            // The API returns one peak per resource per day. Sum only the latest sampled day.
            const latest = rows.reduce((date, row) => {
                const sample = row.dimensions.date;
                if (!/^\d{4}-\d{2}-\d{2}$/.test(sample)) throw new Error("Invalid storage sample date");
                return sample > date ? sample : date;
            }, "");
            return [rows.reduce((bytes, row) => bytes + (row.dimensions.date === latest
                ? number(row.max[field]) : 0), 0) / divisor];
        },
    };
}

function isStandard(storageClass) {
    // Some bucket-level operations have no object storage class.
    return !storageClass || storageClass.toLowerCase() === "standard";
}

function kvUsage(rows) {
    const usage = new Map();
    for (const {dimensions, sum} of rows) {
        const {actionType} = dimensions;
        usage.set(actionType, (usage.get(actionType) ?? 0) + number(sum.requests));
    }
    return ["read", "write", "delete", "list"].map(action => usage.get(action) ?? 0);
}

function r2Operations(rows) {
    const usage = [0, 0];
    for (const {dimensions, sum} of rows) {
        if (!isStandard(dimensions.storageClass)) continue;
        const action = dimensions.actionType.toLowerCase();
        if (CLASS_A.has(action)) usage[0] += number(sum.requests);
        if (CLASS_B.has(action)) usage[1] += number(sum.requests);
    }
    return usage;
}

function r2Storage(rows) {
    const dailyPeaks = new Map();
    for (const {dimensions, max} of rows) {
        if (!isStandard(dimensions.storageClass)) continue;
        if (!dimensions.date) throw new Error("Missing R2 storage sample date");
        const bytes = number(max.payloadSize ?? 0) + number(max.metadataSize ?? 0);
        dailyPeaks.set(dimensions.date, (dailyPeaks.get(dimensions.date) ?? 0) + bytes);
    }
    const peaks = [...dailyPeaks.values()];
    return [
        peaks.reduce((sum, bytes) => sum + bytes, 0) / BYTES_PER_GB / STORAGE_BILLING_DAYS,
        Math.max(0, ...peaks) / BYTES_PER_GB,
    ];
}

const DATASETS = [
    {
        name: "workersInvocationsAdaptive",
        fields: "sum { requests }",
        limit: 1,
        additionalSources: ["pagesFunctionsInvocationsAdaptiveGroups"],
        metrics: [["workers", "Workers requests (incl. Pages Functions)", 100_000]],
        values: rows => [total(rows, "requests")],
    },
    {
        name: "kvOperationsAdaptiveGroups",
        fields: "dimensions { actionType } sum { requests }",
        limit: 1_000,
        metrics: [
            ["kv_read", "KV reads", 100_000],
            ["kv_write", "KV writes", 1_000],
            ["kv_delete", "KV deletes", 1_000],
            ["kv_list", "KV list operations", 1_000],
        ],
        values: kvUsage,
    },
    {
        name: "d1AnalyticsAdaptiveGroups",
        fields: "sum { rowsRead rowsWritten }",
        limit: 1,
        metrics: [
            ["d1_read", "D1 rows read", 5_000_000],
            ["d1_write", "D1 rows written", 100_000],
        ],
        values: rows => [total(rows, "rowsRead"), total(rows, "rowsWritten")],
    },
    {
        name: "aiInferenceAdaptiveGroups",
        fields: "sum { totalNeurons }",
        limit: 1,
        metrics: [["ai_neurons", "Workers AI Neurons", 10_000]],
        values: rows => [total(rows, "totalNeurons")],
    },
    sumDataset("durableObjectsInvocationsAdaptiveGroups", ["requests"], [
        ["do_requests", "Durable Objects requests (estimate)", 100_000],
    ]),
    sumDataset("durableObjectsPeriodicGroups", ["duration", "rowsRead", "rowsWritten"], [
        ["do_duration", "Durable Objects duration", 13_000, "GB-s"],
        ["do_rows_read", "Durable Objects rows read", 5_000_000],
        ["do_rows_written", "Durable Objects rows written", 100_000],
    ]),
    sumDataset("queueMessageOperationsAdaptiveGroups", ["billableOperations"], [
        ["queues_operations", "Queues billable operations", 10_000],
    ]),
    countDataset("hyperdriveQueriesAdaptiveGroups", ["hyperdrive", "Hyperdrive queries", 100_000]),
    sumDataset("browserRenderingBrowserTimeUsageAdaptiveGroups", ["totalSessionDurationMs"], [
        ["browser_time", "Browser Run time", 600, "s"],
    ], {divisor: 1_000}),
    sumDataset("workflowsAdaptiveGroups", ["allStepCount"], [
        ["workflow_steps", "Workflows steps (estimate)", 3_000],
    ]),
    countDataset("workersAnalyticsEngineAdaptiveGroups", [
        "analytics_engine_writes", "Analytics Engine data points written", 100_000,
    ]),
    storageDataset("durableObjectsSqlStorageGroups", "namespaceId", "storedBytes", [
        "do_storage", "Durable Objects SQLite storage", 5, "GB",
    ], BYTES_PER_GB),
    storageDataset("kvStorageAdaptiveGroups", "namespaceId", "byteCount", [
        "kv_storage", "KV storage", 1, "GB",
    ], BYTES_PER_GB),
    storageDataset("d1StorageAdaptiveGroups", "databaseId", "databaseSizeBytes", [
        "d1_storage", "D1 storage", 5, "GB",
    ], BYTES_PER_GB),
    storageDataset("vectorizeV2StorageAdaptiveGroups", "indexName", "storedVectorDimensions", [
        "vectorize_storage", "Vectorize stored dimensions", 5_000_000,
    ]),
    storageDataset("aiGatewaySizeAdaptiveGroups", "gateway", "rows", [
        "ai_gateway_logs", "AI Gateway stored logs (legacy estimate)", 100_000,
    ]),
    {
        name: "r2OperationsAdaptiveGroups",
        fields: "dimensions { actionType storageClass } sum { requests }",
        limit: 1_000,
        window: "monthly",
        metrics: [
            ["r2_class_a", "R2 Class A", 1_000_000],
            ["r2_class_b", "R2 Class B", 10_000_000],
        ],
        values: r2Operations,
    },
    {
        name: "r2StorageAdaptiveGroups",
        fields: "dimensions { date bucketName storageClass } max { payloadSize metadataSize }",
        limit: 10_000,
        window: "monthly",
        metrics: [
            ["r2_storage", "R2 storage estimate", 10, "GB-month"],
            ["r2_peak", "R2 monthly storage peak", null, "GB"],
        ],
        values: r2Storage,
    },
    sumDataset("workersBuildsBuildMinutesAdaptiveGroups", ["buildMinutes"], [
        ["build_minutes", "Workers Builds time", 3_000, "min"],
    ], {window: "monthly"}),
    {
        name: "imagesUniqueTransformationsAccumulatedSinceStartOfMonth",
        additionalSources: ["mediaUniqueTransformationsAccumulatedSinceStartOfMonth"],
        fields: "transformations", limit: 1, window: "monthlySample",
        metrics: [["images_transformations", "Images unique transformations (incl. media)", 5_000]],
        values: rows => [rows.reduce((sum, row) => sum + number(row.transformations), 0)],
    },
    countDataset("aiSearchSemanticQueriesAdaptiveGroups", [
        "ai_search_semantic", "AI Search semantic queries", 1_000,
    ], {window: "monthly"}),
    countDataset("aiSearchFulltextQueriesAdaptiveGroups", [
        "ai_search_fulltext", "AI Search full-text queries", 1_000,
    ], {window: "monthly"}),
    sumDataset("aiSearchIngestionTokensAdaptiveGroups", ["tokens"], [
        ["ai_search_ingestion", "AI Search ingestion tokens", 5_000_000],
    ], {window: "monthly", additionalSources: ["aiSearchImageProcessingTokensAdaptiveGroups"]}),
    sumDataset("aiSearchStorageAdaptiveGroups", ["byteHours"], [
        ["ai_search_storage", "AI Search storage (estimate)", 10, "GB-month"],
    ], {window: "monthly", divisor: BYTES_PER_GB * 24 * STORAGE_BILLING_DAYS}),
    sumDataset("pipelinesSinkAdaptiveGroups", ["uncompressedBytesWritten"], [
        ["pipelines_sink", "Pipelines sink delivery", 50, "GB"],
    ], {window: "monthly", divisor: BYTES_PER_GB}),
    countDataset("r2CatalogDataOperationsAdaptiveGroups", [
        "catalog_operations", "Basin Catalog operations (estimate)", 1_000_000,
    ], {window: "monthly"}),
    {
        name: "r2CatalogTableMaintenanceAdaptiveGroups",
        fields: "sum { inputBytes outputBytes filesProcessed }",
        limit: 1, window: "monthly", filter: 'jobType: "compaction", success: 1',
        metrics: [
            ["catalog_compaction_gb", "Basin Catalog compaction data (estimate)", 10, "GB"],
            ["catalog_compaction_objects", "Basin Catalog compaction objects (estimate)", 1_000_000],
        ],
        values: rows => [
            (total(rows, "inputBytes") + total(rows, "outputBytes")) / BYTES_PER_GB,
            total(rows, "filesProcessed"),
        ],
    },
    sumDataset("realtimeKitUsageAdaptiveGroups", ["audioMinutes", "mediaMinutes", "exportMinutes", "exportAudioMinutes"], [
        ["rtk_audio", "RealtimeKit audio-only participant time", 10_000, "min"],
        ["rtk_video", "RealtimeKit audio/video participant time", 10_000, "min"],
        ["rtk_export_video", "RealtimeKit audio/video export time", 100, "min"],
        ["rtk_export_audio", "RealtimeKit audio-only export time", 100, "min"],
    ], {window: "monthly"}),
];

async function queryDataset({CF_API_TOKEN, CF_ACCOUNT_ID}, {name, fields, limit, filter, window}, {date, month, end, snapshotStart}) {
    const monthlySample = window === "monthlySample";
    const timeParams = monthlySample ? "$month: Date!, $date: Date!" : "$start: Time!, $end: Time!";
    const timeFilter = monthlySample ? "date_geq: $month, date_leq: $date" : "datetime_geq: $start, datetime_lt: $end";
    const predicates = filter ? timeFilter + ", " + filter : timeFilter;
    const ordering = monthlySample ? ", orderBy: [date_DESC]" : "";
    const start = window === "snapshot" ? snapshotStart : (window === "monthly" ? month + "-01" : date) + "T00:00:00.000Z";
    const variables = monthlySample ? {month: month + "-01", date} : {start, end};
    const query = `query GetUsage($accountTag: String!, ${timeParams}) {
        viewer {
            accounts(filter: { accountTag: $accountTag }) {
                ${name}(limit: ${limit}, filter: { ${predicates} }${ordering}) {
                    ${fields}
                }
            }
        }
    }`;
    const response = await fetch(GRAPHQL_URL, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${CF_API_TOKEN}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({query, variables: {accountTag: CF_ACCOUNT_ID, ...variables}}),
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`HTTP ${response.status}`);
    }
    const {data, errors} = await response.json();
    if (errors?.length) throw new Error("GraphQL returned errors");
    const rows = data?.viewer?.accounts?.[0]?.[name];
    if (!Array.isArray(rows)) throw new Error("No account dataset");
    if (limit > 1 && rows.length >= limit) throw new Error("Dataset reached the result limit");
    return rows;
}

async function readQuota(env, dataset, dates) {
    const rows = await queryDataset(env, dataset, dates);
    for (const name of dataset.additionalSources ?? []) {
        rows.push(...await queryDataset(env, {...dataset, name}, dates));
    }
    return dataset.values(rows);
}

export async function fetchUsage(env, scheduledTime) {
    if (!env.CF_ACCOUNT_ID || !env.CF_API_TOKEN) {
        throw new Error("Configure CF_ACCOUNT_ID and CF_API_TOKEN");
    }

    // A UTC midnight run closes the ending day (and month, if applicable).
    const date = new Date(scheduledTime - 1).toISOString().slice(0, 10);
    const month = date.slice(0, 7);
    const end = new Date(scheduledTime).toISOString();
    const snapshotStart = new Date(Date.parse(date) - MS_PER_DAY).toISOString();
    const dates = {date, month, end, snapshotStart};
    const usage = {date, month, asOf: end, daily: [], monthly: [], snapshot: []};
    for (let offset = 0; offset < DATASETS.length; offset += MAX_ANALYTICS_CONNECTIONS) {
        const batch = DATASETS.slice(offset, offset + MAX_ANALYTICS_CONNECTIONS);
        const values = await Promise.allSettled(batch.map(dataset => readQuota(env, dataset, dates)));
        for (const [index, dataset] of batch.entries()) {
            const result = values[index];
            if (result.status === "rejected") {
                console.warn("Cloudflare analytics unavailable", {
                    dataset: dataset.name,
                    reason: result.reason?.message,
                });
            }
            const monthly = dataset.window === "monthly" || dataset.window === "monthlySample";
            const section = monthly ? usage.monthly : dataset.window === "snapshot" ? usage.snapshot : usage.daily;
            section.push(...dataset.metrics.map(([key, label, limit, unit], metricIndex) => ({
                key,
                label,
                limit,
                unit,
                used: result.status === "fulfilled" ? result.value[metricIndex] : null,
                period: monthly ? month : date,
            })));
        }
    }

    const allUnavailable = [...usage.daily, ...usage.monthly, ...usage.snapshot].every(({used}) => used === null);
    return {...usage, allUnavailable};
}
