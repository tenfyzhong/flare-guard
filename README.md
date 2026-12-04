# Flare Guard

Flare Guard 是一个定时 Cloudflare Worker，用飞书群机器人或 Telegram Bot 推送免费额度日报与高用量告警。

| 周期 | 统计项目 |
| --- | --- |
| UTC 日 | Workers 请求、KV 读取 / 写入 / 删除 / 列表、D1 读取 / 写入行数 |
| UTC 月 | R2 Standard 存储估算与月内峰值、Class A / Class B 操作 |

每天北京时间 **07:50**（UTC 23:50）发送完整日报。每小时整点检查额度，任一统计项达到 **80%** 时发送告警。UTC 午夜的检查使用刚结束的一日，月初午夜也检查刚结束的一月。日报会标记采集失败的指标，其余指标仍可正常统计和告警。

日报和巡检共用一条 Cron 触发器，每小时第 0 分钟进行巡检，UTC 23:50 发日报。其他时间的第 50 分钟会直接退出。

R2 的免费存储额度是 **10 GB-month**。Worker 将每天各 Standard 桶的峰值相加，再按 30 天折算本月累计使用量。日报另列月内最高的单日桶峰值之和（GB）。桶峰值可能来自不同时间点，Analytics 数据也可能存在采样和延迟，余量以 Cloudflare 账单为准。[R2 计费](https://developers.cloudflare.com/r2/pricing/) · [R2 Analytics](https://developers.cloudflare.com/r2/platform/metrics-analytics/)

## GitHub Actions 自动部署

`.github/workflows/ci.yml` 在 PR 和分支更新时运行测试及 Wrangler dry-run。`main` 更新且测试通过后，工作流部署 `flare-guard`。在仓库的 GitHub Actions Secrets 中配置：

| Secret | 值 |
| --- | --- |
| `CLOUDFLARE_ACCOUNT_ID` | 目标 Cloudflare 账号 ID |
| `CLOUDFLARE_API_TOKEN` | 该账号的 Workers 部署令牌，有 Workers Scripts 写入、账号读取权限 |

账号 ID 也由工作流写入 Worker 的 `CF_ACCOUNT_ID` 变量。部署令牌仅供 GitHub Actions 使用。[Cloudflare GitHub Actions 文档](https://developers.cloudflare.com/workers/ci-cd/external-cicd/github-actions/)

### Worker 运行凭证

首次部署创建 Worker 后，在 Cloudflare 的 Worker Secrets 中配置以下值。分析令牌需要目标账号的 **Account Analytics Read** 权限。飞书和 Telegram 可以任选其一，也可以同时使用。

| 变量 | 用途 |
| --- | --- |
| `CF_API_TOKEN` | Cloudflare Analytics 只读令牌 |
| `FEISHU_WEBHOOK` | 飞书群自定义机器人 Webhook。用关键词校验时可填 `Cloudflare` |
| `TG_BOT_TOKEN` 和 `TG_CHAT_ID` | Telegram Bot 凭证和目标聊天，两项同时配置 |

配置 Secret 时可以使用 `npx wrangler secret put CF_API_TOKEN`，渠道变量使用相同命令。Worker 只处理定时触发，未启用公开访问地址。

### 可选告警去重

创建一个 KV namespace，把 ID 填入 `wrangler.toml` 的 `ALERT_KV` 绑定。常规告警按指标、UTC 周期和渠道各发一次。发送成功后才记录状态，失败的渠道可在下一小时重试。KV 采用最终一致性，并发触发时仍可能重复推送。未绑定 KV 时，每个仍达到阈值的小时都会提醒。日报独立发送。

## 本地验证

需要 Node.js 22.12 或更新版本。单元测试不会访问 Cloudflare 或发送实际消息。

```sh
npm ci
npm test
npm run check
```

如果要手动触发定时任务，复制 `.dev.vars.example` 为 `.dev.vars`，填写账号、分析令牌和接收渠道。启动 `npm run dev` 后，在另一个终端触发。手动触发会查询实际 Analytics，并按当前额度向已配置渠道发送消息。

```fish
set hourly_time (node -p 'new Date().setUTCMinutes(0, 0, 0)')
set daily_time (node -p 'const now = Date.now(); const t = new Date(now).setUTCHours(23, 50, 0, 0); t > now ? t - 86400000 : t')
curl -G --data-urlencode 'cron=0,50 * * * *' --data-urlencode "time=$hourly_time" 'http://localhost:8787/cdn-cgi/local/scheduled'
curl -G --data-urlencode 'cron=0,50 * * * *' --data-urlencode "time=$daily_time" 'http://localhost:8787/cdn-cgi/local/scheduled'
```
