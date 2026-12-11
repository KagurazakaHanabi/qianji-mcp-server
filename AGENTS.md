# AGENTS.md

本文件面向维护和修改本仓库的 AI 编码助手与开发者，说明架构边界、不可破坏的工程不变量、测试规范与排障路径。面向最终用户的安装和使用文档见 [README.md](./README.md)。

## 1. 项目概览

`qianji-mcp-server` 是一个基于钱迹（Qianji）私有 HTTP API 的本地 MCP Server（stdio 传输，Node.js >= 22.9，TypeScript ESM）。

- **运行时零多余依赖**：仅依赖 `@modelcontextprotocol/sdk` 与 `zod`；持久化使用 Node 内置 `node:sqlite`（无原生编译依赖）。
- **核心模式**：本地 SQLite 镜像承接列表查询、聚合统计、写台账与票面存根；上游私有接口负责登录、目录拉取、增量同步与 `bill/syncall` 写入。

## 2. 架构与模块边界

改动代码时必须尊重分层边界，不要跨层渗透业务逻辑：

```text
src/
├── core/
│   ├── protocol.ts      # 【唯一协议常量层】路由、线路域名、客户端画像、错误码、账单类型
│   ├── sign.ts          # 签名算法（reqidv2 / tok / 密码裸 MD5）
│   ├── errors.ts        # 统一 QianjiError / ContractError 与错误分类
│   ├── types.ts         # 领域模型与写回执类型
│   ├── currency.ts      # ISO 4217 最小单位表、取整与跨币种汇率折算
│   ├── localtime.ts     # 本地时区解析（系统时区 + QIANJI_TZ 覆盖）与 timezoneoffset 计算
│   ├── receipt.ts       # 小票金额/币种解析、行合计校验、SupportedCurrency 白名单
│   └── remark-style.ts  # 备注风格配置加载（mtime+size 热缓存）与别名整名替换
├── ports/
│   ├── qianji-port.ts   # 【唯一外部边界接口】QianjiPort（HTTP / Fixture 实现解耦）
│   └── http-adapter.ts  # HttpQianjiPort：组头、签名、自动重登、读换线、分页重试、错误映射
├── write/
│   └── payload.ts       # bill/syncall 报文构造（两层字符串化 + @@big:<digits>@@ 占位符）
├── normalize.ts         # 【唯一上游 JSON 契约层】大整数守卫 + 上游 JSON → 领域模型
├── mirror.ts            # SQLite 镜像：建表、账号绑定、同步锁、upsert/软删、聚合、写台账
├── services/
│   ├── qianji-service.ts # 后台同步编排、水位推进、目录按需就绪、查询与统计
│   └── write-service.ts  # 单笔写入、小票待结算、幂等认领、写后回读与对账
├── mcp/
│   └── server.ts        # 15 个 MCP 工具注册（strict schema、outputSchema、错误包装，无业务逻辑）
├── host-metadata.ts     # 供 MCP 宿主按消息上下文派生稳定 _meta["qianji/requestId"]
├── diagnostics.ts       # 只读脱敏外币诊断（仅 verify:live 使用）
├── config.ts            # 环境变量加载与校验
├── index.ts             # stdio 入口（stdout 归协议，stderr 打日志）
└── cli/
    ├── probe.ts         # 无凭证/带凭证协议探活
    └── verify-live.ts   # 真账号小批量联调与外币诊断
```

修改定位原则：
- 上游改域名/版本头/路由/错误码 → 只改 `src/core/protocol.ts` 与 `src/core/sign.ts`。
- 上游改响应字段名或结构 → 只改 `src/normalize.ts`（缺字段抛 `ContractError`，不要静默变空串）。
- 上游改写报文格式 → 只改 `src/write/payload.ts`。
- `src/mcp/server.ts` 只做参数校验、键解析、时间字符串转换和结果/错误包装，不直接拼 SQL 或发网络请求。

## 3. 不可破坏的核心不变量（Hard Invariants）

### 3.1 大整数 ID 全程字符串
- 上游账单 ID（19 位）和部分账本 ID（17–19 位）超过 `Number.MAX_SAFE_INTEGER`（`2^53 - 1`）。
- **解析**：上游响应必须走 `parseUpstreamJson()`（`src/normalize.ts`），在 `JSON.parse` 前把 ≥16 位裸整数转为字符串。
- **存储**：SQLite 中 `bills.id`、`books.id`、`*.book_id` 一律为 `TEXT`。
- **写入**：`bill/syncall` 要求 `id` / `bookid` 为 JSON **裸数字**，必须通过 `bigLiteral()` + `stringifyWithBigInts()`（`src/write/payload.ts`）序列化。
- 账单 ID 生成规则为 `epochMs × 10^6 + 序号`（`mirror.allocateBillId()`），进程内单调递增且持久化在 `meta.last_allocated_bill_id`。

### 3.2 金额与币种口径
- 上游 `money` 字段是**账户原币**金额，不是全局本位币；SQLite 统一以 `money_cents = Math.round(money * 100)` 存储。
- 多币种统计严禁直接跨币种相加，必须通过 `totalsByCurrency` 分币种输出；账单币种按 `src/mirror.ts` 的 `CURRENCY_EXPR` 推导：
  - 普通收支/其他：`extra.curr.ss` → `assetid` 账户币种 → `fromid` / `targetid` 账户币种 → `'未标注'`；
  - 普通转账（`BILL_TYPE.TRANSFER = 2`）与信用还款（`BILL_TYPE.CREDIT_REPAYMENT = 3`）：`extra.curr.ss` → `fromid` 转出账户币种 → `'未标注'`（**严禁**在转出账户缺失时回退到 `targetid` 币种，避免错标转出金额）。
- **信用账户判定与转账/还款口径**：
  - 账户是否为信用账户仅以资产大类 `assets.type === 2`（`isCreditAccount()`）判定，禁止使用含义未确认的 `stype`；`qianji_create_transfer` 的 `type: "credit_repayment"` 仅允许转入 `isCreditAccount === true` 的账户。
  - 普通转账、信用还款及其他非收支流水均不计入收支金额，且仅在 `dimension: "type"` 中输出分桶（`category`/`asset`/`day`/`month` 分桶仅含 `expense` / `income`）；被排除笔数通过总计与分币种的 `excludedByType`（`transfer` / `creditRepayment` / `other`）分别统计，三项之和等于 `excludedCount`。
- **币种白名单**：当前写入（收支/小票/转账/修改）及 `includeBaseEstimate` 本位币估值在 `src/core/receipt.ts`（`supportedCurrency`）和 `src/mcp/server.ts` 中显式限定为 `JPY`（0 位小数）和 `CNY`（2 位小数）。若未来扩展更多币种，需同步审查 `money_cents` 的 `×100` 精度假设（如 3 位小数币种）及 `printedCents()` / `MINOR_UNITS`。
- 跨币种普通账单的 `extra.curr` 由本服务按汇率表（`currency/listv2`，兑 CNY 基准）计算后提交，按目标币种最小单位取整；跨币种转账的 `bs/bv` 使用转出币种本身（非本位币），与官方客户端行为一致。

### 3.3 写入幂等、三态回执与绝不重复记账
- **稳定操作键**：MCP 层 5 个写工具均支持 `_meta["qianji/requestId"]`（优先）和参数 `requestId`（兜底）；两处均缺失、格式非法（`^[A-Za-z0-9._:-]{1,120}$`）或两处值不一致时，必须在写入前拒绝。
- **事务认领**：`mirror.claimWrite()` 在 `BEGIN IMMEDIATE` 事务内原子写入 `write_log` 与 `write_context`（保存 `input_hash`、账单摘要、修改字段）。
  - 已 `applied` 且同键同参 → 重放返回 `status: "applied", replayed: true`，绝不重发请求。
  - 同键不同操作或不同参数 → 拒绝并返回 `code: "request_id_conflict"`。
  - 缺少 `input_hash` 的旧台账记录 → 允许 `qianji_get_write` 查询，但拒绝重放（`request_id_unverifiable`）。
  - 仅在 `status === "failed"`（上游明确拒绝）时允许同键同参再次认领重试。
- **写请求绝不换线、绝不自动重试**：`HttpQianjiPort.billSync()` 必须传 `allowRotate: false` 且 `retryPage` 为空。
- **`unknown` 只查不重发**：写请求遇到超时、网络错误、HTTP 5xx、损坏 JSON（`contract`）或回包未明确确认目标 ID 时，状态记为 `unknown`。后续只能通过 `qianji_get_write` 触发 `verify()` / `reconcile()` 回读核对；删除对账必须看到上游删除记录（`deletedBillIds` 或 `status === 0`）。
- **写后回读不推进全局水位**：`verify()` 从 `log.createdAt - 300` 拉取游标核对目标 ID 与字段指纹（`billFingerprint`），只更新目标账单镜像，**绝对不能**调用 `advanceWatermarks()` 推进整库水位。

### 3.4 同步水位、跨进程锁与工具 Profile
- **水位推进**：仅在整轮翻页完整结束（`!page.hasMore`）时调用 `advanceWatermarks()` 并置 `meta.initial_sync_complete = "1"`。被 `maxPages` 截断或中途失败时保持旧水位（upsert 幂等），防止永久漏账。
- **后台同步与等待预算**：
  - 跨进程并发同步通过 `<dbPath>.sync.db` 的 SQLite `BEGIN IMMEDIATE` 锁互斥，进度持久化在 `meta.sync_job`。
  - 业务工具通过 `waitBriefly()` 默认等待 15 秒（单测可注入更短超时）；超时后同步继续在后台跑，工具返回 `isError: true` 且 `code: "syncing"`（附带 `jobId`、`retryAfterMs`、`nextCall`）。
  - 目录（`books` / `assets` / 按账本 `categories`）进度保存在 `meta.catalog_state`：新增小票/收支只等账户和目标账本分类，转账只等账本和账户，不阻塞等待全量账单；历史列表、统计、修改、删除需等 `initialSyncComplete`。
  - 分页拉取遇瞬时网络/超时/408/429/5xx 错误时，在同一水位和游标上最多尝试 3 次（换线共享该预算）；永久错误（如 400）立即失败。
- **工具 Profile**：`QIANJI_TOOL_PROFILE=daily` 暴露 13 个工具（隐藏 `qianji_probe` 与 `qianji_sync`），`full` 暴露全部 15 个工具。在 `daily` 模式下，写回执不能返回指向 `qianji_sync` 的 `nextCall`。

### 3.5 小票入账与跨币种待结算
- `qianji_record_receipt` 先校验票面总额、币种符号与明细行合计（除非 `itemization: "partial"`）。
- 票面原文存放在本地 `receipt_sources` 表。
- 票面币种 ≠ 账户币种且未传 `chargedAmount` 时，**不推送账单**，通过 `reserveReceipt()` 留存本地草稿并返回 `status: "awaiting_settlement"`；银行出账后使用原 `requestId` 补传 `chargedAmount` 完成入账。

### 3.6 协议纪律、账号隔离与隐私红线
- **stdio 纪律**：`src/index.ts` 中禁止向 `stdout` 打印任何非 MCP 协议帧内容；日志统一走 `process.stderr`。进程启动时不主动登录或联网。
- **凭证与账号隔离**：`utoken` 仅驻留内存不落库；密码哈希不进库、不进日志、不进 `QIANJI_TRACE_FILE`；`mirror.bindAccount(email)` 将镜像与 `sha256(email)` 绑定，防止不同账号共用同一数据库文件。
- **本地私有逆向资料**：协议逆向笔记、抓包插件和原始流量文件均保存在本地 `reverse/` 目录（已在 `.gitignore` 中忽略）。**严禁**将 `reverse/`、`_refs/`、`.env`、`data/` 或任何真实用户 ID、银行卡尾号、真实小票/账单数据、本机绝对路径提交进仓库。

## 4. 开发与测试工作流

### 常用命令

```bash
npm run typecheck                  # tsc -p tsconfig.json --noEmit
npm test                           # tsc -p tsconfig.test.json && node scripts/run-tests.mjs
npm run build                      # typecheck + tsc -p tsconfig.build.json → dist/
npm run probe                      # 假凭证探活上游协议与签名
QIANJI_VERIFY_LIVE=1 npm run verify:live   # 真账号 2 页只读联调 + 脱敏外币诊断（临时库，跑完即删）
QIANJI_VERIFY_LIVE=1 npm run verify:m1     # 真账号写路径自测（先完整同步，再写最小支出并立刻删掉）
```

### 测试架构与重要注意事项
- **全离线测试**：11 个测试文件（149 个用例）通过 `test/fixtures/*.json`、`test/support/fixture-port.ts`（`FixturePort`）和 MCP `InMemoryTransport` 覆盖全链路，禁止在单测中发起真实外网请求。
- **进程内运行器**：`npm test` 通过 `scripts/run-tests.mjs` 在**同一 Node 进程**内按顺序 `import()` 编译后的 `.build/test/*.test.js`（避免受限 Windows 沙箱中 `node --test` 派生子进程触发 `spawn EPERM`）。
- **编写新测试的强制规则**：因为所有测试文件共享同一进程，**每个测试文件的 `beforeEach` / `afterEach` 必须包裹在 `describe(...)` 块内**，严禁写顶层钩子，否则会污染其他测试文件；修改 `process.env`（如 `TZ`、`QIANJI_TZ`、`QIANJI_*`）或 `globalThis.fetch` 后必须在 `afterEach`/`finally` 中还原。

## 5. 协议故障排查速查

运行 `npm run probe` 定位上游状态：

| `probe` 输出 | 含义 | 处理方向 |
| --- | --- | --- |
| `ok: true` + `upstreamEc: 8888` | 通路与签名正常（仅假凭证被拒） | 协议可用，检查真实账号密码或网络 |
| `ok: false` + `kind: signature`（`400404`） | 签名算法或客户端画像失效 | 切换 `QIANJI_CLIENT_PROFILE` 或核对 `src/core/protocol.ts`、`src/core/sign.ts` |
| `ok: false` + `9002` | 请求参数或请求头形状变更 | 核对 `src/ports/http-adapter.ts` 与 `src/core/protocol.ts` |
| `ok: false` + `timeout` / `network` | 网络、DNS 或线路问题 | 检查网络或切换 `QIANJI_REGION` / `QIANJI_LINE` / `QIANJI_BASE_URL` |

## 6. 宿主集成参考

若宿主通过 MCP `tools/call` 的 `_meta["qianji/requestId"]` 传递确定性操作键，可复用 `src/host-metadata.ts`（编译后 `dist/host-metadata.js`）：

```ts
import { messageWriteCall } from "./dist/host-metadata.js";

const call = messageWriteCall(
  { conversationId: "chat:example", messageId: "123", ordinal: 1, tool: "record_receipt" },
  receiptArguments,
);
const result = await client.callTool(call);
```

- `writeMetadata()` 使用 `sha256(JSON.stringify([conversationId, messageId, ordinal, tool]))` 生成 `host-<hex>`，同一消息同一序号多次重试得到完全相同的键。
- 宿主也可以不走 `_meta`，直接把稳定键传入工具参数 `requestId`。

## 7. 待扩展范围（M2 及以后）

以下能力当前刻意未实现，扩展时需单独评估上游报文与幂等语义：
- 退款（`bill/refund2`）、报销（`baoxiao/*`）、批量导入（`billbatch/*`）、转账记录修改、账单标签管理。
- 资产余额调整、预算、分期管理。
- 除 `JPY` / `CNY` 之外的币种写入与本位币估值。
