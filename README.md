# qianji-mcp-server

钱迹（Qianji）的本地 **MCP Server**。连接 Claude Desktop、Cursor、Codex 等支持 MCP 的客户端后，可以直接用自然语言查账单、看分类/多币种统计、拍小票入账，或完成单笔收支、转账、修改与删除。

> [!WARNING]
> **非官方项目**：钱迹没有公开 HTTP API，也没有官方 MCP。本项目基于第三方公开实现的协议整理与线上实测构建，可能随官方客户端升级而失效。请仅用于个人账号自用与学习，切勿用于代他人查询或对外托管服务。

> [!IMPORTANT]
> **币种支持范围**：当前所有写入工具（小票入账、手工收支、转账、修改）与统计中的本位币参考估值**仅允许 `JPY` 和 `CNY`**；使用其他币种账户或本位币时会直接返回参数错误。只读账单列表与按币种分组统计仍可展示其他原币种。

---

## 核心特性

- **本地 SQLite 镜像**：读查询和统计在本地完成，响应快、支持离线查看状态；首次查询自动在后台同步数据。
- **小票入账与跨币种结算**：保存票面原币、明细与行合计校验；跨币种消费在银行未出账前可先存为本地待结算草稿，出账后补实扣金额完成入账。
- **写入幂等防重账**：所有写工具强制要求稳定操作键（`requestId`），网络超时返回 `unknown` 时只回读对账、不盲目重发。
- **多地区线路与热更新备注**：对应官方客户端的地区/线路配置；支持自定义商户与商品别名缩写，修改配置无需重启。
- **零原生编译依赖**：使用 Node.js 内置 `node:sqlite`，安装即用。

---

## 快速开始

### 1. 环境要求

需要 **Node.js >= 22.9**（使用了内置 `node:sqlite` 与 `--env-file-if-exists`）。

### 2. 安装与构建

```bash
npm install --ignore-scripts --no-audit --no-fund
npm run build
```

> 本项目没有任何必须执行的安装脚本，附加 `--ignore-scripts` 可兼容受限环境。

### 3. 生成密码哈希（推荐）

钱迹登录接口接收密码的 **32 位小写裸 MD5**。建议在配置中填写 `QIANJI_PWD_HASH`，避免配置文件出现明文密码：

```bash
# macOS / Linux
printf '%s' '你的密码' | md5sum

# Windows PowerShell
[BitConverter]::ToString([Security.Cryptography.MD5]::Create().ComputeHash(
  [Text.Encoding]::UTF8.GetBytes('你的密码'))).Replace('-','').ToLower()
```

### 4. 接入 MCP 客户端

以 Claude Desktop / Cursor / Claude Code（stdio 模式）为例：

```json
{
  "mcpServers": {
    "qianji": {
      "command": "node",
      "args": ["/path/to/qianji-mcp-server/dist/index.js"],
      "env": {
        "QIANJI_EMAIL": "you@example.com",
        "QIANJI_PWD_HASH": "0123456789abcdef0123456789abcdef",
        "QIANJI_DB": "/path/to/qianji-mcp-server/data/qianji.db"
      }
    }
  }
}
```

- 路径请替换为本机绝对路径（Windows 下使用正斜杠 `/` 或双反斜杠 `\\` 均可）。
- 服务仅提供 stdio 传输，不监听网络端口，也不支持多租户；请勿直接暴露到公网。

---

## 可用工具

默认（`QIANJI_TOOL_PROFILE=full`）公开 **15 个工具**；设为 `daily` 时公开 **13 个日常工具**（隐藏 `qianji_probe` 和 `qianji_sync`，保留离线可用的 `qianji_status`）。

| 分类 | 工具 | 说明 |
| --- | --- | --- |
| 目录搜索 | `qianji_list_books` | 搜索账本，返回 `bookId` 与配置的默认账本 |
| 目录搜索 | `qianji_search_categories` | 按账本、收支类型和关键词搜索分类，返回 `categoryId` 与层级路径 |
| 目录搜索 | `qianji_search_accounts` | 搜索账户，返回 `accountId`、币种与可用余额（默认隐藏归档账户） |
| 记账写入 | `qianji_record_receipt` | 从消费小票记一笔支出，保存票面总额、币种与明细（支持跨币种待结算） |
| 记账写入 | `qianji_create_bill` | 手工记一笔收入或支出，金额为账户原币十进制字符串 |
| 记账写入 | `qianji_create_transfer` | 默认 `type="transfer"` 记普通转账；`type="credit_repayment"` 记信用还款，仅限转入信用账户。跨币种时转出和实际到账金额均必填。 |
| 记账写入 | `qianji_update_bill` | 按 `{ billId, changes }` 局部修改已有收支账单 |
| 记账写入 | `qianji_delete_bill` | 删除已核对的账单并返回删除前摘要 |
| 回执查询 | `qianji_get_write` | 按 `requestId` 查询单笔写入或待结算小票（`unknown` 时触发回读核对） |
| 回执查询 | `qianji_list_writes` | 列出近期写入回执与本地待结算小票 |
| 账单与统计 | `qianji_list_bills` | 按日期、账本、账户、币种、分类或关键词查询账单。用 `accountId` 查任一端的转账与还款，两端账户随结果返回。 |
| 账单与统计 | `qianji_get_stats` | 按币种分组统计，支持按账本、`accountId`、币种筛选；默认按账户实扣（`account`），可选按票面原币（`receipt`）及参考估值 |
| 状态与维护 | `qianji_status` | 离线查看本地镜像规模、同步进度、目录就绪状态与账务时区 |
| 状态与维护 | `qianji_probe`（仅 `full`） | 检查上游协议可达性，可选验证账号登录 |
| 状态与维护 | `qianji_sync`（仅 `full`） | 手动触发增量或全量同步（慢任务自动转后台） |

---

## 常见用法

### 小票入账与跨币种结算

调用 `qianji_record_receipt` 前，先通过目录工具查好 `accountId` 和 `categoryId`，并确认票面币种（日元和人民币都可能印作 `¥`）：

```json
{
  "requestId": "msg-123.receipt-1.add",
  "accountId": "3001",
  "categoryId": "777",
  "receiptCurrency": "JPY",
  "totalText": "¥816",
  "occurredAt": "2026-06-15T12:30:00+09:00",
  "merchant": "SampleMart 中央店",
  "items": [
    { "name": "弁当A", "lineTotalText": "450" },
    { "name": "お茶", "lineTotalText": "150" },
    { "name": "お菓子", "lineTotalText": "216" }
  ]
}
```

- **同币种小票**：直接按票面总额入账。每行都填了金额时会自动核对行合计；折扣行可填负数；若仅识别出部分明细或漏掉税费，传 `itemization: "partial"`。
- **跨币种小票（已出账）**：例如用人民币卡支付日元小票，补充银行实际扣款 `chargedAmount: "39.12"` 即可——钱迹记录 39.12 CNY 支出，本地同步保留原始 816 JPY 票面。
- **跨币种小票（未出账）**：省略 `chargedAmount` 时会返回 `status: "awaiting_settlement"`，只把票面存在本地，不推送账单。等银行出账后，用**同一个 `requestId`** 补上 `chargedAmount` 再次调用即可入账。
- **多口径统计**：`qianji_get_stats` 默认按账户实扣币种分别汇总；传 `basis: "receipt"` 可按本地留存的原始票面币种与消费时间统计；传 `includeBaseEstimate: true` 可额外附带本位币参考估值（含报价时间与未折算笔数）。
- **转账与还款**：`types: ["transfer", "credit_repayment"]` 查两类流水。`amount/currency` 始终是转出端金额与币种，`toAmount` 仅在记录有实际到账值时返回。创建信用还款传 `type: "credit_repayment"`，并用 `qianji_search_accounts` 的 `isCreditAccount` 核对转入账户。普通转账、还款及其他非收支流水均排除在收支金额与 `category`/`asset`/`day`/`month` 分桶之外（仅在 `dimension: "type"` 展示），按转出币种各计一次。总计与分币种结果中的 `excludedByType` 分别给出 `transfer`、`creditRepayment`、`other`，三项之和等于 `excludedCount`。

### 备注风格自定义（热更新）

想把小票商户名或商品名自动缩写成自己的记账习惯，可参考 [remark-style.example.json](./remark-style.example.json) 创建 `data/remark-style.json`（或通过 `QIANJI_REMARK_STYLE` 指定路径）：

```json
{
  "separator": "　",
  "itemSeparator": "／",
  "aliases": {
    "ExampleSuper 中央店": "示例超市",
    "SampleBurger 駅前店": "汉堡店"
  }
}
```

- 别名采用**整名替换**（按最长命中的键匹配），例如规则 `"SampleMart": "コンビニ"` 会把 `SampleMart 中央店` 整体替换为 `コンビニ`，商品明细也会走同一套规则。
- 配置文件按修改时间与大小缓存，**保存后下一笔记账立即生效，无需重启服务**；文件不存在或格式损坏会自动回退默认风格。

### 地区、线路与时区

对应钱迹客户端「设置 → 网络」的三条官方线路：

| 地区（`QIANJI_REGION`） | 线路（`QIANJI_LINE`） | 域名 |
| --- | --- | --- |
| `cn`（默认，中国大陆） | `client-api`（默认） | `https://api.qianjiapp.com` |
| `cn`（中国大陆） | `client-qianji` | `https://qianji.xxoojoke.com` |
| `overseas`（非中国大陆） | `client-qianjiga` | `https://qianjiga.litangkj.com` |

- 读请求连接失败时默认自动回退同地区备用线（`QIANJI_LINE_FALLBACK=0` 可关闭）；**写请求绝不自动换线**，避免重复记账。
- 不带时区的时间字符串默认按运行环境系统时区解析；若部署在 UTC 服务器等与记账人时区不一致的环境，设置 `QIANJI_TZ`（如 `Asia/Shanghai`、`Asia/Tokyo`）即可。

---

## 环境变量配置

完整模板见 [.env.example](./.env.example)。

| 变量 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `QIANJI_EMAIL` | 是 | - | 钱迹登录邮箱或手机号 |
| `QIANJI_PWD_HASH` | 是* | - | 密码的 32 位小写裸 MD5（推荐，优先于明文密码） |
| `QIANJI_PASSWORD` | 是* | - | 明文密码（启动时在内存中转为 MD5，不落盘） |
| `QIANJI_DB` | 否 | `./data/qianji.db` | 本地 SQLite 镜像路径（不同账号须使用独立文件） |
| `QIANJI_TOOL_PROFILE` | 否 | `full` | `full`（15 个工具）或 `daily`（13 个日常工具，隐藏 probe/sync） |
| `QIANJI_BOOK_ID` | 否 | `-1` | 新增和转账默认使用的账本 ID（数字字符串，`-1` 为默认账本） |
| `QIANJI_REGION` | 否 | `cn` | 地区：`cn` / `overseas` |
| `QIANJI_LINE` | 否 | 跟随地区 | 线路：`client-api` / `client-qianji` / `client-qianjiga` |
| `QIANJI_LINE_FALLBACK` | 否 | `1` | 读请求连不上时自动换同地区备用线，`0` 关闭 |
| `QIANJI_BASE_URL` | 否 | - | 显式指定上游地址，设置后跳过地区与线路推导 |
| `QIANJI_TZ` | 否 | 系统时区 | 覆盖账务时区（IANA 时区名，如 `Asia/Shanghai`、`Asia/Tokyo`） |
| `QIANJI_REMARK_STYLE` | 否 | `./data/remark-style.json` | 备注风格 JSON 路径（文件存在才生效） |
| `QIANJI_CLIENT_PROFILE` | 否 | `fltwin` | 客户端画像：`fltwin`（默认）/ `4.3.7` / `4.5.1b3` |
| `QIANJI_TIMEOUT_MS` | 否 | `30000` | 单次上游请求超时（毫秒） |
| `QIANJI_DEVNAME` | 否 | `qianji-mcp-server` | 上游设备名，会显示在钱迹「登录设备」列表中 |
| `QIANJI_TRACE_FILE` | 否 | - | 可选：将上游请求元数据写入 JSONL 排障（不含密码与 token） |

`*` `QIANJI_PWD_HASH` 与 `QIANJI_PASSWORD` 二选一。

---

## 数据安全、同步与隐私

- **凭证安全**：`utoken` 仅保存在进程内存中，重启后重新登录；密码哈希不写入数据库，也不进入日志或追踪文件。
- **账号绑定**：本地镜像按登录标识绑定账号。同账号切换 `QIANJI_REGION` 可复用原镜像；切换不同钱迹账号请配置新的 `QIANJI_DB`。
- **备份与重置**：原始票面明细与待结算记录保存在本地镜像库的 `receipt_sources` 表中，换机时请一并备份 `QIANJI_DB` 指向的文件。如需清空重建，删除该数据库文件即可。
- **后台同步**：首次使用时自动在后台同步，业务工具默认等待最多 15 秒；超时后返回 `status: "syncing"`，按提示间隔调用 `qianji_status` 查看进度，就绪后用原参数（写入沿用原 `requestId`）重试即可。

---

## 故障自检

遇到连不上或协议报错时，可先运行无需账号的协议探活：

```bash
npm run probe
```

- `ok: true` 且 `upstreamEc: 8888`：协议通路与签名正常（假账号被拒属预期行为）。
- `ok: false` 且提示签名错误（`400404`）：上游签名或客户端画像可能已过期。
- `ok: false` 且提示超时/网络错误：检查本机网络或切换 `QIANJI_REGION` / `QIANJI_LINE`。

开发测试与维护规范请参阅 [AGENT.md](./AGENT.md)。

---

## 已知限制

- **币种范围**：当前写入与本位币参考估值仅允许 `JPY` 与 `CNY`。
- **单笔写入**：支持新增支出/收入、小票入账、转账、修改（仅支出/收入）和删除；暂不支持退款、报销、批量导入、转账修改、标签、资产与预算管理。
- **同步依赖本地镜像**：上游无分页账单列表和统计接口，查询与统计依赖本地 SQLite 镜像；首次同步超过 200 页被截断时，需在 `full` 配置下调用 `qianji_sync` 调大 `maxPages` 补全。
- **单账号本地运行**：一次仅服务一套凭证，无内置 HTTP Server 或多租户支持。

---

## 许可与免责

本项目采用 [MIT License](./LICENSE) 开源。

本项目为个人自用与学习目的开发的非官方工具，与钱迹官方无任何关联。使用者应自行确认遵守钱迹服务条款与所在地法律法规，因使用本工具导致的账号风险或数据问题由使用者自行承担。
