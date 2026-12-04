const GRAPHQL_URL = "https://api.cloudflare.com/client/v4/graphql";
const BYTES_PER_GB = 1e9;
const R2_BILLING_DAYS = 30;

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
        peaks.reduce((sum, bytes) => sum + bytes, 0) / BYTES_PER_GB / R2_BILLING_DAYS,
        Math.max(0, ...peaks) / BYTES_PER_GB,
    ];
}

const DATASETS = [
    {
        name: "workersInvocationsAdaptive",
        fields: "sum { requests }",
        limit: 1,
        metrics: [["workers", "Workers requests", 100_000]],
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
    {
        name: "r2OperationsAdaptiveGroups",
        fields: "dimensions { actionType storageClass } sum { requests }",
        limit: 1_000,
        monthly: true,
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
        monthly: true,
        metrics: [
            ["r2_storage", "R2 storage estimate", 10, "GB-month"],
            ["r2_peak", "R2 monthly storage peak", null, "GB"],
        ],
        values: r2Storage,
    },
];

async function queryDataset(env, {name, fields, limit}, start, end) {
    const query = `query GetUsage($accountTag: String!, $start: Time!, $end: Time!) {
        viewer {
            accounts(filter: { accountTag: $accountTag }) {
                ${name}(limit: ${limit}, filter: { datetime_geq: $start, datetime_lt: $end }) {
                    ${fields}
                }
            }
        }
    }`;
    const response = await fetch(GRAPHQL_URL, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${env.CF_API_TOKEN}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({query, variables: {accountTag: env.CF_ACCOUNT_ID, start, end}}),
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

export async function fetchUsage(env, scheduledTime) {
    if (!env.CF_ACCOUNT_ID || !env.CF_API_TOKEN) {
        throw new Error("Configure CF_ACCOUNT_ID and CF_API_TOKEN");
    }

    // A UTC midnight run closes the ending day (and month, if applicable).
    const date = new Date(scheduledTime - 1).toISOString().slice(0, 10);
    const month = date.slice(0, 7);
    const end = new Date(scheduledTime).toISOString();
    const values = await Promise.allSettled(DATASETS.map(async dataset => {
        const startDate = dataset.monthly ? `${month}-01` : date;
        const rows = await queryDataset(env, dataset, `${startDate}T00:00:00.000Z`, end);
        return dataset.values(rows);
    }));

    const daily = [];
    const monthly = [];
    let unavailable = 0;
    for (const [index, dataset] of DATASETS.entries()) {
        const result = values[index];
        if (result.status === "rejected") {
            unavailable++;
            console.warn("Cloudflare analytics unavailable", {
                dataset: dataset.name,
                reason: result.reason?.message,
            });
        }
        const section = dataset.monthly ? monthly : daily;
        section.push(...dataset.metrics.map(([key, label, limit, unit], metricIndex) => ({
            key,
            label,
            limit,
            unit,
            used: result.status === "fulfilled" ? result.value[metricIndex] : null,
            period: dataset.monthly ? month : date,
        })));
    }

    return {date, month, asOf: end, daily, monthly, allUnavailable: unavailable === DATASETS.length};
}
