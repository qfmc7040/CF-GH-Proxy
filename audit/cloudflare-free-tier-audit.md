# CF-GH-Proxy 免费账户部署审计报告

| 项目 | 内容 |
| --- | --- |
| 审计日期 | 2026-12-19 |
| 审计对象 | [worker.js](../worker.js)（2536 行）、[README.md](../README.md)（110 行） |
| 版本 | [commit 82ad756](https://github.com/qfmc7040/CF-GH-Proxy/commit/82ad75619d3740298bf6d9e54c1c7d2d8985a833)（完整哈希 `82ad75619d3740298bf6d9e54c1c7d2d8985a833`） |
| 审计范围 | 认证与授权、缓存隔离、请求/额度消耗、资源限制、README 与实现一致性、可优化项 |
| 审计方法 | 只读静态审计；对照 Cloudflare、GitHub 官方文档；交叉核验四份底稿 |
| 交付物 | 本报告；未修改任何业务代码、配置或 README |

## 1. 范围、方法与限制

本报告回答三个问题：**这个项目能不能直接部署在 Cloudflare 免费账户上；最需要先处理什么；哪些地方只需要改文档或暂时不必改。**

审计以 [worker.js](../worker.js) 和 [README.md](../README.md) 的 `82ad756` 版本为准，逐条核对入口路由、Token 注入、Cache API、回源 `fetch` 的缓存选项、限流、重定向和响应头。官方事实以 2026-12-19 访问的 Cloudflare 与 GitHub 文档为准；免费额度、免费规则字段和产品行为都可能调整，部署前应再次核对。团队底稿见 [cf-docs.md](evidence/cf-docs.md)、[runtime-quota.md](evidence/runtime-quota.md)、[security-abuse.md](evidence/security-abuse.md)，统一台账见 [verification.md](evidence/verification.md)。

**限制声明：**

- 本次是**静态审计 + 官方文档核对**。未部署 Worker，未压测，未向线上 Worker 发请求，未调用真实 Cloudflare 账户，未使用真实 Token 或私有仓库做越权验证。
- “已确认”指代码路径、条件与后果可由源码静态确认，不等于已经在真实账户复现；“潜在”指官方文档没有给出该组合的结论，必须实测；“文档偏差”不一定是代码缺陷。
- 报告中的容量与滥用时间是**给定速率下的数学推演**，不是实测攻击数据。实际还受网络入口防护、并发、机房分布、GitHub 端点类型和配额重置时间影响。
- 本报告只提出最小必要修改；第 9 章的“可优化点”是有收益的增强项，不等同于缺陷，也不应和 P0 修复混为一谈。

## 2. 执行摘要

1. **免费账户本身够用，但当前版本不适合“配置 `GITHUB_TOKEN` 后直接公开匿名运行”。** 静态审计未发现必须升级付费才能工作的设计；个人或小团队低流量、受控访问时，Free 的 100,000 请求/日和 10 ms CPU 等约束可以评估使用。但本版本有一个 Critical（V-01）以及两个 High 级问题：V-02 静态已确认，V-03 为高潜在；另有一项 High 潜在缓存风险 V-07 待实测，必须先处理。若只做公开只读镜像、完全不配置部署方 Token，V-01、V-02 和 V-04 的部署方凭据风险不成立，但 V-03、V-06 仍然存在，仍不建议原样公开。
2. **最严重的是部署方 Token 被匿名调用方当作通用 GitHub API 凭据使用（V-01，Critical，P0）。** 任意调用方只要不带 `Authorization`，就能让 Worker 为任意 `api.github.com` 路径、任意方法和请求体补上部署方 Bearer Token，包括 GraphQL。第二个直接问题是：用该 Token 取回的私有 Release 列表会被写入共享缓存，匿名用户随后可读（V-02，High，P0）。
3. **无条件删除上游 CSP 存在同源存储型 XSS 的高潜在风险（V-03，High 潜在，P0）。** raw 路径返回的 SVG 若失去上游原本禁止脚本的 CSP，就可能在 Worker 同源执行脚本，并进一步滥用 V-01。另有显式 `http://api.github.com/...` 可能让 Token 明文经过首跳（V-04，Medium，但修复只需协议校验，仍列 P0）。
4. **“缓存命中省额度”被 README 写错了对象。** Cache API 命中仍会执行 Worker、仍计 1 次 Workers 请求和 CPU，只省回源、GitHub 调用及本站“回源限流”计数；只有浏览器直接复用本地缓存而不发网络请求，才不进入 Worker。README 第 105–106 行把浏览器缓存、本站 30 秒/300 次限流和 Workers 每日额度混写，会直接误导容量规划（V-09）。
5. **原生限流不是免费全局防护。** Free 的 WAF Rate Limiting 只有 1 条规则，仅 IP 计数、固定 10 秒计数 + 10 秒缓解，按机房独立（同一地理位置的机房除外），并非全局共享；官方也没有“不占 Worker 执行时间”的逐字保证（V-10）。本站限流本身是非原子、单机房、仅计回源的近似值（V-08），不能当安全边界。
6. **还有一项 High 潜在缓存风险必须实测：** 回源 `fetch` 的 `cf.cacheTtlByStatus` 对所有目标都传了正 TTL，API 实际为 7 天，与显式 Cache API 的 60 秒规则是两层机制（V-07）。官方没有给出它在本项目 API、Authorization、workers.dev 组合下是否生效的结论；先对 API 去掉正回源 TTL，再做跨身份实测。另有两处文档/功能需核实：私有 Release 附件很可能不能按 README 用 UI 下载（V-16）；README 第 94 行“只有部署方 Token 结果才缓存”错误，匿名结果也会缓存，Token 的私有结果反而可能被匿名读取。

**README 最需要改的句子：** 第 105–106 行（缓存/额度/原生限流）、第 94 行（谁被缓存）、第 96 行（重写响应头不等于缩短缓存条目寿命）、第 36/103 行（“不会泄漏”的安全承诺过强）；第 24 行私有附件和第 100 行 GitHub 源站不发 `Cache-Control` 须先实测，不能写成既成事实。

## 3. 项目与请求路径简述

这是一个单文件 Cloudflare Worker 代理：把 `github.com`、`api.github.com`、raw、codeload、Release 下载域等路径映射到上游，并把 GitHub Release 列表、Actions Artifacts 和普通静态下载包装成浏览器可用入口。理解审计结论只需记住下面的调用顺序：

```text
浏览器本地缓存：若直接复用且不发网络请求，流程结束（机制推断，非官方逐字）
        │ 发出请求
        ▼
Worker fetchHandler（进入 Worker 即计 1 次 Workers 请求）
  ├─ OPTIONS 预检 → 204
  ├─ 特殊路径：首页 / artifact 页面跳转等
  └─ 匹配 GitHub 目标 → proxyRequest
        ├─ 查 Cache API（caches.default.match）
        │     └─ 命中：直接返回缓存；仍已执行 Worker、仍计请求；跳过本地回源限流
        ├─ 未命中：checkRateLimit（仅统计要回源的请求）
        ├─ 选凭据：调用方 Authorization 优先；否则 API 目标用部署方 GITHUB_TOKEN
        ├─ 回源 fetch（所有目标带 cacheEverything:false + cacheTtlByStatus；见 V-07）
        └─ 响应处理
              ├─ API：默认 BYPASS-API/no-store；仅 Release 列表尝试写 Cache API 60 秒
              └─ 静态：≤32 MiB 用 tee 写 Cache API；>32 MiB 流式直通、不写 Cache API
```

几个对结论有影响的细节：

- `CACHE_VERSION` 只出现在本项目合成的 Cache API 键中；它不清浏览器缓存，也不一定清回源 `fetch` 的缓存。
- 跨域重定向由 `handleProxyFetch` 跟随并逐跳移除 `Authorization`；这部分控制本身是有效的，问题在于哪些请求一开始就能拿到部署方 Token。
- 仓库没有启用 Cloudflare 新的 Workers Caching，也没有配置原生 WAF Rate Limiting 规则或 Workers Rate Limiting 绑定；后者属于部署方在控制台另行配置，不是代码自带能力。

## 4. 免费账户额度与约束对照

### 4.1 Workers 免费/付费与项目用法

以下官方事实均访问于 2026-12-19；完整链接见第 11 章。

| 约束/能力 | 官方事实（Free / Paid） | 项目用法 | 对项目的影响 |
| --- | --- | --- | --- |
| 每日请求 | **Free** 100,000 次/日/账户，00:00 UTC 重置（北京 08:00）；超出返回 Error 1027。**Paid** 含 10,000,000 次/月，超出按 $0.30/百万次计费，无每日上限（[Pricing](https://developers.cloudflare.com/workers/platform/pricing/)）。官方未规定一般 RPS 上限。 | 任何进入 Worker 的请求都计，包括 Cache API 命中、304、OPTIONS、404、302、429；回源失败或重试也计。 | 100,000 是“Worker 入口请求”预算，不是“GitHub 回源次数”，也不是独立访客数。Free 超限是可用性中断；升级 Paid 后滥用会转化为费用风险。 |
| CPU 与内存 | **Free** 10 ms CPU/调用；内存 128 MB/isolate（[Limits](https://developers.cloudflare.com/workers/platform/limits/)）。 | 首页拼接、Range 切片、tee、错误体读取都消耗 CPU；Cache API 命中仍执行 Worker。 | Cache API 命中不等于“免 CPU”。未发现确定超限，但 32 MiB tee 并发、64 MiB Range 前缀读取、首页 CPU 余量未压测（V-15）。 |
| 子请求与 Cache API 操作 | **Free** 每次调用最多 50 个子请求；**Paid** 默认 10,000 个/调用（可配置至 10M）。Cache API 的 `put`/`match`/`delete` 也按每次请求计数，**Free** 最多 50 次、**Paid** 最多 1,000 次，并与 `fetch` 子请求共用同一配额（[Limits](https://developers.cloudflare.com/workers/platform/limits/)）。两种计划每请求均最多 6 个同时在途出站连接。 | 最深路径约 6 次 `fetch` + 4 次 Cache API 操作（命中查询、限流读写、写缓存），约 10 次，串行执行。 | 正常路径有余量；若未来增加可见性探测、日志回传或重试，应重新核算。 |
| Cache API | 显式 `caches.default.put/match`；按机房缓存、不自动复制到所有机房；`match` 命中仍执行 Worker，仍计请求与 CPU，只省回源；`put` 仅接受 GET 请求；206、`Vary:*`、带 `Set-Cookie` 等响应不会被缓存，成功也返回 `undefined`（[Cache API](https://developers.cloudflare.com/workers/runtime-apis/cache/)、[Workers Caching Limitations](https://developers.cloudflare.com/workers/cache/limitations/)）。 | 缓存静态响应、匿名 Release 列表和本站限流计数；首页仅给浏览器 `Cache-Control`，未显式 `cache.put`。 | 命中不省 100,000 次额度；限流计数也依赖 Cache API，因此非原子且按机房。 |
| 新 Workers Caching | 命中不执行 Worker、免 CPU，**仍计请求**；需要显式 `cache.enabled: true`，与 Cache API 是两套机制（[Workers Caching Limitations](https://developers.cloudflare.com/workers/cache/limitations/)、[Pricing](https://developers.cloudflare.com/workers/platform/pricing/)）。 | 单文件粘贴部署，仓库无相关配置，未启用。 | 即使将来启用也不能省每日请求额度；它不是本报告解决 100k 限额的方案。 |
| 浏览器本地缓存 | 若浏览器直接复用本地强缓存且不发请求，则请求不会进入 Worker；这是机制推断，官方没有“刷新必省额度”的逐字保证。普通刷新可能重新验证并到达 Worker。 | 首页 `public, max-age=3600`；>32 MiB 静态响应补 `public, max-age=86400`；其他响应带不同 `Cache-Control`。 | 只有“本地复用且不发请求”才真正不计 Workers 请求。README 第 105 行的“刷新不再触发 Worker”不成立为普遍结论。 |
| `workers.dev` 与 Cache API | 当前官方 Cache API 文档已无“workers.dev 禁用 Cache API”限制（文档仓库移除记录见 [cloudflare-docs commit 935b0366](https://github.com/cloudflare/cloudflare-docs/commit/935b0366c6ca1576f47365c680dd62b83df16b5d)）；workers.dev 定位个人/非业务关键，重要服务建议自定义域。 | README 指导把代码粘贴到控制台新建 Worker，默认常用 `*.workers.dev`。 | 不能引用已过时的“不可用”说法；当前文档允许也不等于本部署已验证，仍需用测试账户确认 `caches.default` 实际行为（见第 10 章）。 |
| `waitUntil` | 响应返回后最多可继续运行 30 秒（[Limits](https://developers.cloudflare.com/workers/platform/limits/)）。 | 用 `waitUntil(cache.put(...))` 异步写缓存；静态分支未加 `.catch`（V-12）。 | 大对象写入若接近或超过 30 秒可能未完成；不是请求计费问题，但影响后续命中。 |
| Workers Logs | **Free** 0.5 GB/天（账户共享，00:00 UTC 恢复）、保留 7 天、单条 256 KB；**Paid** 50 GB/账期，另有 5 TB/日硬上限（[Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/)、[Observability Pricing](https://developers.cloudflare.com/observability/pricing/)）。 | 代码已有 `console.warn/error` 失败分支，但仓库不负责开启日志；默认/旧 Worker 需在控制台确认。 | 日志额度与 100,000 请求额度独立；可用来观察缓存写失败、限流 fail-open、GitHub 403/429，但不能当长期指标库。 |
| 原生 WAF Rate Limiting | **Free** 仅 1 条规则；可用字段仅 Path / Verified Bot；仅 IP 计数；固定 10 秒计数 + 10 秒缓解；无自定义计数周期/Cache 排除等。**Paid** 提供更多规则和字段。计数器不跨机房共享（同一地理位置的机房除外）（[Rate limiting rules](https://developers.cloudflare.com/waf/rate-limiting-rules/)、[Request rate calculation](https://developers.cloudflare.com/waf/rate-limiting-rules/request-rate/)）。 | 代码没有原生 WAF 规则；自带的是 `checkRateLimit` 缓存计数。README 第 106 行建议另配。 | 不能称“全局共享”；“不占用 Worker 执行时间”没有官方逐字保证，只可说由边缘规则处理。workers.dev 能否由用户配 zone 级 WAF 未证实。原生 WAF 与 [Workers Rate Limiting binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) 也是两回事。 |

### 4.2 请求经过哪一层，算谁的额度

| 场景 | 执行 Worker | 计 Workers 100k/日 | 计本站 300/30 秒限流 | 消耗 GitHub 配额 |
| --- | --- | --- | --- | --- |
| 浏览器直接复用本地缓存、不发网络请求 | 否 | 否 | 否 | 否（机制推断） |
| Cache API 命中（`caches.default.match`） | **是** | **是** | 否（命中在限流前返回） | 否（不向 GitHub 回源；V-07 另论） |
| 新 Workers Caching 命中（本项目未启用） | 否 | **是** | 否（代码不执行） | 否 |
| 回源 `fetch` 命中 Cloudflare 缓存（若 V-07 确实发生） | 是 | 是 | 是（若 Cache API 未命中） | 否（未到 GitHub） |
| 到达 GitHub 的未命中请求 | 是 | 是 | 是（若未超过本站近似限流） | 是，消耗匿名或 PAT 对应配额 |

结论：**能省 Workers 每日请求的只有“不发请求的本地复用”这一类；Cache API 和边缘缓存命中省的是回源，不是入口请求。**

### 4.3 GitHub 配额与权限（不是 Cloudflare 额度）

| 凭据/机制 | 官方口径 | 项目行为 | 影响 |
| --- | --- | --- | --- |
| 未认证 GitHub REST | 每个来源 IP 60 次/小时；主配额耗尽通常返回 403/429 且 `x-ratelimit-remaining: 0`（[GitHub rate limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api)）。 | 调用方不带 `Authorization` 且部署方未配 Token 时，由 Cloudflare 出口匿名访问。 | 60 次不是全站共享的保证；是否所有访客共用同一 Cloudflare 出口 IP 未证实，但出口可能被多人共享，实际可用额度不确定。 |
| 部署方 PAT | 个人访问令牌通常 5,000 次/小时，按令牌对应账户/权限计；并非 Cloudflare 的 5,000 额度（同上）。 | 调用方不带 `Authorization` 时，所有 API 请求回退到部署方 `GITHUB_TOKEN`。 | 5,000 次由所有匿名访客共享；并且权限过宽会导致 V-01/V-02。 |
| PAT 权限 | Classic `repo` 覆盖私有仓库读写代码、Issue、Webhook 等广范围，修改 workflows 还需额外 `workflow` scope；Fine-grained 可限仓库和权限，但授权范围内仍可读写（[PAT 管理](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens)、[OAuth scopes](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps)）。 | README 推荐为私有 artifact 勾 `repo` 或 Fine-grained Actions/Contents Read-only。 | `repo` 风险显著大于只读；Fine-grained 最小权限只能降低 V-01 的爆炸半径，不能让任意路径借用 Token 变得合理。 |

## 5. 发现清单（按严重度排序）

> 严重度是问题本身的危害与确定性；优先级是“现在是否必须改”。例如 V-04 只有 Medium 但修复是一行协议校验，因此列 P0。每条都可追溯到 [verification.md](evidence/verification.md) 的统一台账和原始证据文件。

### Critical

#### V-01 匿名调用方可借部署方 Token 访问任意 GitHub API（含写方法）

- **等级/优先级：** Critical / P0。
- **证据：** [worker.js:51](../worker.js#L51) 的模式允许 `api.github.com/.*` 任意路径；[worker.js:420](../worker.js#L420) 只按主机名判定 API；[worker.js:486](../worker.js#L486) 读取调用方 Token；[worker.js:501-505](../worker.js#L501-L505) 在调用方未带 `Authorization` 且配置了部署方 Token 时注入 Bearer；[worker.js:517-526](../worker.js#L517-L526) 原样转发方法、请求体与请求头。README [第 21 行](../README.md#L21)、[第 24 行](../README.md#L24)、[第 36 行](../README.md#L36)、[第 72 行](../README.md#L72)、[第 103 行](../README.md#L103) 推荐配置并说明回退逻辑。官方权限见 [GitHub OAuth scopes](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps) 与 [PAT 管理](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens)。原始分析见 [security-abuse.md](evidence/security-abuse.md)，复核见 [verification.md](evidence/verification.md) §2.2 V-01。
- **问题机制：** 代码把“调用方没有带 Token”当作使用部署方 Token 的条件，却没有把可注入的端点限制为项目真正需要的只读操作。于是匿名请求可以命中任意 `api.github.com` 路径，包括 `graphql`、创建/修改 Issue 或 Release、写文件等（能否成功完全取决于部署方 Token 的权限）。这不是普通的匿名回退，而是把部署方凭据变成公开 API 代理能力。
- **影响与前提：** 前提是部署方配置了 `GITHUB_TOKEN`，且攻击者能访问 Worker；无需知道 Token 本身。可读的私有仓库数据、可执行的写操作取决于 Token 的仓库范围和权限。Classic `repo` 会显著放大影响；Fine-grained 只读 Token 仍可能泄露授权范围内的私有数据。静态确认，未对真实账户或 Token 发起请求。
- **最小必要建议：** 改为**正向白名单**：只对实际需要的只读端点（例如 Release 列表、artifact zip 下载）注入部署方 Token，并限制为 `GET`/`HEAD`；其他 API 路径、写方法、GraphQL 不注入部署方 Token，直接拒绝或仅使用调用方自己的凭据。不要用“请求未带 Authorization”作为授权。若已有公开部署且配置过 Token，修复后应轮换该 Token。
- **验证状态：** 静态确认（需配置 Token）。未使用真实 Token 验证越权；修复后应测试匿名访问非白名单路径、GraphQL、POST/PUT/PATCH/DELETE 均不会收到部署方凭据。

### High（含高潜在）

#### V-02 私有 Release 元数据被写入共享缓存并可被匿名读取

- **等级/优先级：** High / P0。
- **证据：** [worker.js:431-432](../worker.js#L431-L432) 的 `apiCacheable` 只判断 API 目标、GET、调用方没有 `Authorization`、路径为 Release 列表；[worker.js:535-554](../worker.js#L535-L554) 在响应成功时用 `cache.put` 写入共享 Cache API，并返回 `MISS-API`；[worker.js:446-475](../worker.js#L446-L475) 在入口直接按同一键返回缓存。README [第 94 行](../README.md#L94) 称“只有用部署方 `GITHUB_TOKEN` 取到的结果才会被缓存”。官方 [Cache API](https://developers.cloudflare.com/workers/runtime-apis/cache/) 说明 Cache API 是 Worker 可显式读写的共享缓存。详见 [security-abuse.md](evidence/security-abuse.md) 与 [verification.md](evidence/verification.md) §2.2 V-02。
- **问题机制：** 代码只检查“调用方未带认证”，没有检查“本次响应是否由部署方 Token 取得”“仓库是否公开”。匿名请求触发 Worker 用部署方 Token 回源，私有 Release 列表成功返回后被写进共享缓存；缓存键只由请求 URL 等构成，不包含身份。之后的匿名请求用相同 URL 就能命中并读取。调用方自带 Token 时确实不读不写，但这不隔离部署方 Token 的响应。
- **影响与前提：** 前提是部署方 Token 能读取某个私有仓库，攻击者知道 `owner/repo`，且没有额外的 Cloudflare Access 等入口保护。会泄露私有 Release 的 tag、标题、发布说明、附件名/大小等元数据；不直接下载私有附件。60 秒 TTL 到期后，攻击者持续轮询可再次触发 Token 刷新，继续读取。静态确认，未用真实私有库验证。
- **最小必要建议：** 只要存在部署方 `GITHUB_TOKEN`，就不读也不写共享 API 缓存；最简单是把 `apiCacheable` 收紧为“调用方和部署方都没有 Token 的匿名公开请求”，或直接移除 API 缓存。保留“调用方自带 Authorization 不读不写”。不要通过把私有结果缓存更久或仅隐藏页面来修复。同步修改 README 第 94 行。公开仓库的缓存收益待 V-02 稳定后按 O-01 另行评估。
- **验证状态：** 静态确认（需 Token 可读私有库）。部署前用测试私有仓库验证：匿名请求在修复后不能命中任何 Token 取得的 Release 列表，响应头不再出现 `MISS-API`/`HIT-API` 共享结果。

#### V-03 无条件删除上游 CSP，raw SVG 存在同源存储型 XSS 风险

- **等级/优先级：** High（潜在）/ P0。
- **证据：** [worker.js:49](../worker.js#L49) 允许 raw 域；[worker.js:79-83](../worker.js#L79-L83) 仅补 `nosniff`、Referrer-Policy、`X-Frame-Options: DENY`，没有 CSP；[worker.js:619-663](../worker.js#L619-L663) 静态分支直接返回上游响应体与类型；[worker.js:847-853](../worker.js#L847-L853) 对最终上游响应删除 `Content-Security-Policy`、`Clear-Site-Data`、`X-Frame-Options`、`Set-Cookie`。README [第 87 行](../README.md#L87) 明确 HTML 原样反代。第三方公开观察称 raw.githubusercontent.com 对 SVG 发送 `default-src 'none'; style-src 'unsafe-inline'; sandbox` 的 CSP：[test-svg-mime](https://github.com/edgar-bonet/test-svg-mime)、[Context 博客](https://www.context.dev/blog/playwright-mcp-browser-evaluate-hangs)；本次网络受限未直连核对当前上游响应头。详见 [security-abuse.md](evidence/security-abuse.md) 与 [verification.md](evidence/verification.md) §2.2 V-03。
- **问题机制：** 若 raw 上游原本靠 CSP 禁止 SVG 内脚本，Worker 删除该头后仍以 `image/svg+xml` 在 Worker 同源返回，浏览器直接打开 SVG 时会执行其中的脚本。`nosniff` 只阻止 MIME 嗅探，不能限制脚本执行；`X-Frame-Options` 也不阻止顶层打开。GitHub HTML 页面同样会失去上游 CSP，但当前没有证据表明 GitHub 对 README 等用户内容存在未转义注入，因此 HTML 只算纵深削弱，不单独计一个已证实的 HTML XSS。
- **影响与前提：** 攻击者可控制公开仓库中的 SVG，诱导受害者直接打开代理后的 raw 地址。成功时脚本以 Worker 源执行，可读取该源可访问的存储、调用同源代理接口；若同时存在 V-01，脚本还能借部署方 Token 发起 API 请求。当前上游 CSP 实际值、浏览器执行行为与具体触发链均待部署实测；代码删除 CSP 已确认。
- **最小必要建议：** 不要无条件删除所有上游响应头。至少在 raw/SVG/可执行内容上保留上游 CSP，或添加阻止脚本的沙箱策略（例如对 raw 资源使用 `Content-Security-Policy: default-src 'none'; sandbox`，按实际预览需求调整），也可对下载类响应使用 `Content-Disposition: attachment`。对反代 HTML 保留上游 CSP 或合并最小安全策略。用受控测试仓库验证普通下载、SVG 预览、HTML 页面和 API 仍可用；不要先写复杂的 HTML 消毒器。
- **验证状态：** 代码事实确认；浏览器利用链与上游当前 CSP 待实测。修复后应验证 `Content-Security-Policy` 存在且脚本不执行。

#### V-07 回源 `fetch` 的 `cacheTtlByStatus` 可能形成绕过应用隔离的第二层缓存

- **等级/优先级：** High（潜在）/ P1，先隔离并实测；若确认跨身份读取则升为 P0。
- **证据：** [worker.js:421-425](../worker.js#L421-L425) 中 API 目标的 `cacheTtl` 落到默认 604800 秒（`API_CACHE_TTL` 60 秒只用于后面的 Cache API）；[worker.js:517-526](../worker.js#L517-L526) 对所有目标传 `cf: { cacheEverything: false, cacheTtlByStatus: { '200-299': cacheTtl } }`。显式 Cache API 只在 [worker.js:535-554](../worker.js#L535-L554) 写 60 秒，[worker.js:631-642](../worker.js#L631-L642) 才有 32 MiB 阈值，[worker.js:680-683](../worker.js#L680-L683) 的版本键只用于 Cache API。官方说明 `cacheTtlByStatus` 匹配状态码时按指定 TTL 缓存并覆盖源站缓存指令，不自动开启 `cacheEverything`，`false` 也不等于关闭普通缓存（[Cache using fetch](https://developers.cloudflare.com/workers/examples/cache-using-fetch/)、[Request](https://developers.cloudflare.com/workers/runtime-apis/request/)）；Authorization 响应只在特定公开缓存指令下可缓存（[Origin Cache Control](https://developers.cloudflare.com/cache/concepts/cache-control/)），而 JSON/HTML 默认不缓存（[Default cache behavior](https://developers.cloudflare.com/cache/concepts/default-cache-behavior/)）。官方没有给出本项目的组合结论。详见 [runtime-quota.md](evidence/runtime-quota.md) 与 [verification.md](evidence/verification.md) §2.2 V-07。
- **问题机制：** 项目以为 API 的缓存只由显式 Cache API 控制，但回源时仍向 Cloudflare 的 `fetch` 缓存层提交了 7 天正 TTL。若运行时实际接纳这类响应，就会出现一套不经过 `CACHE_VERSION`、不受 60 秒 API TTL、32 MiB 阈值和 `apiCacheable` 身份检查约束的第二层缓存。它可能缓存带 Authorization 的私有 API 响应，再提供给另一个调用方；也可能让调小 TTL 或递增版本后旧内容继续返回。若未生效，则只是无收益的配置噪声。
- **影响与前提：** 潜在影响包括私有数据跨身份泄露、过期数据滞留、缓存失效与排障失效，严重度高于普通缓存不命中。但当前官方资料不足以断言 `api.github.com` 的 JSON、Authorization、`cacheEverything:false`、`cacheTtlByStatus` 与 workers.dev/自定义域组合一定命中，**不能把它写成已确认泄露**。需在测试账户用 `cf-cache-status`、`Age`、`cf-ray`、`x-cache-status` 以及不同身份/版本/大对象对比实测。
- **最小必要建议：** 先对 `api.github.com` 去掉正 TTL 的 `cacheTtlByStatus`；如需进一步禁止回源层缓存，先实测运行时是否支持并生效，再使用 Fetch API 的 `cache: 'no-store'`，或仅让显式 Cache API 管理允许公开缓存的响应；非 API 静态路径待实测后再决定。用 Token A、匿名、Token B 交叉访问同一 URL，检查是否出现来自回源层的命中；递增 `CACHE_VERSION` 不应让第二层旧内容继续被当作新版本；>32 MiB 响应不应被回源层缓存。若确认任何跨身份命中，立即升为 P0 并停止依赖该配置。
- **验证状态：** 代码配置确认；是否实际缓存及是否跨身份均未验证。O-02 是同一问题的低风险优化做法。

### Medium

#### V-04 显式 `http://api.github.com/...` 可能明文携带 Authorization

- **等级/优先级：** Medium / P0。
- **证据：** [worker.js:51](../worker.js#L51) 允许 API 路径；[worker.js:124-129](../worker.js#L124-L129) 仅在字符串不以 `http` 开头时补 `https`，显式 `http://` 被保留；[worker.js:415-420](../worker.js#L415-L420) 只按主机名识别 API；[worker.js:501-505](../worker.js#L501-L505) 仍可能注入部署方 Token；[worker.js:810-814](../worker.js#L810-L814) 按主机名决定是否保留 Authorization，不检查协议。README [第 36 行](../README.md#L36)、[第 103 行](../README.md#L103) 的“不会泄漏”承诺过强。Fetch API 文档没有承诺自动把显式 HTTP 升级为 HTTPS（[Fetch API](https://developers.cloudflare.com/workers/runtime-apis/fetch/)）。见 [security-abuse.md](evidence/security-abuse.md) 与 [verification.md](evidence/verification.md) §2.2 V-04。
- **问题机制：** 攻击者可构造 `/<worker>/http://api.github.com/...`。若 Workers 运行时按 HTTP 发出请求，首跳会在明文请求中携带 Authorization（部署方注入的 Token，或调用方自己提供的 Token）。即使 GitHub 随后返回 301 到 HTTPS，首跳凭据已经发出；后续重定向剥头并不能挽回。
- **影响与前提：** 链路上的在途攻击者可截获 Token，取决于运行时是否实际发送明文 HTTP、是否自动升级或拒绝。代码路径确认，实际网络行为未验证；对部署方 Token 和调用方自带 Token 都可能是风险。
- **最小必要建议：** 在读取/注入 Authorization 之前强制目标 URL 的协议为 `https:`，否则返回 400/403；重定向目标同样只允许 HTTPS。只改 `newUrl` 补全逻辑不够，需在 Token 注入点和/或 `headersForTarget` 前做协议断言。补一条 `http://api.github.com/...` 不产生上游请求或不带认证的测试。
- **验证状态：** 代码路径确认；运行时是否明文发送待部署测试（测试 Token 需为专用、可撤销）。

#### V-06 公开代理会共享并耗尽 Workers 与 GitHub 额度

- **等级/优先级：** Medium（风险/已接受取舍）/ P1。
- **证据：** [worker.js:286-319](../worker.js#L286-L319) 的 `checkRateLimit` 只在回源路径调用；[worker.js:446-479](../worker.js#L446-L479) 显示 Cache API 命中在限流前返回；README [第 106 行](../README.md#L106) 把本站限流与原生 WAF 混写。官方 [Workers Pricing](https://developers.cloudflare.com/workers/platform/pricing/) 的 100,000 次/日与 Error 1027，以及 [GitHub rate limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api) 的 60/5,000 次每小时。见 [runtime-quota.md](evidence/runtime-quota.md) 与 [security-abuse.md](evidence/security-abuse.md) 的滥用专节。
- **问题机制：** 对可命中 Cache API 的 URL 反复请求，每次仍进入 Worker 并计 100,000/日，但在应用层直接返回、不触发 300/30 秒限流；对未命中路径，限流按 IP/机房近似，分布式或并发可超过。GitHub PAT 的 5,000/小时由所有匿名访客共享，缓存未命中或 `BYPASS-API` 请求会消耗它。官方无一般 RPS 上限不等于无限容量。
- **影响与前提：** 无需部署方 Token 也能发生。Free 超限后全站 API/静态入口不可用直到重置（Error 1027）；Paid 下可能产生超量费用。若部署方 Token 被用于 V-01，滥用还会加速 GitHub 配额消耗。未观测到真实攻击流量，不能声称已被攻击；这是已确认的机制与风险。
- **最小必要建议：** README 明确“本站限流只保护回源，不保护 Workers 每日额度”；团队/私有部署优先 Cloudflare Access；公开且自有域名时评估 Free 的 1 条 WAF 规则并监测请求量、429/1027 与 GitHub 剩余额度。不要为个人低流量场景引入 Durable Objects/KV 或强制全局限流。
- **验证状态：** 代码机制与官方额度确认；实际容量、攻击速率和 GitHub 出口共享程度未实测。容量推演见第 7 章，入口防护见 O-05。

#### V-08 本站限流是非原子、单机房、固定窗口且失败放行

- **等级/优先级：** Medium（风险/已接受取舍）/ P1（文档修正，代码保留）。
- **证据：** [worker.js:286-319](../worker.js#L286-L319)：先 `match`，读出计数后加一，再 `waitUntil(cache.put(...))`，没有原子递增或锁；键为 `rl:${ip}:${Math.floor(now/30)}`；计数达到 300 返回 429；`catch` 中只告警并 `return null`（放行）；缺失 `CF-Connecting-IP` 时统一用 `unknown`。官方 [Cache API](https://developers.cloudflare.com/workers/runtime-apis/cache/) 说明缓存按机房；其接口没有原子递增操作。[Request rate calculation](https://developers.cloudflare.com/waf/rate-limiting-rules/request-rate/) 说明 Cloudflare 自身限流计数也不跨机房共享。见 [runtime-quota.md](evidence/runtime-quota.md) 与 [verification.md](evidence/verification.md) §2.2 V-08。
- **问题机制：** 并发请求可能读到同一个旧计数而少计；固定 30 秒窗口在边界可形成约两倍瞬时突发（前一窗口 300 加新窗口 300）；不同机房各自计数；Cache API 读写异常时放行；多个无 IP 头的请求共享 `unknown` 桶。这些是轻量免费实现的合理取舍，不是“全局 300 次”的硬限制。
- **影响与前提：** 不能作为抵御分布式滥用的安全边界；误以为它是硬限制会导致容量与防护误判。对个人低流量防误用仍有价值，且代码逻辑简单。偏差幅度需并发/多机房压测，当前仅静态确认。
- **最小必要建议：** 保留现有代码；在 README 写明“按 IP、按机房、近似、非原子、固定窗口、异常放行、仅计回源”。若需要更可靠观测，使用 O-03 的日志，不引入 DO/KV。
- **验证状态：** 代码机制确认；实际并发少计比例、窗口突发与 fail-open 触发频率未压测。

#### V-09 README 把本站限流和浏览器缓存写成 Workers 额度结论

- **等级/优先级：** Medium（文档偏差）/ P1。
- **证据：** README [第 105 行](../README.md#L105) 称首页浏览器缓存后“刷新不再触发 Worker 执行，可直接省每日请求额度”；[第 106 行](../README.md#L106) 称“命中边缘缓存的请求不计入额度”；[worker.js:17-18](../worker.js#L17-L18)、[worker.js:26-28](../worker.js#L26-L28)、[worker.js:477](../worker.js#L477) 注释也混写；[worker.js:446-479](../worker.js#L446-L479) 显示 Cache API 命中仍在 Worker 内执行并在限流前返回；[worker.js:2530-2531](../worker.js#L2530-L2531) 首页只是返回 `Cache-Control`。官方 [Pricing](https://developers.cloudflare.com/workers/platform/pricing/) 与 [Workers Caching Limitations](https://developers.cloudflare.com/workers/cache/limitations/) 说明 Cache API 命中仍执行 Worker、计请求与 CPU。见 [runtime-quota.md](evidence/runtime-quota.md) 与 [verification.md](evidence/verification.md) §2.2 V-09。
- **问题机制：** 第 106 行语境中的“额度”实际是项目自己的 300 次/30 秒回源限流计数，不是 Cloudflare 的每日请求额度；Cache API 命中已消耗一次 Worker 请求。第 105 行只有浏览器复用本地缓存且不发请求时才省；普通刷新可能重新验证，带 `Cache-Control: public, max-age=3600` 不等于“刷新不发请求”。
- **影响与前提：** 用户会低估 100,000 的消耗速度，误以为热门缓存内容可无限服务，导致容量规划错误。官方语义已确认；具体浏览器普通刷新/硬刷新行为仍建议用 DevTools 验证。
- **最小必要建议：** 改写 README 第 105–106 行及对应注释：分别说明浏览器缓存、Cache API 命中、本站回源限流和 Workers 请求额度；保留“本站限流只计回源”，删去“命中边缘缓存不计 Workers 额度”的表述。无需改缓存代码。
- **验证状态：** Workers 计费语义由官方确认；浏览器刷新是否复用本地缓存属机制推断，待浏览器实测。

#### V-10 README 对原生 Rate Limiting 的“全局共享、不占 Worker 时间”不准确

- **等级/优先级：** Medium（文档错误）/ P1。
- **证据：** README [第 106 行](../README.md#L106) 建议另配原生 Rate Limiting，并称“在边缘层拦截，不占用 Worker 执行时间，且计数全局共享”。官方 [Rate limiting rules](https://developers.cloudflare.com/waf/rate-limiting-rules/)：Free 1 条规则、仅 Path/Verified Bot 字段、仅 IP 计数、固定 10 秒计数 + 10 秒缓解；[Request rate calculation](https://developers.cloudflare.com/waf/rate-limiting-rules/request-rate/)：计数器不跨机房共享，同一地理位置的机房除外。见 [cf-docs.md](evidence/cf-docs.md) 与 [verification.md](evidence/verification.md) §2.2 V-10。
- **问题机制：** 把 WAF Rate Limiting 描述成免费可用的全局、无执行成本防护，与官方免费规则不符；Cloudflare 的 Workers Rate Limiting binding 是另一机制，也按机房近似，不是 WAF 免费规则。`workers.dev` 域名是否允许用户自行配置 zone 级 WAF 规则未在本次资料中证实；“不占用 Worker 执行时间”也没有官方逐字原文。
- **影响与前提：** 用户可能以为加一条免费规则就能防住分布式滥用，或误以为它可替代代码层鉴权；实际仍可能耗尽 Workers 每日额度。当前代码没有自动配置原生 WAF，错误主要在文档预期。
- **最小必要建议：** 改写为：原生 WAF Rate Limiting 是 zone 级独立能力，Free 有 1 条规则和固定 10 秒/10 秒、仅 IP、按机房等限制；能否在 workers.dev 使用需实际账户确认；它不等于本站限流，也不保证节省 Workers 请求额度。删除“全局共享”和无依据的“不占 Worker 执行时间”。若需入口防护见 O-05。
- **验证状态：** 官方免费规则已确认；workers.dev 实际配置能力与具体账户行为待验证。

#### V-16 私有 Release 附件可能无法按 README 的 UI 路径下载

- **等级/优先级：** Medium（文档/功能不一致，待实测）/ P1。
- **证据：** README [第 24 行](../README.md#L24) 称私有 Release 附件再加 `Contents: Read-only` 即可用本代理下载；[第 43 行](../README.md#L43) 的列表附件链接由前端生成；[worker.js:1031-1052](../worker.js#L1031-L1052) 使用 `asset.browser_download_url` 交给 `proxyUrl`；[worker.js:501-508](../worker.js#L501-L508) 只对 `api.github.com` 注入部署方 Token，非 API 删除 Authorization；[worker.js:810-814](../worker.js#L810-L814) 重定向同样只对 API 保留。README [第 72 行](../README.md#L72)、[第 103 行](../README.md#L103) 也说明非 API 目标不带 Token。GitHub [PAT 管理](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens) 说明私有资源需要相应授权。见 [verification.md](evidence/verification.md) §2.2 V-16。
- **问题机制：** 经认证的 Release API 返回的 `browser_download_url` 通常指向 `github.com/<owner>/<repo>/releases/download/...`，不是 API 主机。列表 UI 让浏览器经代理访问该地址时，Worker 不会附带部署方 Token，调用方自带的 Authorization 也会被删除，因此私有仓库附件很可能返回 404/登录页。项目实际能走通的是：用 Token 读取 Release 元数据（也构成 V-02 泄露路径），以及按 V-01 的通用 API 能力手动调用 `/repos/.../releases/assets/{id}` 并设置 `Accept: application/octet-stream`；README 并未提供后者，却建议为附件增加 `Contents: Read-only`。
- **影响与前提：** 前提为私有仓库、部署方 Token 可读该仓库且有 Release 附件。用户按文档操作会失败，并可能为了“让它工作”扩大 Token 权限，在 V-01/V-02 下进一步放大风险。静态证据强，但未在部署环境点击验证。
- **最小必要建议：** 先在测试部署中核实。若失败，最小修改是修正 README：说明该 UI 路径不适用于私有 Release 附件，移除“加 `Contents: Read-only` 即可”的误导性表述；不要为此扩大通用 Token 注入。若确实要补齐功能，另设计只读、精确到 Release asset API 的白名单，并同时满足 V-01/V-02 的隔离要求。
- **验证状态：** 静态证据强，部署实测待完成。

### Low

#### V-05 通配 CORS 与预检允许 Authorization：接受现状，不单独改

- **等级/优先级：** Low（已接受）/ 明确不改。
- **证据：** [worker.js:85-99](../worker.js#L85-L99) 基础 CORS 为 `*`，预检允许多种方法和 Authorization；[worker.js:790-806](../worker.js#L790-L806) 对 API/带 query token 的请求反射 Origin。见 [security-abuse.md](evidence/security-abuse.md) 与 [verification.md](evidence/verification.md) §2.2 V-05。
- **问题机制：** 跨域读响应能力较宽，预检还允许 Authorization；但项目不使用 Cookie 或浏览器环境凭据，CORS 不是防 curl/脚本客户端的鉴权边界。
- **影响与前提：** V-01 成立时任何非浏览器客户端本来也能利用，根因不是 CORS。修好 V-01 后，公开 API 代理的通配 CORS 是预期行为；Origin 白名单不能阻止伪造客户端的滥用，还可能破坏第三方前端。仅当部署为团队/私有服务时，才需另用 Access，而不是改 CORS。
- **最小必要建议：** 不改。若部署为团队/私有服务，用 Access 做入口身份校验（O-05），而不是把 CORS 当认证。
- **验证状态：** 代码确认；由 Medium 降为 Low 的理由见 [verification.md](evidence/verification.md) §3。

#### V-11 命中时重写 `Cache-Control` 不会缩短已写入条目的寿命

- **等级/优先级：** Low（文档偏差）/ P2。
- **证据：** README [第 96-97 行](../README.md#L96-L97)；[worker.js:461-467](../worker.js#L461-L467) 只修改从 `cache.match` 取出的响应头 `hitHeaders`；[worker.js:535-554](../worker.js#L535-L554)、[worker.js:639-642](../worker.js#L639-L642) 在 `cache.put` 时按当时的 TTL 写入。官方 [Cache API](https://developers.cloudflare.com/workers/runtime-apis/cache/) 没有“修改返回头即可改缓存条目寿命”的语义。见 [verification.md](evidence/verification.md) §2.2 V-11。
- **问题机制：** 重写响应头只影响客户端/下游看到的值，不改变 Cache API 已保存条目的剩余 TTL。把 `API_CACHE_TTL` 或 `MUTABLE_REF_TTL` 调小不会追溯旧条目；需要递增 `CACHE_VERSION`（只清本项目 Cache API 键的命中，不删除旧条目，也不影响回源 fetch 缓存/浏览器缓存）或等待过期。
- **影响与前提：** 运维者可能误以为缩短配置后旧内容立刻消失。当前代码在返回头使用当前配置是合理的，问题在文档预期。
- **最小必要建议：** 改 README：命中时返回当前配置的响应头；旧 Cache API 条目要换 `CACHE_VERSION` 或等 TTL；V-07 的回源层另测。无需改代码。
- **验证状态：** 代码确认。

#### V-12 静态分支的 `waitUntil(cache.put)` 缺少 `.catch`，且未删除 `Set-Cookie`

- **等级/优先级：** Low（代码小缺陷）/ P1。
- **证据：** [worker.js:639-642](../worker.js#L639-L642) 的 `waitUntil(cache.put(...))` 没有 `.catch`，而限流写入 [worker.js:310-312](../worker.js#L310-L312)、API 缓存写入 [worker.js:550-553](../worker.js#L550-L553) 都有；[worker.js:622-624](../worker.js#L622-L624) 的 `finalHeaders` 直接复制上游头，静态写缓存/返回前未删除 `Set-Cookie`；其他分支 [worker.js:533](../worker.js#L533)、[worker.js:656](../worker.js#L656)、[worker.js:660](../worker.js#L660) 有删除。官方 [Cache API](https://developers.cloudflare.com/workers/runtime-apis/cache/) 说明带 `Set-Cookie` 的响应不会被缓存，`put` 可能失败。见 [runtime-quota.md](evidence/runtime-quota.md) 与 [verification.md](evidence/verification.md) §2.2 V-12。
- **问题机制：** `cache.put` 返回 Promise；某些响应（如 `Vary:*`）会被拒绝，未处理的异步拒绝会进入运行时日志或让 `waitUntil` 失败，而外层 `try/catch` 捕不到它。若静态上游响应意外带 `Set-Cookie`，当前分支会把它透传给客户端，且 Cache API 拒绝写入，导致看似缓存成功实则每次未命中。
- **影响与前提：** GitHub 静态响应通常不带 `Set-Cookie`，触发概率低，但一旦出现会造成日志噪声、缓存失效或把本不该给浏览器的 Cookie 透传。静态确认。
- **最小必要建议：** 给 [worker.js:639-642](../worker.js#L639-L642) 的 `cache.put(...)` 加 `.catch(err => console.warn(...))`；在静态分支写缓存/返回前 `finalHeaders.delete('set-cookie')`。不改变其他缓存策略。
- **验证状态：** 静态确认；可在测试上游或单测中模拟 `Vary:*`/Set-Cookie 响应验证。

#### V-13 静态缓存键清空查询参数：签名 URL 过期后缓存仍可能可读

- **等级/优先级：** Low（设计取舍/观察）/ P2。
- **证据：** [worker.js:700-710](../worker.js#L700-L710) 对静态域及 `/releases/download/`、`/archive/`、`/blobs/` 清空 `search` 与 `hash`；[worker.js:446-475](../worker.js#L446-L475) 按该键命中返回；README [第 95 行](../README.md#L95)、[第 98 行](../README.md#L98) 说明签名参数被清空且这些路径无强刷。官方 [Cache API](https://developers.cloudflare.com/workers/runtime-apis/cache/) 的条目按项目合成键存储。见 [verification.md](evidence/verification.md) §2.2 V-13。
- **问题机制：** 带时效签名或授权 query 的下载 URL 若被成功取回并写入缓存，后续即使签名过期，任何知道相同路径的人仍可在缓存 TTL 内（默认 7 天；可变 raw 300 秒）命中；查询参数不同也会撞到同一键。这是项目面向公开镜像、避免签名参数制造缓存碎片的有意设计，不是已确认漏洞。
- **影响与前提：** 仅在项目实际被用于私密/限时签名链接时有隐私影响；当前没有证据表明它承担这种用途。公开仓库的签名下载链接本来就是给任何持链接者访问，风险较低。
- **最小必要建议：** 默认不改缓存键。文档说明签名参数不参与键、签名过期不等于缓存失效；若未来明确支持私密签名链接，再把这类 URL 排除出共享缓存或设计保留签名的键，并评估键数量与缓存命中率。
- **验证状态：** 代码确认；实际是否承载私密签名 URL 未知。

#### V-14 Azure 下载域使用通配后缀：无已证实利用，明确不改

- **等级/优先级：** Low（观察）/ 明确不改。
- **证据：** [worker.js:68](../worker.js#L68) 允许 `.blob.core.windows.net` 与 `.azureedge.net`；[worker.js:282-284](../worker.js#L282-L284) 只做后缀匹配；[worker.js:833-838](../worker.js#L833-L838) 只在从允许的 GitHub 目标收到重定向后才跟随；[worker.js:810-814](../worker.js#L810-L814) 每跳按目标剥 Authorization；[worker.js:821](../worker.js#L821) 最多 5 跳。README [第 74 行](../README.md#L74)、[第 83 行](../README.md#L83) 说明下载域与 SAS。见 [security-abuse.md](evidence/security-abuse.md) 与 [verification.md](evidence/verification.md) §2.2 V-14。
- **问题机制：** 后缀匹配允许任何租户的 Azure 存储域，看似过宽；但 Worker 不跟随任意用户输入的 302，只跟随来自允许 GitHub 目标的重定向，且不向这些域发送 Authorization。
- **影响与前提：** 未发现攻击者可控制 `Location` 形成 SSRF/凭据泄露的证据；判断前提是上游重定向目标不由攻击者任意控制。收紧到具体 GitHub 下载主机可能破坏动态分配的下载域，收益不足。
- **最小必要建议：** 保持现状；若未来 GitHub 官方文档给出稳定下载域清单，再按实际证据评估收窄。不要把该通配当作 P0。
- **验证状态：** 代码路径确认，未发现可利用链；不同 GitHub 下载域的实际重定向未实测。

### Info

#### V-15 资源与性能：未发现确定超限，若干边界需实测

- **等级/优先级：** Info / P2（观察）。
- **证据：** Range 读取用 `getReader()` + `subarray()`，不是把整个文件 `arrayBuffer()`（[worker.js:175-219](../worker.js#L175-L219)）；`response.text()` 仅用于 artifact 的小错误体（[worker.js:577](../worker.js#L577)）；最深约 6 次 `fetch` + 4 次 Cache API 操作；≤32 MiB 响应使用 `tee()` 并在响应后 `waitUntil(cache.put)`（[worker.js:631-642](../worker.js#L631-L642)）。官方 [Limits](https://developers.cloudflare.com/workers/platform/limits/) 为 Free 10 ms CPU、128 MB 内存、50 子请求；[Cache API](https://developers.cloudflare.com/workers/runtime-apis/cache/) 说明 `put` 的约束。见 [runtime-quota.md](evidence/runtime-quota.md) 与 [verification.md](evidence/verification.md) §2.2 V-15。
- **问题机制：** 资源消耗集中在边界：32 MiB `tee()` 并发时的内存与背压、慢缓存写入是否超过 30 秒 `waitUntil`、64 MiB Range 前缀读取的 CPU/I/O、首页动态拼接及大 HTML 的 CPU 余量。GitHub 上游延迟属于墙钟等待，不等同于 CPU 时间，但并发可能放大内存/CPU 压力。
- **影响与前提：** 静态未发现必然超过 10 ms CPU、128 MB 或 50 子请求的路径；是否触发取决于真实负载、响应大小与并发，均未实测。若触发，可能表现为请求失败、被限流或缓存未完成写入，具体表现需观测确认。
- **最小必要建议：** 不改 32 MiB/64 MiB 阈值或 Range 实现；部署后用 Workers Logs/Metrics 在真实负载下测量上述边界，有数据再决定是否调整。当前没有理由把阈值调小或重写流式逻辑。
- **验证状态：** 代码静态分析；所有性能数值均未实测。

### 已确认有效的控制（无需修改）

- 调用方自带 `Authorization` 时优先使用，非 API 目标及跨域重定向逐跳删除认证头；不会任意跟随未允许域的重定向。相关边界在 V-01/V-04 修复后仍然值得保留。
- 显式 Cache API 只允许 GET、且调用方带认证时不读不写；API 错误响应不写入 Cache API；artifact 响应走 `BYPASS-API`，不写入 Cache API（回源 `fetch` 层仍见 V-07）。
- 首页对仓库文本使用 DOM 文本节点而非 HTML 注入；响应默认带 `nosniff`、Referrer-Policy、`X-Frame-Options`；生产错误不返回堆栈，错误日志未打印 Token。
- 这些正面确认来自 [security-abuse.md](evidence/security-abuse.md) 与 [verification.md](evidence/verification.md) §2.3；它们降低但不消除上述发现。

## 6. README 与实现一致性核对表

核对范围为 README 中与额度、安全、缓存和下载承诺直接相关的声明；判定沿用 [verification.md](evidence/verification.md) §6。标签：**正确**、**仅某层正确/待实测**、**说法误导**、**待实测/文档超前**。

| README | 原说法摘要 | 判定 | 依据与最小修正 |
| --- | --- | --- | --- |
| [L18](../README.md#L18)、[L34](../README.md#L34)、[L101](../README.md#L101) | 匿名 60/h、配置 Token 后 5,000/h；所有访客共用 Cloudflare 出口 IP | **额度正确；“共用同一出口 IP”待核实** | GitHub 官方确认 60/5,000 且按来源 IP；是否所有访客同一出口未证实。改成“匿名额度按来源 IP；Cloudflare 出口可能被多人共享”。 |
| [L21](../README.md#L21) | Classic `repo` 包含 Actions 读权限 | **scope 正确，风险被低估** | `repo` 远大于只读 Actions；V-01 下放大写权限。优先 Fine-grained 最小权限，并注明 `repo` 广范围风险。 |
| [L24](../README.md#L24) | 私有 Release 附件加 `Contents: Read-only` 即可用本代理下载 | **待实测；静态证据倾向不支持** | V-16：UI 用 `browser_download_url`，非 API 不带部署 Token。失败则删该承诺，不扩大 Token 注入。 |
| [L34](../README.md#L34)、[L36](../README.md#L36) | 额度提升到 5,000/h；头只发 api.github.com，不会泄漏给 CDN/其他目标 | **额度正确；安全承诺过强** | 5,000 是 GitHub PAT 额度，不是 Cloudflare。主机限制在重定向中成立，但任意 API 路径可借 Token（V-01），显式 HTTP 可能明文（V-04）。改为“仅向 HTTPS 的 api.github.com 白名单端点注入”。 |
| [L43](../README.md#L43)、[L72](../README.md#L72)、[L103](../README.md#L103) | Release 附件链接、Token 使用顺序、非 API 剥离 Authorization | **机制正确，风险说明缺失** | 调用方 Auth 优先、跨域剥 Auth 已确认；但匿名回退部署方 Token 的任意路径问题必须修（V-01/V-02）。 |
| [L76](../README.md#L76) | 私有 artifact 对所有知道 Worker 域名者开放 | **正确（风险披露）** | 继续保留；补充 V-01 使影响不止 artifact、V-02 使私有 Release 元数据也可匿名读。 |
| [L81-L83](../README.md#L81-L83) | artifact 不缓存；32 MB 只作用静态；Azure 跳转不带 Auth | **正确** | API 分支提前返回、静态阈值分支、逐跳剥 Auth 均确认；注意 V-07 回源层另论。 |
| [L87](../README.md#L87) | `/tree/`、裸仓库 HTML 原样反代；普通静态路径可能缓存 7 天 | **缓存行为正确；CSP 风险见 V-03** | 匹配/缓存确认；保留上游 CSP 或补安全策略。 |
| [L92](../README.md#L92) | API 默认不写边缘缓存，回源并带 `no-store` | **仅 Cache API 层正确；回源层待实测** | 代码不 `cache.put` 默认 API，但 `cacheTtlByStatus` 可能让回源层缓存（V-07）。若实测命中，改为“不写 Cache API；回源层须禁用”。 |
| [L93](../README.md#L93) | Release 列表 60 秒边缘缓存，其余 API `BYPASS-API` | **Cache API 层正确；回源层待实测** | 60 秒确认；回源层实际 TTL 为 604800，需实测并限定“唯一例外”的范围。 |
| [L94](../README.md#L94) | 只有用部署方 Token 取到的结果才会被缓存 | **说法误导** | 匿名结果也会写缓存；Token 取得的私有结果反而可能被匿名读（V-02）。改为“仅匿名公开 GET Release 列表可写共享缓存；Token 响应不共享”。 |
| [L95](../README.md#L95) | `CACHE_VERSION` 递增后旧键立即不命中，不必等过期 | **仅 Cache API 层正确** | 新请求不用旧键，旧条目仍按 TTL 过期；不影响回源 fetch 缓存与浏览器缓存。补上范围。 |
| [L96](../README.md#L96) | 命中重写 API `Cache-Control`，否则旧 `max-age` 让键滞留很久 | **说法误导** | 重写只影响返回给客户端的头，不改变 Cache API 条目 TTL（V-11）。改为“命中时返回当前配置的响应头；旧条目需换版本或等 TTL”。 |
| [L97](../README.md#L97) | 可变 raw 的 `cacheTtlByStatus` 和响应头都 300 秒，命中重写不信任旧值 | **设置值正确；旧值不滞留需限定** | 设置与重写确认；仅 Cache API 条目和返回头受控，回源层见 V-07，旧条目寿命同 L96。 |
| [L98](../README.md#L98) | 强刷只在可变 raw 穿透；其他静态无强制刷新 | **正确** | `bypassCache` 仅对 `mutableRawTarget && requestsStrongRefresh`；仅指 Cache API 层，不等于 Cloudflare 所有缓存层。 |
| [L99-L100](../README.md#L99-L100) | 只缓存 32 MB 内；超 32 MB 给浏览器 `max-age=86400`；GitHub 下载源不发 `Cache-Control` | **设置行为正确；源站头待核实** | 代码 631-657 确认；无有效 `Content-Length` 或为 0 也不缓存。浏览器是否复用受下载/隐私模式影响；GitHub 源站响应头未实测，不能写成事实。 |
| [L101-L102](../README.md#L101-L102) | GitHub 60/5,000、403/429、`remaining`/`reset` 提示 | **正确** | 官方确认 primary/secondary 区分与 reset 秒；共享出口 IP 的推断不要当官方原文。 |
| [L103](../README.md#L103) | Authorization 只转发 api.github.com，其他目标移除，每跳重判 | **目标域规则正确；安全保证不完整** | 补 V-01（任意 API 可借部署 Token）与 V-04（显式 HTTP）限定，不要写“绝不会泄漏”。 |
| [L104](../README.md#L104) | 支持 `release-assets.githubusercontent.com` 等下载直链 | **正确（静态）** | 主机列表确认；各下载域实际重定向未实测。 |
| [L105](../README.md#L105) | 首页带 `max-age=3600`，刷新不再触发 Worker，可直接省每日额度 | **说法误导** | 只有浏览器本地复用且不发请求才不增加调用；普通刷新可能重验证进入 Worker；Cache API 命中仍计 Workers 请求（V-09）。 |
| [L106](../README.md#L106) | 限流只计回源；命中缓存不计额度；30 秒 300；原生 Rate Limiting 全局共享、不占 Worker 时间 | **说法误导/错误** | “不计入本站回源计数”正确；写成 Workers 额度错误；WAF 按机房非全局；“不占 Worker 时间”无官方原文；Free 仅 1 条规则、固定周期（V-09、V-10）。 |
| [L107](../README.md#L107) | Range 命中切片 206；起点 >32 MB、单次 >64 MB、gzip、多段回源；If-Range 不匹配返回 200 | **正确** | 代码确认；注意 32 MB/64 MB 是严格“超过”阈值。 |

**文档修正顺序：** 先改 [L105-L106](../README.md#L105-L106) 与 [L94](../README.md#L94)，再改 [L96](../README.md#L96) 与 [L36](../README.md#L36)/[L103](../README.md#L103)；最后实测 [L24](../README.md#L24) 和 [L100](../README.md#L100)。文档修正不替代 V-01 至 V-04 的代码安全修复。

## 7. 免费额度容量与滥用场景测算

> 以下全部是**显式假设下的算术推演**，不是压测、攻击实测或可用性承诺。没有一般 RPS 上限不代表可以无限并发；Cloudflare 的网络/平台防护、GitHub 端点类型、重试、并发和机房分布都会改变结果。

**共同假设：** 每个计入的请求都进入 Worker；持续速率从当日 00:00 UTC 额度重置时开始；忽略网络延迟、重试和平台拒绝；GitHub 每次 API 调用都计入对应主配额。实际从任意时刻开始，只会更早耗尽剩余额度。

| 情景 | 假设 | 推演结果 | 含义 |
| --- | --- | --- | --- |
| 日均刚好够用 | 全天均匀消耗 100,000 次 | 100,000 ÷ 86,400 ≈ **1.157 次/秒** | 持续平均速率高于此值，才会在 24 小时内用尽；低于此值仍可能在集中时段耗尽。 |
| 中等持续流量 | 稳定 10 次/秒，全部计 Workers 请求 | 100,000 ÷ 10 = 10,000 秒 = **2 小时 46 分 40 秒** | 个人低流量通常远低于此；任何公开可滥用入口都不能按“100k 很大”估算。 |
| 较高持续流量 | 稳定 100 次/秒，全部计 Workers 请求 | 100,000 ÷ 100 = 1,000 秒 = **16 分 40 秒** | 对可缓存的公开 URL 反复请求即可发生；Cache API 命中绕过本站限流但仍计数。 |
| 本站单 IP 限流 | 仅未命中回源计数，300 次/30 秒 | 平均 **10 次/秒/IP/机房**；固定窗口边界最多约 **600 次瞬时突发**（前窗 300 + 新窗 300，理想上限） | 非原子并发可能少计、不同机房独立计数、异常放行；它不是全局硬上限。 |
| 单 IP 未命中洪水 | 稳定 10 次/秒，全部未命中且被正确计数 | 用尽 100,000 Workers 请求约 **2 小时 46 分 40 秒**；用尽 PAT 5,000/小时约 **500 秒 = 8 分 20 秒** | 即使在理想限流下，单 IP 也可在一小时内耗尽共享 GitHub PAT 小时额度；多 IP、多机房或并发少计会更快。 |
| 匿名 GitHub 配额 | 每次调用都计入 60 次/小时，10 次/秒 | 60 ÷ 10 = **约 6 秒** | 仅在配额确实由该 IP 的请求逐次消耗时成立；Cloudflare 出口是否与他人共享、是否被 GitHub 合并计数未知，实际可用可能更少。 |
| 缓存命中的“容量” | 每个 Cache API 命中仍进入 Worker | 100,000 次额度最多对应 **100,000 次入口请求**，无论其中多少次命中 | 缓存提高回源效率，不扩大 Worker 每日请求上限；只有浏览器本地复用不发请求才是 0 次。 |

**如何理解容量：** 若每次页面浏览平均只产生 1 次 Worker 请求，100,000/日可对应约 100,000 次这样的浏览；但页面还会加载 API、raw、附件、重试和预检，每个都可能是额外请求，不能换算成“100,000 个独立访客”。若一次浏览平均 10 次 Worker 请求，则只有约 10,000 次浏览。Free 超限是 Error 1027 可用性中断；Paid 超量按百万次计费，公开滥用会产生费用风险。实际容量必须在部署后用 Workers 指标、日志和 GitHub 配额头测量。

## 8. 建议优先级

### P0 — 必须修复后再公开部署

| ID | 必须动作 | 完成标准 |
| --- | --- | --- |
| V-01 | 部署方 Token 只注入正向白名单只读端点，限制方法；其他路径不借用；已暴露的 Token 轮换 | 匿名请求任意路径、GraphQL、写方法均无法使用部署方 Token；Release/artifact 必要功能仍可用。 |
| V-02 | 存在部署方 Token 时不读不写共享 API 缓存 | 测试私有仓库的匿名 Release 列表请求不能命中 Token 取得的缓存。 |
| V-03 | 保留或补充 CSP，重点覆盖 raw/SVG/HTML；不要无条件删安全头 | 受控 SVG 内脚本不执行，普通下载/预览/HTML 回归通过。 |
| V-04 | Token 注入前强制 HTTPS，拒绝显式 HTTP | `http://api.github.com/...` 在发请求/带凭据前被拒绝或安全升级，不产生明文首跳。 |

如果部署方**完全不配置 Token**，V-01、V-02 的部署方凭据路径不成立，V-04 对部署方 Token 也不成立（但调用方自带 Token 仍需 HTTPS）；V-03 和 V-06 仍适用，因此不能把“无 Token”当作整体安全的替代。

### P1 — 建议尽快做（代码小修、文档纠正、验证）

| ID | 动作 | 说明 |
| --- | --- | --- |
| V-07 / O-02 | 仅对 API 目标去掉正回源 TTL；如需额外禁用，先实测 `cache: 'no-store'` 是否生效，或由显式 Cache API 管理；完成跨身份、版本、大对象实测 | 这是当前最高价值的待验证项；若确认跨身份命中，升 P0。非 API 层待实测后再决定。 |
| V-12 | 给静态 `waitUntil(cache.put)` 加 `.catch`，静态分支删除 `Set-Cookie` | 两处小修，降低日志噪声和错误缓存行为。 |
| V-09 | 修正 README 105–106 与相关注释，区分浏览器、Cache API、本站限流、Workers 额度 | 直接防止容量规划错误。 |
| V-10 | 修正 README 106 的原生 WAF 表述 | 删除“全局共享”和无依据承诺，注明 Free 限制与 workers.dev 待核实。 |
| V-16 | 实测私有 Release 附件 UI；失败则修正 README，移除不必要权限建议 | 不要为修复文档承诺而扩大 Token 注入。 |
| V-06 | 文档声明额度耗尽风险；团队/私有评估 Access，公开高流量评估入口防护 | 属于运维与定位选择，不是必须重写代码。 |
| V-08 | 文档披露限流的按机房、近似、非原子、fail-open | 保留轻量实现。 |

### P2 — 观察、文档补充或有收益再实施

| ID | 建议 |
| --- | --- |
| V-11 | 改文档：响应头重写不缩短 Cache API 条目寿命。 |
| V-13 | 披露签名参数被清空、签名过期不等于缓存失效；只有实际使用私密签名链接才改键。 |
| V-14 | 保持不改；未证实可利用，收紧可能破坏下载。 |
| V-15 | 实测 32 MiB tee、waitUntil 30 秒、64 MiB Range、首页 CPU，再决定是否调参。 |
| O-01 | 修好 V-02 后再评估公开仓库 Release 列表缓存，暂不做。 |
| O-02 | 与 V-07 同步；API-only 隔离按 P1 现在做，属于同一项工作，不重复计数。 |
| O-03 | 可选开启现有 Workers Logs 观察失败分支；公开部署建议开启现有错误日志。 |
| O-04 | `If-Modified-Since` 可选兼容优化，现代浏览器收益有限，暂不做。 |
| O-05 | 按场景选择 Access / 自有域 WAF；不是统一强制，不能替代 P0。 |

### 明确不建议改（以及为什么现在不改也合理）

| 不建议的改动 | 理由 |
| --- | --- |
| 引入 Durable Objects、KV、外部数据库或全局强一致限流 | 成本、运维和架构复杂度与单文件免费 Worker 的定位不匹配；个人低流量下近似限流足够防误用。确有团队/公开高流量需求，优先入口 Access/自有域 WAF，而不是重写计数。 |
| 启用新 Workers Caching 来“省请求额度” | 新机制命中仍计 Workers 请求，只免 Worker CPU；本项目也没有启用配置。启用它不能突破 100,000/日。 |
| 调整 32 MiB / 64 MiB 阈值或重写 Range 为整块读取 | 代码已流式读取，静态未发现必然超限；无压测数据就改阈值或重写可能引入内存/兼容性问题。先按 V-15 实测。 |
| 把 CORS 改成 Origin 白名单、删除 `x-oauth-scopes`、改 502 文案 | 不能修复 V-01 等根因；白名单不防脚本客户端，可能破坏公开调用；其余是风格/信息性偏好。 |
| 收紧 Azure 下载域到固定主机列表 | 这些域用于 GitHub 动态下载重定向，过度收紧可能破坏合法下载；未发现可控 Location/SSRF 证据。 |
| 让静态缓存键保留签名查询参数 | 会制造大量键和低命中率；当前定位是公开镜像，风险仅在私密签名链接场景。先用文档披露，真有需求再设计。 |
| 为 HTML 反代写完整消毒器/重写所有链接 | 超出最小必要修改；先保留或补充 CSP、回归关键页面即可。没有独立 HTML XSS 证据，不应做大改造。 |
| 为私有 Release 附件扩大通用 Token 注入或给 `github.com` 下载路径加 Token | 会把 V-01/V-02 的暴露面扩大到更多目标和更多凭据；应修正文档，功能需求另做窄白名单。 |
| 纯风格重构、换框架、新增依赖、给所有请求加结构化日志 | 没有对应安全或额度收益，增加维护面和日志配额消耗；O-03 先用现有错误日志。 |

## 9. 可优化点（独立章节，不等同于缺陷）

> 以下 5 项是 verifier 在 [verification.md](evidence/verification.md) §4 中保留的全部可优化项，没有遗漏；它们是“在安全修复之外还能获得实际收益”的增强，不应挤占 P0。每项都按现状与证据、优化做法、预期收益、成本/风险、建议优先级列出。

### O-01 修复 V-02 后，为公开仓库保留 Release 列表缓存

- **现状与证据：** [worker.js:431-432](../worker.js#L431-L432) 对匿名 GET Release 列表一律允许缓存；[worker.js:535-554](../worker.js#L535-L554) 用部署方 Token 回源后写入共享缓存，导致 V-02。最安全的修复是“有部署 Token 就完全不缓存 API”，但这会连公开仓库的 60 秒缓存收益一起丢掉。
- **优化做法：** 只有在确认仓库/响应是公开数据时才写共享缓存。可选方案：缓存未命中时先做一次匿名可见性检查（不把私有响应写入），或由部署方维护公开仓库白名单；私有仓库一律不缓存。必须保留“调用方带 Authorization 不读不写”和“Token 响应不直接共享”的边界。
- **预期收益：** 公开 Release 列表仍可在 60 秒内复用 Cache API，减少 GitHub API 请求和首字节延迟。示意：同一 URL 每秒 1 次、60 秒 TTL、无失败时，理想情况下约 59/60 的请求可被缓存吸收；这是假设性算术，不是实测命中率。
- **成本/风险：** 每次未命中多一次 GitHub 探测或需要维护白名单；公开性可能过期、仓库可能改名；实现不当会重新引入跨身份缓存。需要额外测试。
- **建议优先级：** **P2 · 暂不做。** 先按 V-02 用最简单方式禁用 Token 响应共享；安全稳定后再评估。

### O-02 API 缓存统一到单层：去掉 API 目标的正回源 TTL

- **现状与证据：** [worker.js:517-526](../worker.js#L517-L526) 对所有目标设置 `cacheTtlByStatus`，API 目标实际拿到 604800 秒；同时 [worker.js:535-554](../worker.js#L535-L554) 又用 Cache API 给 Release 列表 60 秒。两层策略、两套失效规则，是 V-07 的根源之一。
- **优化做法：** 对 `api.github.com` 不再传正 TTL 的 `cacheTtlByStatus`；如需进一步禁止回源层缓存，先实测运行时是否支持并生效，再使用 Fetch API 的 `cache: 'no-store'`，或只让显式 Cache API 管理允许公开缓存的响应。非 API 静态路径是否保留回源缓存，待实测后决定。
- **预期收益：** API 缓存行为只由代码中的 Cache API 分支控制；`CACHE_VERSION`、60 秒 TTL、32 MiB 阈值和 Authorization 隔离变得可预测，排障与审计成本降低，消除 V-07 的大部分不确定性。
- **成本/风险：** 若回源层此前确实缓存了 API，改动后未命中 Cache API 的 API 请求会更多直达 GitHub，GitHub 额度消耗可能上升；需用 `x-cache-status`、`cf-cache-status` 与 GitHub 额度头测量。静态路径若保留 `cacheTtlByStatus`，仍有第二层，不要声称 `CACHE_VERSION` 能清它。
- **建议优先级：** **P1 · 现在做（仅 API 目标）。** 它同时是 V-07 的低风险隔离措施。verifier 的总表把 O-02 归入 P2 优化目录，但其正文明确 API-only 动作现在做；本报告按实际动作归入 P1，与 V-07 是同一项工作，不重复计数。

### O-03 启用 Workers Logs 观察现有失败分支，而不是增加请求日志噪音

- **现状与证据：** [worker.js:312](../worker.js#L312)（限流计数写失败）、[worker.js:316](../worker.js#L316)（限流 fail-open）、[worker.js:553](../worker.js#L553)（API 缓存写失败）、[worker.js:646](../worker.js#L646)（tee 失败）、[worker.js:120](../worker.js#L120)、[worker.js:673](../worker.js#L673)（错误）已有 `console.warn/error`；但若部署未开启 Workers Logs，这些信号不可见，也无法量化缓存写入失败或限流放行次数。官方额度见 [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/)：Free 0.5 GB/天、7 天保留、单条 256 KB、00:00 UTC 恢复。
- **优化做法：** 在 Cloudflare 控制台为该 Worker 开启 Workers Logs，先只收集并筛选现有错误/警告；如需统计 429、403、上游 429、缓存命中率，再增加低基数、采样的结构化日志。不要记录 `Authorization`、Token、完整签名 query 或敏感响应体。
- **预期收益：** 能回答“缓存写失败多少次”“限流是否经常 fail-open”“GitHub 403/429 是否集中”等问题，缩短定位时间；先利用已有日志，代码改动可为零。
- **成本/风险：** 消耗 Free 每日 0.5 GB 日志额度，高流量时可能提前停止摄入；保留 7 天，不是长期指标系统；记录请求信息有隐私/密钥风险，高流量下需采样与脱敏。
- **建议优先级：** **P2 · 条件性建议。** 公开部署时建议先开启现有错误日志；不要求为了审计先加大量日志代码。

### O-04 为缓存命中增加 `If-Modified-Since` 条件响应

- **现状与证据：** [worker.js:453-458](../worker.js#L453-L458) 只比较客户端 `If-None-Match` 与缓存条目的 `ETag`，匹配才返回 304；客户端若只带 `If-Modified-Since`，会收到完整响应体。
- **优化做法：** 缓存条目有 `Last-Modified` 时解析并比较 `If-Modified-Since`；无效日期忽略；`If-None-Match` 优先于日期验证；保持现有 304 头/安全头行为。
- **预期收益：** 对仅使用日期验证器的客户端，把完整响应体降为 304，节省带宽和传输时间；对大文件/Range 场景可用命中日志衡量。
- **成本/风险：** 需处理日期解析、时区、未来日期和弱验证器；现代浏览器通常同时支持 ETag，实际收益可能有限；误判可能导致客户端拿不到更新内容，需测试。
- **建议优先级：** **P2 · 暂不做。** 优先级低于安全修复与文档修正，除非日志显示存在大量仅 IMS 的客户端。

### O-05 公开/团队部署把入口防护放在 Access 或自有域 WAF

- **现状与证据：** [worker.js:286-319](../worker.js#L286-L319) 的本站限流只在回源前生效，命中缓存不计数、单机房、非原子；[worker.js:446-479](../worker.js#L446-L479) 表明缓存命中洪水直接消耗 Workers 100k/日。README [第 106 行](../README.md#L106) 的“全局 WAF”表述不准确（V-10）。
- **优化做法：** 团队/私有使用优先 Cloudflare Access 做身份校验；公开匿名服务如使用自有域名，再评估 Free 的 1 条 WAF Rate Limiting 规则（固定 10 秒计数/10 秒缓解、仅 IP、按机房）。`workers.dev` 能否配置 zone 级规则需先核实。不要把 Access 强加给公开镜像，否则改变定位。
- **预期收益：** 在入口拦截明显的自动化滥用，减少进入 Worker 的请求与 GitHub 回源；团队场景下 Access 还能把 V-01/V-02 的匿名暴露面收窄到已认证用户。效果应以 Workers 请求量、429/1027 次数、GitHub 额度消耗衡量。
- **成本/风险：** Access 需要身份配置、会改变公开访问方式；Free WAF 仅 1 条规则、按机房、不是全局，不能保证拦截分布式攻击；自有域名才有 zone 级配置前提。它不是代码修复，不能替代 V-01/V-02。
- **建议优先级：** **P2 · 条件性实施。** 团队/私有部署建议优先评估 Access；公开高流量或自有域建议评估入口规则；个人低流量公开演示可先只修代码与文档。它是运维选择，不是所有部署的强制项。

## 10. 未验证事项、剩余风险与后续验证建议

### 10.1 必须补测的事项

| 主题 | 未验证内容 | 建议验证方式（只用测试账户/测试 Token/受控仓库） |
| --- | --- | --- |
| V-01 越权 | 匿名请求是否能用部署方 Token 访问非白名单 API、GraphQL、写方法；修复后是否全部拒绝 | 用仅能访问测试仓库的专用 PAT 部署到测试 Worker，匿名请求 `/api.github.com/user`、GraphQL、写方法和非白名单路径，检查响应与 GitHub 审计日志。不要用生产 Token。 |
| V-02 共享缓存 | 私有 Release 列表是否被 Token 回源后写入并由匿名读取；修复后是否消失 | 测试私有仓库创建 Release；匿名请求 `releases`，检查 `x-cache-status`；修复后匿名请求不得返回私有数据或 `MISS-API`/`HIT-API`。 |
| V-03 CSP/XSS | 当前 raw SVG 上游 CSP 头、Worker 返回头、浏览器是否执行脚本 | 用受控 SVG（无害标记）直接访问 raw 上游与代理，比较 `Content-Security-Policy`；在隔离浏览器测试脚本是否执行，并回归 HTML/普通 raw。 |
| V-04 HTTP 降级 | Workers 对 `http://api.github.com/...` 是升级、拒绝还是明文发送；修复后是否在注入前阻断 | 用测试 Token，在代理入口请求显式 `http://api.github.com/...`，确认响应/请求失败且 Token 未发送；检查修复后拒绝路径。 |
| V-16 私有附件 | 按 README UI 点击私有 Release 附件是否 404/需登录；手动 API asset 路径是否可用 | 在测试私有仓库按 UI 操作，观察代理路径、是否带 Token、返回码；验证后决定改文档或另做窄白名单。 |

### 10.2 缓存与免费账户专项验证

- **V-07 第二层缓存矩阵：** 在测试账户比较匿名、Token A、Token B 访问同一 `api.github.com` URL；记录 `cf-cache-status`、`Age`、`cf-ray`、`x-cache-status`。分别测试去掉正 TTL、启用 `cache: 'no-store'` 修复前后、递增 `CACHE_VERSION` 前后、>32 MiB 响应、raw 静态、`workers.dev` 与自定义域。若出现任何跨身份/跨版本/超阈值命中，按 P0 处理。
- **Cache API 与 Workers 计数：** 在测试 Worker 上记录一次 `caches.default.match` 命中前后的 Workers 请求指标，确认命中仍增加入口请求；确认 `workers.dev` 的 `caches.default.put/match` 当前可用。
- **原生 WAF / 日志：** 核实 Free 账户是否可在 `workers.dev` 配 zone 级 Rate Limiting；若不能，记录可用的替代入口防护（Access 需改变访问方式）。开启 Workers Logs 后观察错误分支与每日日志用量；不要用日志额度当指标库。
- **限流与性能边界：** 在独立测试环境压测同 IP 并发、跨机房、窗口边界、Cache API 失败时的 fail-open；测量 32 MiB `tee()` 并发内存/背压、`waitUntil` 缓存写入耗时、64 MiB Range 前缀读取 CPU、首页拼接 CPU。所有阈值调整以这些数据为依据。
- **README 待核实事实：** GitHub 静态下载源是否确实不发 `Cache-Control`；所有访客是否共用同一 Cloudflare 出口 IP；普通刷新/F5 在目标浏览器是否复用首页缓存；上游 `raw.githubusercontent.com` 当前 SVG CSP 头。未测前不要写成事实。

### 10.3 剩余风险

- **修复前的剩余风险：** 配置部署方 Token 时，V-01 可导致未授权读写，V-02 可泄露私有 Release 元数据，V-03 可能与 V-01 组合成同源脚本进一步借 Token；V-04 可能泄露明文凭据。无 Token 时仍有 V-03、V-06 和缓存不确定性。
- **即使完成 P0 仍需管理：** V-07 若未验证，回源层可能跨身份/跨版本缓存；本站限流是近似值，不能抵御分布式滥用；Free 100,000/日会被缓存命中洪水耗尽，Paid 可能产生费用。V-13 对私密签名链接、V-15 对高并发大文件的边界也尚未实测。
- **证据时效性：** Cloudflare/GitHub 文档、免费规则与产品默认行为会变化；本报告所有官方结论以 2026-12-19 为准。workers.dev 的 WAF/Cache API、GitHub 响应头和 CDN 行为都可能随平台更新而变化。
- **放行建议：** 在 P0 修复并完成 V-07/V-16 的测试账户验证前，不建议把带 Token 的本版本作为公开匿名服务上线；个人低流量试用也应使用最小权限、可撤销的测试 Token，并先修正文档中的额度预期。上述验证全部未运行。

## 11. 参考资料

### 11.1 Cloudflare 官方文档（均访问于 2026-12-19）

| 文档 | 用途 |
| --- | --- |
| [Workers Pricing](https://developers.cloudflare.com/workers/platform/pricing/) | Free 100,000/日、Paid 10M/月与超量价格、CPU/内存/子请求、Cache API 与新 Workers Caching 的请求/CPU 计费口径 |
| [Workers Limits](https://developers.cloudflare.com/workers/platform/limits/) | Free CPU、内存、子请求、同时连接、`waitUntil` 30 秒等限制 |
| [Cache API](https://developers.cloudflare.com/workers/runtime-apis/cache/) | `caches.default` 行为、按机房、`put` 限制、命中仍执行 Worker |
| [Workers Caching Limitations](https://developers.cloudflare.com/workers/cache/limitations/) | Cache API 命中仍执行 Worker；新 Workers Caching 的独立语义 |
| [Cache using fetch](https://developers.cloudflare.com/workers/examples/cache-using-fetch/) | `cacheEverything`、`cacheTtlByStatus` 覆盖源站指令的语义 |
| [Fetch API](https://developers.cloudflare.com/workers/runtime-apis/fetch/) | 无自动 HTTP→HTTPS 升级的保证；`cache` 模式 |
| [Request](https://developers.cloudflare.com/workers/runtime-apis/request/) | `RequestInit.cf` 缓存选项 |
| [How Cache works](https://developers.cloudflare.com/workers/reference/how-the-cache-works/) | Workers 默认缓存体系及跨域/源站规则 |
| [Default cache behavior](https://developers.cloudflare.com/cache/concepts/default-cache-behavior/) | 默认缓存对象、JSON/HTML 与扩展名行为 |
| [Origin Cache Control](https://developers.cloudflare.com/cache/concepts/cache-control/) | 带 Authorization 响应可缓存的条件 |
| [Rate limiting rules](https://developers.cloudflare.com/waf/rate-limiting-rules/) | Free 1 条规则、字段、计数与周期限制；Paid 差异 |
| [Request rate calculation](https://developers.cloudflare.com/waf/rate-limiting-rules/request-rate/) | 计数器不跨机房共享，同一地理位置机房除外 |
| [Workers Rate Limiting binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) | Workers 自带限流绑定与 WAF 规则不是同一机制，且同样为按机房近似 |
| [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/) | Free 0.5 GB/天、7 天保留、256 KB/条；Paid 口径 |
| [Observability Pricing](https://developers.cloudflare.com/observability/pricing/) | Workers Logs 的 Free/Paid 额度与 5 TB/日硬上限 |

辅助记录：Cloudflare 文档仓库提交 [935b0366](https://github.com/cloudflare/cloudflare-docs/commit/935b0366c6ca1576f47365c680dd62b83df16b5d)（移除 workers.dev Cache API 限制，2025-03-05）；该提交只证明文档已更新，不代表本部署已实测。

### 11.2 GitHub 官方文档（访问于 2026-12-19）

| 文档 | 用途 |
| --- | --- |
| [Rate limits for the REST API](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api) | 匿名 60 次/小时按来源 IP、PAT 5,000 次/小时、403/429 与 `remaining/reset` 语义 |
| [Managing personal access tokens](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens) | PAT 类型、权限与最小授权背景 |
| [Scopes for OAuth apps](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps) | Classic `repo` 与 `workflow` 等 scope 的范围 |
| [Permissions for fine-grained PATs](https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens) | Fine-grained 权限背景；本次未逐项实测具体端点 |

### 11.3 第三方公开观察（仅用于 V-03 线索，不是 Cloudflare/GitHub 官方结论）

- [edgar-bonet/test-svg-mime](https://github.com/edgar-bonet/test-svg-mime)：关于 raw GitHub SVG 响应 MIME 与 CSP 的公开材料。
- [Context: Playwright MCP browser evaluate hangs](https://www.context.dev/blog/playwright-mcp-browser-evaluate-hangs)：公开记录 raw SVG 的 CSP 观察。

上述第三方材料未在本次审计环境中直接联网复核，当前上游响应头仍须部署前实测。

### 11.4 项目文件、提交与审计底稿

- 项目版本：[commit 82ad756](https://github.com/qfmc7040/CF-GH-Proxy/commit/82ad75619d3740298bf6d9e54c1c7d2d8985a833)；源码：[worker.js](../worker.js)；说明：[README.md](../README.md)。
- 官方事实底稿：[cf-docs.md](evidence/cf-docs.md)。
- 运行时与免费额度底稿：[runtime-quota.md](evidence/runtime-quota.md)。
- 认证、缓存隔离与滥用底稿：[security-abuse.md](evidence/security-abuse.md)。
- 统一核验与裁剪台账：[verification.md](evidence/verification.md)（SHA-256 `71DB505379AD83F2D696569B1698A2A0E74D09DA87222818F930B8B8B876C3CF`）。
- 审计边界：本次只新增审计证据与本报告，未改 `worker.js`、`README.md`、配置或业务文件；未部署、未压测、未使用真实账户或 Token。
