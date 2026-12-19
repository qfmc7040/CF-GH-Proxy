# 运行时、缓存与免费额度审计（worker.js / README）

- 审计对象：`E:\Git Fork\CF-GH-Proxy\worker.js`（2536 行，Service Worker 语法，单文件无 wrangler 配置）、`README.md`（110 行）
- 基线：commit `82ad75619d3740298bf6d9e54c1c7d2d8985a833`，工作区干净
- 审计人：runtime-auditor（task t2）
- 官方资料抓取日期：2026-12-19（以下“官方依据”均来自当日抓取的 developers.cloudflare.com）
- 方法：只读通读代码；未部署、未登录、未发送任何会消耗真实账户额度的请求；未做压测。凡依赖运行时实际表现的结论均单列为“需实测”，不当作已确认缺陷。

---

## 0. 结论摘要（先看这里）

1. **Workers 每日 100,000 次请求额度按“进入 Worker 的请求”计。Cache API 命中（`x-cache-status: HIT` / `HIT-RANGE` / `HIT-304` / `MISS-API` 之后的后续 `HIT`）都已经执行了 Worker，照常计入每日额度，也照常消耗 CPU 时间。** 官方定价页明确写着 Workers 在 Cloudflare 缓存之前运行，缓存命中仍计费；只有可选的 Workers Caching（不执行 Worker 直接返回缓存）才不计。本仓库没有启用 Workers Caching。→ 见 RQ-01。
2. **README 并没有直接写“边缘缓存命中不计 Workers 每日请求额度”，但 L105、L106 两条并排时“额度”一词发生了漂移**：L106 的“命中边缘缓存的请求不计入额度”说的是**本站自己实现的 30 秒 300 次限流计数**（代码确实如此：缓存查询在限流之前），不是 Cloudflare 每日额度；L105 的“缓存后刷新不再触发 Worker 执行，可直接省每日请求额度”说的是**浏览器 HTTP 缓存**（这部分基本成立，但“刷新”一词不准确）。任务书里的转述需要按此校正。→ 见 RQ-01、RQ-07。
3. **README L106 的“原生 Rate Limiting 规则……计数全局共享”是错误说法。** Cloudflare WAF Rate Limiting 的计数器按机房独立统计，官方明确“不支持全网共享计数器”；Workers Rate Limiting 绑定同样是“每个 Cloudflare location 独立、近似、最终一致”，严格全局需要 Durable Objects。而且 Free 计划 WAF 限流规则只有 1 条、表达式仅支持 Path / Verified Bot、计数特征仅 IP、计数周期固定 10 秒、缓解时长固定 10 秒，配不出“30 秒 300 次”；`*.workers.dev` 也没有用户可配置的 zone。→ 见 RQ-02。
4. **`worker.js:522-525` 给所有回源 fetch 加了 `cf.cacheTtlByStatus: { "200-299": cacheTtl }`，这是与 Cache API 并行的第二层缓存（Cloudflare 默认 fetch 缓存，键是原始目标 URL），不受 `CACHE_VERSION`、32MB 阈值、`apiCacheable`（无 Authorization 才缓存）这些代码层控制。** 官方对 `cacheTtlByStatus` 的描述是“命中状态码就按指定时间缓存并覆盖源站的缓存指令”。如果它在 `workers.dev` 部署上实际生效，会带来三个问题：(a) `CACHE_VERSION` +1 不能保证旧内容立即不可见（fetch 缓存最多再留旧 TTL）；(b) 带调用方 `Authorization` 的 `api.github.com` 响应可能进入 fetch 缓存并在 60 秒内被其他调用方复用，绕过 `worker.js:431-432` 的隔离判断；(c) >32MB 文件仍可能被 Cloudflare CDN（Free 单文件上限 512MB）缓存。**这三条都取决于运行时实际行为，官方文档没有给出“cacheTtlByStatus × Authorization × workers.dev”的组合结论，必须实测确认；未实测前按潜在 High 风险对待，不当作已确认漏洞。** → 见 RQ-03。
5. **限流实现 `checkRateLimit` 是基于 Cache API 的读-改-写，不原子、不全局、失败 fail-open。** 单机房内并发请求会丢计数，窗口边界有双倍突发，`cache.put` 失败只打日志。README 没有声称它原子或全局，但“单 IP 额度 30 秒 300 次”的表述容易被读成硬上限。属于合理取舍（零成本近似限流），但文档应写明 best-effort。→ 见 RQ-04。
6. **`worker.js:639-642` 的 `cache.put` 是唯一没有 `.catch()` 的 `waitUntil`**，且该分支没有像其他分支那样删除上游的 `Set-Cookie`。前者会产生未处理的 Promise 拒绝日志；后者会让带 `Set-Cookie` 的 200 响应永不进 Cache API、同时把 Cookie 透传给客户端。低概率、小改动。→ 见 RQ-06。
7. **资源限制方面未发现“确定会超限”的代码路径。** 64MB Range 切片是流式 `getReader()` + `subarray()`，不是 `arrayBuffer()`，不会把 64MB 整体读进内存；`await response.text()` 只出现在 artifact 403/404 的错误体（通常很小）；首页大 HTML 是模块级字符串常量拼接，量级几十 KB。32MB `tee()` 与 64MB 切片在 Free 的 10ms CPU / 128MB 内存下是否安全**没有压测就不能下结论**，列在“需实测”清单（RQ-09）。最深调用链约 6 次 fetch + 4 次 Cache API 调用，低于 Free 每请求 50 个 subrequest 的上限，且串行不占并发连接。→ 见 RQ-09、RQ-10。
8. **正面确认**：`caches.default` 在 `*.workers.dev` 上现在可用（旧的 workers.dev 限制已由 Cloudflare 移除）；`https://cache.key.v2/...` 与 `https://cache.internal/rate-limit/...` 是合法 URL 键；静态资源清 query、API 保留完整 query 的键设计正确；206 不会进 `cache.put`；API 缓存的读/写都以“调用方未带 Authorization”为前提（在 Cache API 这一层成立）；限流确实只统计回源请求。→ 见 RQ-10。

**未发现 Critical 级已确认问题。** RQ-03 若实测坐实“带 Authorization 的 API 响应进入 fetch 缓存并被跨身份复用”，应升级为 High/Critical 并必须修改。

---

## 1. 官方事实基线（2026-12-19 抓取）

| # | 事实 | 官方依据 |
|---|------|----------|
| F1 | Workers Free：**100,000 请求/日**，UTC 00:00 重置；超出后 Worker 返回错误 1027，直到重置 | [Workers Limits](https://developers.cloudflare.com/workers/platform/limits/)、[Pricing](https://developers.cloudflare.com/workers/platform/pricing/) |
| F2 | Workers Free：每次调用 **10ms CPU 时间**；**128MB 内存/isolate**；每请求 **50 个 subrequest**；**6 个同时连接**；URL 16KB、请求头 128KB、请求体 100MB（Free）；`waitUntil` 在响应后最多 30 秒，超时错误 1027；CPU/内存超限错误 1102 | [Workers Limits](https://developers.cloudflare.com/workers/platform/limits/) |
| F3 | **计费口径**：“Only requests that hit a Worker will count against your limits and your bill. Since Cloudflare Workers runs before the Cloudflare cache, the caching of a request still incurs costs.” Workers Caching 命中（不执行 Worker）才按每请求计费但不耗 CPU | [Pricing](https://developers.cloudflare.com/workers/platform/pricing/) |
| F4 | Cache API：单机房存储，**不复制**到其他机房；`delete` 只作用于当前机房；不支持 tiered caching；`caches.default` 与 `fetch()` 共享同一个默认缓存；Cache API 调用计入每请求 50 次上限；单对象上限 512MB | [Cache API](https://developers.cloudflare.com/workers/runtime-apis/cache/)、[How the Cache Works](https://developers.cloudflare.com/workers/reference/how-the-cache-works/) |
| F5 | `*.workers.dev` 部署**可用** Cache API（旧限制已移除，见 cloudflare-docs commit `935b0366c6ca1576f47365c680dd62b83df16b5d` “Remove workers.dev Cache API restriction”）；Dashboard 编辑器 / Playground 预览无效；被 Cloudflare Access 前置的 Worker 不可用 | [Cache API](https://developers.cloudflare.com/workers/runtime-apis/cache/)、[commit](https://github.com/cloudflare/cloudflare-docs/commit/935b0366c6ca1576f47365c680dd62b83df16b5d) |
| F6 | `cache.put`：请求方法须 GET；响应不能是 206；不能带 `Vary: *`；带 `Set-Cookie` 不缓存；`Cache-Control: no-cache` 或对象过大返回 413；**成功也返回 `undefined`**（不保证真的落盘） | [Cache API](https://developers.cloudflare.com/workers/runtime-apis/cache/) |
| F7 | `cache.match`：不向源站发请求；自身支持 Range / If-Modified-Since / If-None-Match 处理（本代码用合成键，不带这些头，所以不触发内置分支） | [Cache API](https://developers.cloudflare.com/workers/runtime-apis/cache/) |
| F8 | `fetch(url, {cf:{cacheTtlByStatus}})`：“If the response to this request has a status code that matches, **Cloudflare will cache for the instructed time and override cache instructives sent by the origin**.” 仅 GET/HEAD；`cacheEverything:false` 只是不把全部扩展名当静态资源，不等于关闭缓存 | [Request cf options](https://developers.cloudflare.com/workers/runtime-apis/request/) |
| F9 | Origin Cache Control 在 Free/Pro/Business 默认开启：带 `Authorization` 的请求只有在响应 `Cache-Control` 同时含 `public`、`s-maxage` 或 `must-revalidate` 时才缓存；`private`/`no-store` 在两种模式下都不缓存；`Set-Cookie` 默认不缓存 | [Cache-Control](https://developers.cloudflare.com/cache/concepts/cache-control/)、[Default cache behavior](https://developers.cloudflare.com/cache/concepts/default-cache-behavior/)、[Cache behavior](https://developers.cloudflare.com/cache/concepts/cache-behavior/) |
| F10 | Cloudflare CDN 默认不缓存 HTML/JSON（按扩展名），无 Cache-Control 时按状态码默认 TTL（200/206/301=120m，302/303=20m，404/410=3m）；Free 单文件缓存上限 512MB | [Default cache behavior](https://developers.cloudflare.com/cache/concepts/default-cache-behavior/) |
| F11 | WAF Rate Limiting：计数器**按机房独立**，官方明确“不支持全网共享”；存在延迟、不保证精确。Free 计划：**1 条规则**、表达式字段仅 Path / Verified Bot、计数特征仅 IP、**计数周期仅 10 秒**、**缓解时长仅 10 秒** | [Rate limiting rules](https://developers.cloudflare.com/waf/rate-limiting-rules/)、[Request rate calculation](https://developers.cloudflare.com/waf/rate-limiting-rules/request-rate/) |
| F12 | Workers Rate Limiting 绑定：“Rate limits are approximate and **apply separately in each Cloudflare location**… Requests can exceed your configured limit while counts update in the background”；严格全局需 Durable Objects；周期只能是 10s 或 60s | [Workers Rate Limiting](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) |
| F13 | Workers Caching（让 Cloudflare 直接返回缓存、不执行 Worker）需显式启用（wrangler 配置 `cache.enabled`），默认关闭 | [Workers Caching](https://developers.cloudflare.com/workers/cache/)、[Configuration](https://developers.cloudflare.com/workers/cache/configuration/) |
| F14 | 浏览器缓存与边缘缓存：浏览器按 `Cache-Control` 决定是否发请求，浏览器命中时请求根本不离开本机、不触发 Worker；边缘缓存（Cache API）命中仍要 Worker 先运行再 `match` | [How the Cache Works](https://developers.cloudflare.com/workers/reference/how-the-cache-works/)、F3 |

---

## 2. 请求生命周期与额度计入口径（已确认）

```
请求 → Cloudflare 边缘
  ├─ 若被 WAF 等前置拦截 → 不进 Worker，不计 Workers 请求额度
  └─ 否则 → 执行 Worker（fetchHandler），计 1 次请求 + CPU 时间
        ├─ OPTIONS → PREFLIGHT_RESP（worker.js:329）
        ├─ ?q= 短链 → 301/302（worker.js:333-350）
        ├─ 无路径 → serveIndex()（worker.js:359, 2298-2536）
        ├─ artifact 页面地址 → 302（worker.js:362-365）
        ├─ GITHUB_PATTERNS 命中 → proxyRequest（worker.js:367-369, 411-676）
        │     ├─ Cache API match 命中 → 直接返回 HIT / HIT-304 / HIT-RANGE（446-475）
        │     │     └─ 已计 1 次 Workers 请求；不经过 checkRateLimit；不耗 GitHub 额度
        │     ├─ checkRateLimit（478）→ 30s 窗口计数（基于 Cache API）
        │     ├─ 回源 fetch（517-526）
        │     └─ 写 Cache API（waitUntil，后台）→ 返回
        └─ 其它 → 404（worker.js:371）
```

- **进 Worker 即计数**：包括缓存命中、304、429、OPTIONS 预检、404、301/302、502。README L105-106 没有逐项说明这一点。
- **Cache API 命中 = 1 次 Workers 请求**：因为 Cloudflare 先执行 Worker，`cache.match` 是 Worker 内部调用。官方定价页 F3 明确“Workers runs before the Cloudflare cache… caching of a request still incurs costs”；Workers Caching 的说明页也写明“Requests served from a Worker's cache are billed at the same per-request rate as any other request. CPU time is only billed when the Worker runs.”（F3/F13）。本仓库没有 wrangler 配置，也没有启用 Workers Caching，所以不存在“不执行 Worker 直接返回缓存”的路径。
- **浏览器缓存命中 = 0 次 Worker 请求**：请求未发出。但 `Cache-Control: max-age=3600` 只对“正常导航/重新打开”生效；F5 刷新通常带 `Cache-Control: max-age=0` 重新验证，会再次打到 Worker（RQ-07）。
- **本站限流只统计回源请求**：`cache.match` 在 `worker.js:446-475`，`checkRateLimit` 在 `worker.js:478`，缓存命中提前 return，所以命中确实不增加 `rl:<ip>:<window>` 计数。这只能省“本站自建的 30s/300 限流名额”，**不能省 Workers 每日 100k**。

---

## 3. 发现清单（按优先级）

> 等级：Critical > High > Medium > Low > Info；类别：Bug / Risk / Doc mismatch / Verified positive。
> “是否必须修改”仅针对必要修改，不为风格或凑数提建议。

### RQ-01 · High · Doc mismatch（含代码注释）——把“本站限流额度”和“Workers 每日额度”混在一起，读者会误以为边缘缓存命中不耗 Workers 额度

- **位置**：`README.md:105`、`README.md:106`；对应代码注释 `worker.js:26`、`worker.js:2530`、`worker.js:477`
- **原文**：
  - L105：“首页 HTML 也带 `Cache-Control: public, max-age=3600`……首页是纯静态模板，**缓存后刷新不再触发 Worker 执行，可直接省每日请求额度**；代价是改了首页样式后老访客最长要等 1 小时才看到新版本……”
  - L106：“限流只统计需要回源的请求：**命中边缘缓存的请求不计入额度**，因此单 IP 额度放宽为 30 秒 300 次。若需要更强的全局防护，建议在 Cloudflare 面板另配原生 Rate Limiting 规则（在边缘层拦截，不占用 Worker 执行时间，且计数全局共享）。”
  - 代码注释 `worker.js:477`：“限流放在缓存查询之后：命中缓存不计额度，也省掉两次 Cache API 往返。”
- **机制**：
  - L106 的“额度”是 `checkRateLimit` 的 `RATE_LIMIT_MAX = 300`（`worker.js:18`、`286-319`），不是 Cloudflare 额度。缓存命中时 Worker 仍然执行、仍然计入每日 100,000 次请求；只是不进入 `checkRateLimit`。
  - L105 的“缓存”是**浏览器**缓存（`Cache-Control: public, max-age=3600`，`worker.js:2531`），不是边缘缓存；首页 `serveIndex()` 没有任何 `cache.put`（`worker.js:2526-2535`），所以 Cloudflare 边缘根本不存首页。命中浏览器缓存确实不发请求、不触发 Worker、不计额度；但“刷新”通常指 F5/重新加载，浏览器会发重新验证请求，Worker 仍会被调用。
  - 两句相邻，且都写“额度/每日请求额度”，很容易被读成“命中边缘缓存就不耗 Workers 每日额度”，进而错误估算 100k/日容量。任务书中的“README 称命中边缘缓存不计入额度/省每日请求额度”即源于此；严格按字面，L106 说的是限流计数、L105 说的是浏览器缓存，**README 并未直接写“边缘缓存命中不计 Workers 每日请求”**。
- **影响**：容量规划错误（以为热点内容免费）；用户误判 100k/日 的真实消耗。实际：每次 `HIT` 都计 1 次请求。
- **触发条件**：任何 Cache API 命中（普通 HIT、HIT-304、HIT-RANGE、API HIT）；任何 OPTIONS/404/302。
- **是否必须修改**：**必须改文档**（非阻塞代码）。建议 L106 改为“本站限流只统计回源请求，命中边缘缓存不占本站 30 秒 300 次限流名额；但每次请求仍会执行 Worker，仍计入 Workers 每日 100,000 次额度并消耗 CPU”。L105 改为“浏览器命中强缓存时不再发请求、不触发 Worker；普通刷新会重新验证，仍会执行 Worker”。`worker.js:477`、`worker.js:26`、`worker.js:2530` 的“额度”措辞同步改为“限流计数/浏览器缓存省请求”。
- **官方依据**：F1、F3、F13、F14。

### RQ-02 · High · Doc mismatch ——“原生 Rate Limiting 规则计数全局共享”不成立；Free 也配不出“30 秒 300 次”

- **位置**：`README.md:106`
- **原文**：“若需要更强的全局防护，建议在 Cloudflare 面板另配原生 Rate Limiting 规则（在边缘层拦截，不占用 Worker 执行时间，且**计数全局共享**）。”
- **机制**：
  - WAF Rate Limiting：官方“Rate limiting rules are not designed to allow a precise number of requests to reach your origin… counters work, including their **per-data-center scope**”（F11）。计数不跨机房合并，所以不是“全局共享”。（“在边缘层拦截、不占用 Worker 执行时间”这点成立：被拦请求不进 Worker，不计 Workers 请求额度。）
  - Free 计划 WAF 限流规则的限制（F11）：1 条规则；表达式字段仅 Path / Verified Bot；计数特征仅 IP；**计数周期只能 10 秒、缓解时长只能 10 秒**。因此无法照搬 Worker 的“30 秒 300 次”；只能做“10 秒 N 次、拦截 10 秒”之类的近似。
  - `*.workers.dev` 是 Cloudflare 托管的共享域，用户不能给它配置 zone 级 WAF 规则（**推断，基于 WAF 规则按 zone 配置；控制台实际操作待核实**）。要用 WAF 限流需绑定自定义域。
  - Workers 自带的 Rate Limiting 绑定也不是全局的：官方“approximate and apply separately in each Cloudflare location… 严格跨机房需 Durable Objects”（F12）。
- **影响**：读者可能以为“在面板加一条规则就有全局限流”，实际每个机房各 300（甚至各 10 秒窗口），不同地区流量互不累计；Free 计划下也无法精确复刻 30s/300。安全决策被误导。
- **触发条件**：分布式来源（多机房）的滥用；或按 README 去 Free 计划找“30 秒 300 次”的 WAF 配置。
- **是否必须修改**：**必须改文档**。建议改写为：“Cloudflare 原生限流与 Workers 限流绑定均为**单机房、近似**计数；WAF 限流在 Free 计划仅 1 条规则、10 秒计数/10 秒缓解，且需自有 zone（自定义域）。需要严格全局限流需用 Durable Objects（付费）。”
- **官方依据**：F11、F12。

### RQ-03 · High（潜在，需实测）· Risk —— `cf.cacheTtlByStatus` 在 Cache API 之外开了第二层缓存，可能绕过 `CACHE_VERSION`、32MB 阈值与 `apiCacheable` 的身份隔离

- **位置**：`worker.js:517-526`（尤其 `523-524`）；相关：`worker.js:431-432`、`439`、`441`、`639-642`、`680-683`；README `95`、`99`、`94`
- **代码**：
  ```js
  const response = await handleProxyFetch(urlObj, {
      method: req.method,
      headers: reqHdrNew,
      redirect: 'manual',
      body: req.body,
      cf: {
          cacheEverything: false,
          cacheTtlByStatus: { "200-299": cacheTtl }
      }
  }, 0, trail)
  ```
  这层 `cf` 选项对所有回源 fetch 生效（`cacheTtl` = `MUTABLE_REF_TTL` 300 或 `CACHE_TTL` 604800，`worker.js:425`），不只针对 Cache API 写入成功的响应。
- **机制（官方文档口径）**：F8 明确 `cacheTtlByStatus` 会在状态码匹配时“让 Cloudflare 按指定时间缓存，并**覆盖源站的缓存指令**”。这是 Cloudflare 默认缓存（fetch 缓存）层，键是**原始目标 URL**（如 `https://raw.githubusercontent.com/...`），与代码自己算的 `https://cache.key.v2/...` 不是同一个键；`cacheEverything: false` 只是不把全部扩展名当静态资源，不会禁用 `cacheTtlByStatus`。因此每个回源 fetch 都可能在 Cloudflare 缓存里留下一个不受本代码控制的副本。
- **由此可能产生的三个问题（均待实测确认）**：
  1. **`CACHE_VERSION` 失效范围**：README L95 说“全网旧键立即不再命中，不用等条目自然过期”。对 Cache API 层成立（新键不再 match 旧条目）；但 fetch 缓存层按原始 URL 存，旧内容最多还会按旧 `cacheTtl`（默认 7 天）被 `fetch()` 命中，直到自然过期。`cache.match` 未命中后回源时可能拿到 fetch 层的旧响应，再写进新键。
  2. **API 身份隔离被绕过（潜在最严重）**：`worker.js:431-432` 的 `apiCacheable` 只在“调用方未带 `Authorization`”时让 Cache API 读写，注释（`429-430`）说明“同一个 URL 对不同身份可能返回不同数据”。但 `cacheTtlByStatus: {"200-299": 60}` 同样施加在带调用方 Token 的 `api.github.com` 请求上。GitHub API 响应通常是 `Cache-Control: private, max-age=60, s-maxage=60` 且 `Vary: Accept, Authorization, ...`。按 F9，`private` 默认阻止缓存、带 Authorization 的请求仅当响应含 `public/s-maxage/must-revalidate` 才可缓存——但 F8 说 `cacheTtlByStatus` 会“override cache instructives sent by the origin”，是否连 `private` 与 Authorization 规则一起覆盖，官方文档没有明说；Cloudflare 默认也不按 `Vary: Authorization` 分键。**若 fetch 层确实缓存了带调用方 Token 的响应，60 秒内同一 URL 的其他请求（哪怕没带 Token、或带别人的 Token）会直接从 Cloudflare 缓存拿到该响应，绕过 `apiCacheable` 判断，可能造成私有仓库 Release 数据跨身份泄露。**
  3. **32MB 阈值被绕过**：README L99 说“只缓存 32 MB 以内的响应；更大的文件直接流式回源，不写边缘缓存”。这只约束了 Cache API 的 `cache.put`（`worker.js:631`）；`cacheTtlByStatus` 对 >32MB 的 200 响应同样生效，而 Cloudflare CDN 的 Free 单文件缓存上限是 512MB（F10），大文件仍可能被 fetch 缓存层存下来。
- **影响**：若成立，缓存失效语义、身份隔离、大文件策略三处文档承诺都不成立；最坏情况是跨用户数据泄露。
- **触发条件**：`workers.dev` 或自定义域上的真实回源请求；带调用方 `Authorization` 访问 `api.github.com`；`CACHE_VERSION` 升级后的旧内容；>32MB 的 200 响应。
- **是否必须修改**：**先实测，后决定**。实测方法（由有权限的部署方在测试环境做，不消耗生产额度）：对同一 URL 用带 Token 的请求后立刻用无 Token 请求，检查是否返回相同私有数据并观察 `cf-cache-status`；升级 `CACHE_VERSION` 后检查旧内容是否仍被返回；请求一个 >32MB 文件两次看 `cf-cache-status` 与回源日志。若确认 fetch 层会缓存：API 目标应去掉 `cacheTtlByStatus`（或改为不缓存），并评估只由 Cache API 统一管理缓存；同时修正 README L95/L99/L94。
- **官方依据**：F8、F9、F10、F4（“caches.default 与 fetch 共享同一默认缓存”但键不同）。

### RQ-04 · Medium · Risk —— 限流计数器基于 Cache API，非原子、单机房、窗口边界双倍突发、失败 fail-open

- **位置**：`worker.js:286-319`（`295` match → `299` `await cached.text()` → `302-308` 判断 → `310-312` waitUntil `put`）；配置 `worker.js:16-18`；README `106`
- **机制**：
  - **非原子**：`match` 读旧值 → 内存里 `+1` → `put` 写回，全程无锁。同一机房内 N 个并发回源请求可能同时读到 k，各自写 k+1，计数丢失。实际放行量可明显超过 300/30s；并发越高偏差越大。
  - **非全局**：Cache API 按机房存储（F4），每个机房各自允许 300/30s；攻击分散到 M 个机房时全局上限约为 M×300/30s。
  - **固定窗口**：`Math.floor(now / 30)`（`worker.js:290`）。窗口交界处可在极短时间内先打满上一窗口再打满下一窗口，瞬时约 2×300。
  - **写入在后台**：`event.waitUntil(cache.put(...).catch(warn))`（`310-312`）。`put` 失败只 `console.warn`，计数不增加；若 Cache API 持续失败则等于不限流。`cache.put` 成功返回 `undefined` 也不代表一定落盘（F6）。
  - **IP 缺失**：`req.headers.get('cf-connecting-ip') || 'unknown'`（`288`）。正常经 Cloudflare 入站的请求该头总存在；异常场景（如非 Cloudflare 来源/本地测试）所有请求会归到 `unknown` 共用 300/30s。
  - **fail-open**：整个 `checkRateLimit` 包在 `try/catch`，异常时 `return null`（`315-318`），放行。
  - **只统计回源**：`478` 在缓存命中分支之后调用；OPTIONS、404、301/302 也不经过限流。这些行为本身与 README 描述一致，是设计取舍。
  - 缓存键 `https://cache.internal/rate-limit/rl:<ip>:<window>` 含公网 IP 明文（仅内部键，不返回给客户端，不构成泄露）。
- **影响**：30 秒 300 次是近似值而非硬上限；单机房内可被并发绕过；多机房各自计数。对本项目（个人/小团队代理，防误用而非防 DDoS）可接受。
- **触发条件**：高并发同 IP 回源；跨机房访问；Cache API 写入失败；窗口边界。
- **是否必须修改**：**代码可不改（合理取舍）**；**README 建议补一句**“本站限流为基于 Cache API 的单机房近似计数，非原子、非全局，仅用于防误用；需要严格全局限制请用 Durable Objects”。不建议为此引入 Durable Objects（需付费、改架构）或 Workers Rate Limiting 绑定（仍需 wrangler 配置且同样是单机房近似）。
- **官方依据**：F4、F6、F11、F12。

### RQ-05 · Medium · Doc mismatch ——“只有用部署方 `GITHUB_TOKEN` 取到的结果才会被缓存”不准确：未配 Token 时匿名结果同样会被缓存

- **位置**：`README.md:94`；代码 `worker.js:431-432`、`501-505`、`535-554`
- **原文**：“调用方自带 `Authorization` 时既读不到也写不进这层缓存，避免把某个身份的数据发给别人；**只有用部署方 `GITHUB_TOKEN` 取到的结果才会被缓存**。”
- **机制**：`apiCacheable = isApiTarget && req.method === 'GET' && !req.headers.get('authorization') && isCacheableApiPath(urlObj)`。它只判断调用方有没有带 Authorization，并不要求 `serverGithubToken()` 存在。`worker.js:504-505` 只有在 `serverToken` 存在时才补 `Authorization`；未配置 Token 时以匿名身份请求 GitHub，200 响应照样走 `535-554` 的 `tee` + `cache.put`。所以缓存里放的是“**调用方未自带 Authorization 的请求结果**：有部署方 Token 时是 Token 身份，没有时是匿名身份”。
- **影响**：文档表述不准确；无安全后果（匿名 Release 列表是公开数据）。但读者会误以为未配 Token 时不缓存。
- **触发条件**：未配置 `GITHUB_TOKEN` 且访问 Release 列表。
- **是否必须修改**：**必须改文档（一句话）**。建议改为“只缓存调用方未自带 `Authorization` 的请求结果（由部署方 Token 或匿名身份取得）”。
- **官方依据**：无（纯代码与文档对照）。

### RQ-06 · Medium · Bug/Risk —— 唯一的 `waitUntil(cache.put())` 没有 `.catch()`，且该分支未删除 `Set-Cookie`

- **位置**：`worker.js:639-642`（对比 `worker.js:310-312`、`550-553` 都有 `.catch()`）；`worker.js:632-644`（对比 `worker.js:656`、`660`、`533` 删除了 `set-cookie`）
- **机制**：
  - `e.waitUntil(cache.put(cacheKey, new Response(forCache, {status, headers: finalHeaders})))` 没有 `.catch()`。`cache.put` 在以下情况会拒绝：响应为 206（此处不会，206 已在 `626-629` 提前 return）、请求方法非 GET（不会）、`Vary: *`、`Cache-Control: no-cache`（会被上游覆盖为 `public, max-age=...`，不会）或超出大小（Cache API 单对象 512MB，`shouldCache` 已限 32MB）。实际最可能触发的是上游响应带 `Vary: *`，或运行时瞬时错误。未处理的 Promise 拒绝不影响已返回的客户端响应，但会进入 Workers Logs/错误观测，且 `try/catch`（`645`）捕获不到异步拒绝。
  - `finalHeaders` 直接复制上游响应头（`622`），该分支没有 `finalHeaders.delete('set-cookie')`。按 F6，带 `Set-Cookie` 的响应不会被 Cache API 缓存（静默，不报错），同时 `Set-Cookie` 会被发给客户端。GitHub 静态下载/Release 资产通常不带 `Set-Cookie`，所以触发概率低；但一旦上游带（例如某些登录态/边缘行为），这条路径会“缓存永远不命中 + 把上游 Cookie 透传给代理用户”。
- **影响**：缓存写入失败变成未处理拒绝（观测噪音、无重试/降级标记）；带 Set-Cookie 的上游响应会污染客户端 Cookie 且该 URL 永远不缓存。
- **触发条件**：`cache.put` 异步拒绝；上游 200 响应带 `Set-Cookie`。
- **是否必须修改**：**建议修（小改动，非阻塞）**：`639-642` 补 `.catch(err => console.warn('Cache API response failed', err))`；`633` 附近加 `finalHeaders.delete('set-cookie')`（与 `533`、`656`、`660` 一致）。
- **官方依据**：F6。

### RQ-07 · Low · Doc mismatch ——“缓存后刷新不再触发 Worker 执行”中的“刷新”不准确

- **位置**：`README.md:105`；代码 `worker.js:2530-2531`
- **机制**：`Cache-Control: public, max-age=3600` 由浏览器遵守。普通导航、地址栏重新打开、前进后退在 1 小时内走浏览器缓存，不发请求、不执行 Worker（成立）。但浏览器“刷新/重新加载”（F5、地址栏回车重载）通常会带 `Cache-Control: max-age=0` 或 `Pragma: no-cache` 重新验证，请求仍会到达 Worker；`serveIndex()` 不检查条件头、没有 ETag，会重新返回完整 200 HTML，Worker 照常计 1 次请求。另外首页没有 `cache.put`，边缘不缓存首页。
- **影响**：用户以为“刷新也免费”，实际 F5 仍消耗额度；影响很小，但措辞应准确。
- **触发条件**：用户按刷新键。
- **是否必须修改**：**建议改文档**：把“缓存后刷新”改为“浏览器命中强缓存期间（普通访问/重新打开）不再触发 Worker；手动刷新仍会执行 Worker”。
- **官方依据**：F14。

### RQ-08 · Low · Doc mismatch ——命中时重写 `Cache-Control` 并不能缩短“边缘条目”的剩余 TTL，真正兜底的是 `CACHE_VERSION`

- **位置**：`README.md:96`；代码 `worker.js:461-468`、`450`、`2526-2535`
- **原文**：“命中缓存时用当前配置重写 API 的 `Cache-Control`，不信任条目里存的旧值：否则一次错误的 `max-age` 会让这个键在边缘滞留很久。”
- **机制**：`hitHeaders.set('cache-control', ...)`（`465`、`467`）只改**返回给客户端/浏览器**的响应头；Cache API 条目的剩余寿命在 `cache.put` 时已由写入时的 `Cache-Control` 决定，命中时改头不会刷新、缩短或延长边缘条目的 TTL。若旧部署写入过错误的 `max-age`，能立即止血的是 `CACHE_VERSION` +1（换键）；重写响应头只防浏览器按旧 `max-age` 缓存过久。README 把“重写头”的作用说成了能解决“边缘滞留”，因果不准确。此外若 RQ-03 的 fetch 层缓存生效，重写响应头同样管不到它。
- **影响**：运维在发现错误 TTL 时可能只依赖改代码重写头，而不知道要同时 bump `CACHE_VERSION` 才能立即让 Cache API 旧条目失效。
- **触发条件**：TTL 策略出错需要紧急止血。
- **是否必须修改**：**建议改文档（Low）**：说明重写头只影响浏览器缓存，边缘条目要等 TTL 或 bump `CACHE_VERSION` 才失效。
- **官方依据**：F4、F6。

### RQ-09 · Info（需实测，未发现确定超限）· 资源限制逐项核对

| 风险点 | 代码位置 | 结论 | 依据 / 说明 |
|---|---|---|---|
| Free CPU 10ms | 全文件 | **需实测** | 未压测不声称超限。最重路径是首页大字符串拼接与 64MB Range 的逐 chunk `subarray` 循环；`tee` 本身是 I/O 流，JS CPU 很少。 |
| 128MB 内存/isolate | `worker.js:637`、`176-219` | **需实测** | 32MB `tee()` 两支共享背压，若写缓存分支（waitUntil 消费）或客户端慢，数据会在流中缓冲；isolate 内存由并发请求共享，代码只限制“单响应 ≤32MB”，没有并发总数控制。多个 32MB tee 同时进行时理论上可能逼近 128MB，但无压测数据，不下结论。 |
| 64MB Range 切片是否把 64MB 读进内存 | `worker.js:176-219`、`25` | **不会整块读入（已确认代码）** | `sliceCachedResponse` 用 `cached.body.getReader()` 逐 chunk 读、`chunk.subarray()` 切、`enqueue`，峰值内存与单个 chunk 相关，不是 `arrayBuffer()`。但为丢弃前缀最多要读完 32MB 流（`RANGE_CACHE_MAX_SKIP`），I/O 时间与 CPU 成本需实测。 |
| `await response.text()` / `arrayBuffer()` | `worker.js:577`（唯一 `response.text()`）；`299`（限流计数体） | **低风险（已确认）** | `577` 只在 artifact 403/404 且来自 api.github.com、无限流、无调用方 Token 时读取上游错误体（JSON，通常几百字节），随后只 `slice(0,300)`；`299` 读的是计数器字符串。没有对 32MB 主体调用 `text()/arrayBuffer()`。前端 JS 的 `res.text()` 在浏览器侧。 |
| 大 HTML 常量 / 模板拼接 | `worker.js:867-1263`、`2298-2536` 及顶部 CSS/JS 常量 | **低风险（需实测字节数）** | 首页 HTML 每次请求现场拼接字符串并 `new Response`，模板内容为模块级常量。体量为几十 KB 级（未精确统计），远低于任何请求/响应体限制；CPU 是否稳在 10ms 内未压测。 |
| 正则回溯 | `worker.js:43-58`、`700-718`、`754-757` | **未发现明显 ReDoS（未压测）** | 13 条 `GITHUB_PATTERNS` 多含 `.+?`，输入受 URL 16KB 上限约束（F2）；V8 对正则回溯有保护。没有发现嵌套量词型灾难回溯，不报告为缺陷。 |
| 重定向递归 | `worker.js:820-857` | **安全（已确认）** | `redirectCount > 5` 返回 508（`821`），最多 6 次 fetch；`redirect:'manual'`；非安全目标返回空 body 3xx 不再递归。 |
| subrequest 数量 | `worker.js:446-478`、`820-857` | **安全（已确认）** | 最深：6 次 fetch + 1 次 cache.match + 1 次 cache.put + 限流 2 次 Cache API ≈ 10，低于 Free 50/请求；Cache API 调用与 fetch 共享该配额（F4），仍有余量。 |
| 同时连接 6（Free） | 全文件 | **安全（已确认）** | Worker 内 fetch 全程 `await` 串行，没有 `Promise.all` 并发回源。 |
| 请求体 / 响应体上限 | `worker.js:521` | **安全（已确认）** | 请求体以 `req.body` 流透传；Free 请求体上限 100MB；响应体无硬性上限，大响应走流式（`644`、`657`、`661`、`670`）。 |
| `waitUntil` 30 秒上限 | `worker.js:550`、`639`、`310` | **需实测（大文件）** | 32MB 响应 tee 后的 `cache.put` 在后台消费，若客户端下载很慢导致写缓存分支超过响应后 30 秒，会被运行时终止（错误 1027），缓存条目残缺/不完整。属于理论风险，需实测。 |
| `waitUntil` 失败处理 | `worker.js:310-312`、`550-553` 有 `.catch`；`639-642` 无 | 见 RQ-06 | — |

- **是否必须修改**：上述均为“未证实超限”，**不建议仅凭静态阅读改阈值**；若要上线高并发场景，建议在测试环境压测 32MB tee 并发与 64MB Range 的 CPU 时间。

### RQ-10 · Info · Verified positive（已确认正确，不建议改）

| 项 | 位置 | 说明 |
|---|---|---|
| `caches.default` 在 `workers.dev` 可用 | 全局 | F5：旧限制已移除；只有 Dashboard 编辑器/Playground 预览无效。仓库无 wrangler 配置，按 README 控制台粘贴部署即可用。 |
| 合成缓存键合法 | `worker.js:680-683`、`291` | `https://cache.key.v2/{host}{path}?{query}` 与 `https://cache.internal/rate-limit/...` 都是合法 https URL；Cache API 只把 URL 当字符串键，不要求同域、不解析 DNS。 |
| 版本前缀使 Cache API 旧键失效 | `worker.js:41`、`680-683` | `CACHE_VERSION` 在键路径里；+1 后所有机房都不再 match 旧键（仅 Cache API 层；fetch 层见 RQ-03）。 |
| 查询参数处理 | `worker.js:690-746` | 静态下载域（raw/codeload/objects/release-assets/…）及 `/releases/download/`、`/archive/`、`/blobs/` 清空 query 与 hash；`api.github.com`、gist 保留完整 query（`per_page`/`page` 不撞键）；其余页面参数排序去重并丢弃 `utm_*`、`ga_*`、`ref`。与 README L95 一致。 |
| 只对 GET 读/写缓存 | `worker.js:431`、`446` | 非 GET 直接回源（`BYPASS`），不会误缓存 POST 结果。 |
| 206 不写缓存 | `worker.js:626-629` | 上游 206 直接 `RANGE-BYPASS` 返回，不进入 `cache.put`（F6 要求 put 不能是 206）。 |
| Range 命中路径 | `worker.js:176-280`、`446-451` | 缓存对象为 200 且无 `content-encoding`、有数字 `content-length`；单段 Range；起点 ≤32MB 且长度 ≤64MB；`If-Range` 不匹配返回完整 200；越界返回 416 `HIT-RANGE-416`；成功返回 206 `HIT-RANGE` + `Content-Range` + `Content-Length` + `Accept-Ranges`。多段 Range、gzip 对象回源。与 README L107 一致。 |
| 304 分支 | `worker.js:453-459` | 仅当客户端 `If-None-Match` 与缓存 `etag` 严格相等时返回 304 空 body（无 `Cache-Control`，浏览器沿用旧头，符合语义）；不比较 `If-Modified-Since` 只会多返回 200，不会出错。 |
| API 短缓存范围 | `worker.js:431-432`、`754-757` | 仅 GET、调用方无 Authorization、路径精确匹配 `/repos/{owner}/{repo}/releases/` 才读写 Cache API；其它 API 一律 `BYPASS-API` + `no-store`（`605-609`）。 |
| 限流放在缓存查询之后 | `worker.js:446-479` | 缓存命中不计入本站 30s/300 限流名额（这是设计取舍；不等于不计 Workers 每日额度，见 RQ-01）。 |
| 限流计数 TTL | `worker.js:310-312` | `Cache-Control: public, max-age=30` 与 `RATE_LIMIT_WINDOW` 一致；窗口键含时间片，不会跨窗口串数。 |
| 可变 ref 300 秒 | `worker.js:380-395`、`424-425`、`450`、`467`、`524` | raw 主机第三段为分支名/HEAD/短 sha 时，`cacheTtlByStatus`、写入头、命中重写头均为 300 秒；40 位 sha 与 `v1.x.y` 形式 tag 仍 7 天。与 README L97 一致（但 archive 分支包仍 7 天，README 已声明“archive 不受影响”）。 |
| 强刷穿透仅限可变 ref raw | `worker.js:428`、`404-409` | 只有 `mutableRawTarget && requestsStrongRefresh(req)` 才跳过缓存；其它静态路径带 `no-cache` 仍命中缓存。与 README L98 一致。 |
| 首页与 >32MB 的浏览器缓存头 | `worker.js:2531`、`654` | 首页 `public, max-age=3600`、大文件 `public, max-age=86400` 交给浏览器；二者都不写边缘缓存（首页不 put，大文件被 `650` 分支拦下）。 |
| 重定向上游授权隔离 | `worker.js:820-857` | 每跳按目标域名重算头；非 api 目标删除 Authorization（`810-814`）。不属于运行时额度，顺带确认。 |

---

## 4. README 缓存与限流章节逐条核对（README:90-107）

| 行 | README 说法（摘） | 代码证据 | 官方依据 | 结论 |
|---|---|---|---|---|
| 92 | api.github.com 默认不写边缘缓存，回源带 no-store | `421`、`431-432`、`605-609`（BYPASS-API + `cache-control: no-store`） | F4、F6 | **成立（Cache API 层）**；fetch 层见 RQ-03 |
| 93 | Release 列表 60s 短缓存，`MISS-API` | `754-757`、`535-554`、`546` | F6 | **成立**。GitHub 响应头是否确为 `max-age=60` 未在本次核实（标“待核实”），但代码用 `API_CACHE_TTL=60` 覆盖，不依赖上游值 |
| 94 | 自带 Authorization 不读不写；只有部署方 Token 结果才缓存 | `431-432`、`486`、`504-505` | — | **前半成立；后半不准确**（匿名结果也缓存）→ RQ-05 |
| 95 | 缓存键带完整 query；静态签名参数清空；`CACHE_VERSION=2`，`https://cache.key.v2/...`；+1 后全网旧键立即失效 | `41`、`439`、`680-683`、`685-750` | F4、F8 | **Cache API 层成立**；fetch 缓存层不受版本控制 → RQ-03 |
| 96 | 命中时重写 API `Cache-Control`，不信任旧值，否则键在边缘滞留很久 | `461-468` | F4、F6 | **重写行为成立；因果不准确**（重写头不影响边缘条目剩余 TTL）→ RQ-08 |
| 97 | 可变 ref raw 只缓存 300s；sha/tag 7 天；archive/codeload/大文件不受影响 | `380-395`、`424-425`、`524` | F6、F8 | **成立**（archive 分支下载确实仍按 7 天，README 已明示） |
| 98 | 强刷只在可变 ref raw 穿透，重新取到仍写回；其它静态路径照常命中 | `428`、`404-409`、`634` | — | **成立**（“重新取到仍写回”见 `632-644`，但 `639` 无 `.catch` → RQ-06） |
| 99 | 只缓存 ≤32MB；更大的流式回源不写边缘缓存，`STREAM-LARGE` | `631`、`650-657` | F8、F10 | **Cache API 层成立**；fetch 层可能仍缓存大文件 → RQ-03 |
| 100 | >32MB 补 `Cache-Control: public, max-age=86400` 给浏览器；“GitHub 下载源本身不发 Cache-Control” | `654` | — | **头部行为成立**；“GitHub 不发 Cache-Control”未核实（**待实测**） |
| 101 | 匿名 60 次/小时，Token 5000 次/小时 | 仅 `README`，代码无 | GitHub 官方文档 | **不在本次运行时范围**；数值与 GitHub 公开额度一致，但本次未抓取 GitHub 官方页面核实 → 标“待核实” |
| 102 | 403/429 + `x-ratelimit-remaining: 0`；前端仅在该值为 0 时提示额度用尽 | `1117-1119` 等 | GitHub 文档 | **不在本次运行时范围**（待 GitHub 文档核对） |
| 103 | Authorization 只发 api.github.com，每跳重算 | `501-508`、`810-814`、`825` | — | **成立** |
| 105 | 首页 `max-age=3600`，“缓存后刷新不再触发 Worker，可直接省每日请求额度” | `2526-2535`、`26`、`28` | F3、F13、F14 | **浏览器缓存可省请求成立；但“刷新”不准确，且首页无边缘缓存** → RQ-01、RQ-07 |
| 106 | 限流只统计回源请求，缓存命中不计额度，30s/300；原生 Rate Limiting 全局共享 | `446-479`、`286-319` | F11、F12 | **前半（本站限流）成立；后半“全局共享”错误** → RQ-01、RQ-02、RQ-04 |
| 107 | Range 先查缓存，命中切片 206 `HIT-RANGE`；起点>32MB/单次>64MB/gzip/多段回源；`If-Range` 不匹配返回 200 | `176-280`、`446-451` | F4、F7 | **成立** |

---

## 5. 合理取舍 / 不建议修改

| 项 | 理由 |
|---|---|
| 限流用 Cache API 近似计数而非 Durable Objects / Workers Rate Limiting 绑定 | 零额外配置、零成本、够用于“防误用”；DO 需付费且改架构；Workers Rate Limiting 绑定同样单机房近似且需 wrangler 配置（本项目是单文件控制台部署）。只需文档写明近似语义（RQ-04）。 |
| `CACHE_MAX_SIZE = 32MB` 与 `RANGE_CACHE_MAX_BYTES = 64MB` 的阈值 | 无压测证据表明超限；这是对 Free 128MB 内存的保守折中。不要仅凭静态阅读调大或调小。 |
| `cacheEverything: false` + `cacheTtlByStatus` | 设计意图可理解（让可变 raw 短 TTL），但在确认 fetch 层行为前不宜直接删；按 RQ-03 实测后决定。 |
| 强刷只允许可变 ref raw 穿透 | 防止任意请求头绕过缓存刷爆上游额度，合理。 |
| 首页不写边缘缓存、只给浏览器缓存 | 首页是动态拼接的 HTML 模板，体积小；用浏览器缓存已能省请求，且避免“改样式后边缘旧 1 小时”。合理。 |
| 304 仅比较 ETag、不处理 If-Modified-Since | 最坏只是多回 200，功能正确，不值得加复杂度。 |
| 限流键含 IP 明文 | 仅内部缓存键，不返回客户端、不写日志（日志只打异常对象），不构成隐私问题。 |

---

## 6. 需实测（本次未运行、未验证）

| # | 待测项 | 为什么重要 | 建议方法（测试环境） |
|---|---|---|---|
| T1 | `cf.cacheTtlByStatus` 的 fetch 层缓存是否在 `workers.dev`/自定义域上生效 | 决定 RQ-03 三个问题是否成立 | 同一 URL 连续请求两次，观察回源日志与 `cf-cache-status`；升级 `CACHE_VERSION` 后看旧内容是否仍被返回 |
| T2 | 带调用方 `Authorization` 的 `api.github.com` 响应是否进入 fetch 缓存并被无 Token 请求复用 | 潜在跨身份泄露（High/Critical） | 用测试 Token 访问一个私有仓库 Release 列表，随后无 Token 访问同一 URL，比对响应与 `x-cache-status` |
| T3 | >32MB 响应是否仍被 fetch 层缓存（CDN Free 上限 512MB） | README L99 的承诺 | 两次请求同一 >32MB Release 资产，观察回源与 `cf-cache-status` |
| T4 | GitHub 静态下载源是否真的不发 `Cache-Control`（README L100） | 文案准确性 | `curl -I` 查看 raw/codeload/release-assets 响应头 |
| T5 | 32MB `tee()` 并发内存与 `waitUntil` 30 秒上限 | Free 128MB / 30s 限制下是否失败 | 测试环境并发下载多个 32MB 资产，观察 1102/1027 错误与缓存命中 |
| T6 | 64MB Range 流式切片的 CPU 时间是否在 Free 10ms 内 | 大 Range 命中路径 | 测试环境对 64MB 缓存对象发 Range，查 Workers 指标 CPU 时间 |
| T7 | 首页 HTML 实际字节数与单次请求 CPU | 确认远离限制 | 本地统计常量拼接长度 / 测试环境观测 |
| T8 | 浏览器 F5 刷新首页是否重新打到 Worker | 验证 RQ-07 描述 | DevTools Network 观察 200/304 与请求发出 |
| T9 | GitHub 匿名 60/小时、Token 5000/小时，及 403/429 响应头细节（README L101-102） | 文档准确性 | 对照 GitHub 官方 rate limit 文档与实测响应头 |
| T10 | `cache.put` 对带 `content-encoding`/`Vary` 的 200 响应是否成功落盘 | 影响缓存命中率与 RQ-06 | 测试环境请求 raw gzip 资源两次，看第二次是否 HIT |

---

## 7. 审计边界与声明

- 本次只做了静态阅读与官方文档核对；**没有部署 Worker、没有登录 Cloudflare 控制台、没有向任何 GitHub 或 Cloudflare 端点发送会消耗额度的请求，没有压测**。
- 文中所有“官方依据”链接均为 2026-12-19 抓取的 developers.cloudflare.com 页面；Cloudflare 文档会更新，引用时以抓取日期为准。
- 标为“需实测”的条目是风险假设，不是已确认缺陷；报告中未声称任何代码路径“已经超限”。
- 本次只写入了 `audit/evidence/runtime-quota.md`，未修改 `worker.js`、`README.md` 或其它业务文件。
