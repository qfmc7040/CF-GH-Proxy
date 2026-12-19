# Cloudflare 官方文档与免费额度事实底稿

- **审计基准日 / 统一访问日期：2026-12-19**。以下网页均在该日访问；Cloudflare 文档会更新，引用的是该日线上版本，不保证以后仍逐字相同。
- **来源边界**：Cloudflare 事实取自 `developers.cloudflare.com` 官方文档；仅第 2.1 节另附一条 **Cloudflare 官方文档仓库**的修订记录作为“旧限制已移除”的辅助证据（不是第三方来源，也不是额度依据）。第 7 节涉及 GitHub 额度时，单独标明“不是 Cloudflare 额度”，并只附 GitHub 官方文档。
- **口径**：`已确认` = 官方原文直接支持；`推断` = 由原文加上明确说明的推理得出，不是官方原话；`待核实/未证实` = 未取得足够官方原文，不能当作事实使用。
- **本底稿只做文档核对，不代替代码审计，也不判断部署者实际启用了哪些账户/域设置。** 文中 `README.md:105` 等仅指仓库内对应行号。

## 0. 先给结论：五种“缓存/缓存路径”必须分开

截至访问日，至少涉及五条不同的缓存/缓存路径：Cache API、回源 `fetch()` 缓存、新 Workers Caching、传统 zone/CDN 缓存、浏览器本地缓存。把它们混为一谈，是 README 缓存/额度说法的主要风险。

| 机制 | 请求是否执行 Worker | 是否计入 Workers 请求额度 | 关键官方依据 |
| --- | --- | --- | --- |
| A. Cache API：`caches.default.match()/put()` | **是**。每次请求先进入 Worker，由代码显式 `match` / `put`；不是前置缓存 | **是**。请求已经 hit Worker；命中只省去回源，不省 Worker 请求 | Cache API 是独立编程缓存；“every request still executes your Worker on the way in”；Pricing Fine Print |
| A2. 回源 `fetch()` 子请求缓存（`cf.cacheEverything/cacheTtl/cacheTtlByStatus`） | **主请求仍执行 Worker**；Worker 内的 `fetch()` 命中缓存时省去访问上游，但不跳过入口 Worker | **主请求仍计入**；它省的是 subrequest 回源，不会扣减入口请求数 | How the Cache works：“a fetch provided by the runtime communicates with the Cloudflare cache”；Workers Caching – Limitations 把 outgoing `fetch()` 缓存与入口缓存分开 |
| B. Workers Caching（2026 文档中的新机制，需显式 `cache.enabled: true`） | 命中时**否**；在 Worker 之前查缓存并直接返回 | **是**。官方明确“Cache hits count as requests”，只不计 CPU | Workers Caching 概览/配置；Pricing 脚注 4、Example 5 |
| C. Worker 返回 `Cache-Control` 后被 Cloudflare 边缘缓存（zone/CDN 路径） | 请求先到 Worker；缓存的是 Worker 返回的响应 | **是**。Fine Print：“Since Cloudflare Workers runs before the Cloudflare cache, the caching of a request still incurs costs.” | Pricing Fine Print；How the Cache works |
| D. 浏览器本地缓存 | 浏览器直接复用本地响应时，不产生到 Worker 的 HTTP 请求，因此不触发新的 Worker 调用 | **推断：不计**；官方没有用“browser hit does not count toward Workers quota”这句原话，但明确浏览器缓存独立于边缘缓存 | Origin Cache Control（Browser Cache TTL、`private`、`s-maxage`）；How the Cache works“Edge versus browser caching” |

**关键问题的直接回答：**

1. **在 Worker 内命中 `caches.default`：仍计入 Workers 每日请求额度。** 官方原文只说“请求到 Worker 才计数”和“Workers 在缓存之前运行，缓存该请求仍然产生费用”；`cache.match()` 发生在 Worker 已开始执行之后，所以它不可能把这次已发生的调用从请求数里扣除。命中只减少回源/子请求和后续处理时间。此句是原文 + 机制推理，标为 `已确认（规则）+ 推断（套用于 cache.match）`。
2. **Worker 返回 `Cache-Control` 让边缘缓存响应：仍计入 Workers 请求额度。** Pricing 明确“Only requests that hit a Worker will count against your limits and your bill. Since Cloudflare Workers runs before the Cloudflare cache, the caching of a request still incurs costs.” 另见新 Workers Caching 的“Cache hits count as requests”。不要把“Worker 不执行/不耗 CPU”误写成“不占每日请求数”。
3. **浏览器本地缓存不同。** 如果浏览器连请求都没发出，自然没有 Worker 请求。官方把浏览器缓存与边缘缓存分开：`Cache-Control` 控制浏览器；`cdn-cache-control` / `cloudflare-cdn-cache-control` 可只控制边缘；`private` 是给浏览器这类单用户缓存；浏览器忽略 `s-maxage`；`no-store` 要求浏览器每次都重新取。故“首页 HTML 靠 `Cache-Control` 让**浏览器**本地缓存，刷新不再请求 Worker”可能成立；说“靠边缘缓存命中省每日额度”与官方计费口径冲突。实际浏览器是否复用还取决于 `max-age`、刷新方式、强刷/禁用缓存等，不能只看一个响应头。
4. **Worker 内 `fetch()` 子请求命中缓存也不同：** 主请求已经进入并执行了 Worker，所以仍计一次 Worker 请求；命中的是回源那一段，省去一次到上游的往返（可能减少上游/GitHub 的调用次数，但不减少 Workers 每日请求数）。详见 2.5。

> **重要时间点**：新 `Workers Caching` 在 Wrangler 配置中开关（≥ 4.69.0）。官方 “Enable caching” 要求添加 `cache` 块并设 `cache.enabled: true`；“Disable caching” 写：“To turn caching off, set `cache.enabled` to `false` (or remove the `cache` block) and redeploy”。同页还有一句 “This is the default for every entrypoint”，结合 Enable/Disable 段应理解为开启后顶层值默认覆盖每个入口，而不是所有 Worker 默认开启。README 的部署步骤是控制台粘贴代码，未提供 Wrangler `cache` 配置，因此不能假定这项新前置缓存已启用；实际是否另行配置不在本底稿核实范围内。

---

## 1. Workers Free：额度、资源与条款

### 1.1 账户/调用限额

来源：Workers Limits <https://developers.cloudflare.com/workers/platform/limits/>；Workers Pricing <https://developers.cloudflare.com/workers/platform/pricing/>（均访问于 2026-12-19）。

| 项目 | Workers Free | Workers Paid（Standard） | 官方原文关键句 / 状态 |
| --- | --- | --- | --- |
| 请求额度 | **100,000 次/天**，按账户；超过返回 Error 1027 | 10M 次/月包含，超出 $0.30/M；无每日上限 | “Accounts on the Workers Free plan have a daily request limit of 100,000 requests, resetting at midnight UTC.” `已确认` |
| 重置时区 | **00:00 UTC**（北京时间 08:00，无夏令时） | 月度账单周期 | 原文同上。北京时间换算是常识换算，不是官方原文。`已确认` |
| CPU 时间 | **10 ms / HTTP 请求调用**；Cron 也是 10 ms | 默认 30 s、最大 5 min/调用；Cron（间隔≥1h）最大 15 min | “Free … 10 milliseconds of CPU time per invocation”。CPU 仅计算执行时间；“waiting on network … does not count”。`已确认` |
| 内存 | **128 MB / isolate** | 128 MB / isolate | “128 MB per isolate”。不是每次调用独立 128 MB；一个 isolate 可并发处理请求，超限后在途请求完成、新请求用新 isolate。`已确认` |
| 单次调用的 subrequest | **50 个/请求** | 10,000 个/请求（可配置至 10M） | “A subrequest is any request a Worker makes using the Fetch API or to Cloudflare services like R2, KV, or D1.” 免费 50、付费 10,000。`已确认` |
| 重定向与 subrequest 计数 | 重定向链**每一跳都计入** subrequest 上限 | 同左，上限更高 | “Each subrequest in a redirect chain counts against this limit. The total number of subrequests may exceed the number of fetch() calls in your code.” `已确认` |
| 自动跟随重定向的**最大跳数** | **待核实/未证实** | 待核实/未证实 | 访问到的 Request/Fetch 文档只说明 `redirect: follow/manual/error` 及默认值，没有给出数值上限；检索受阻，不能把社区常说的 20 次写成官方已确认。`未证实` |
| 同时在途出站连接 | **6 个/调用**，只计等待响应头的连接 | 同左 | 包括 fetch、KV、Cache API put/match/delete、R2、Queues、TCP、出站 WebSocket；收到响应头后不再占这个名额。`已确认` |
| Worker 脚本大小 | **64 MiB（未压缩）** | 64 MiB（未压缩） | 官方说明没有压缩后大小限制。`已确认` |
| 环境变量/Secret 数量 | **64 个 / Worker**（文本变量 + Secret 合计） | 128 个 / Worker | “Variables per Worker (secrets + text)”。`已确认` |
| 单个变量/Secret 大小 | **5 KB** | 5 KB | 按变量计算，不是整个 Worker 合计。`已确认` |
| 环境变量机密性 | 文本/JSON **不加密**；Secret 加密，部署后在 Wrangler/Dashboard 不可见 | 同左 | “Text strings and JSON values are not encrypted”；Secret 对 Worker 而言仍是环境变量。`已确认` |
| Secret 批量上传 | 一次 bulk 上传最多 100 个 Secret | 同左 | 这是批量 API 的单次请求限制，不是 Worker 可绑定 100 个 Secret。`已确认` |
| 每秒请求速率限制 | 没有一般性 RPS 限制（文档说明）；但受日额度、CPU、subrequest 等约束 | — | Limits：“Workers scale automatically across the Cloudflare global network. There is no general limit on requests per second.” `已确认` |

补充：

- **超出免费日额度**：官方说明返回 **Error 1027**；fail open 时绕过 Worker（等同未配置 Worker），fail closed 时显示 1027 错误页。`已确认`
- **CPU 超限**：Error 1102 / `exceededCpu`；等待 `fetch()`、KV、数据库等 I/O 时间不计入 CPU。`已确认`
- **请求/响应大小**：URL 16 KB；请求头合计 128 KB；响应头合计 128 KB；响应体没有固定强制上限。入站请求体受域名所在 Cloudflare 计划限制：Free 100 MB、Pro 100 MB、Business 200 MB、Enterprise 最高 5 GB（Workers 套餐不等于域名套餐；`workers.dev` 是单独情形）。`已确认`
- **Workers Paid 最低月费 $5/账户**；“Workers Paid plan is separate from any other Cloudflare plan”。`已确认`

### 1.2 `workers.dev` 与自定义域 / 免费版商用说明

来源：workers.dev <https://developers.cloudflare.com/workers/configuration/routing/workers-dev/>；Custom Domains <https://developers.cloudflare.com/workers/configuration/routing/custom-domains/>；Workers Caching – Cache keys <https://developers.cloudflare.com/workers/cache/cache-keys/>。

| 项目 | 官方原文关键句 | 判断 |
| --- | --- | --- |
| `workers.dev` 开通 | “Your workers.dev subdomain allows you getting started quickly by deploying Workers without first onboarding your custom domain to Cloudflare.” 所有 Worker 创建/改名时默认分配 `*.workers.dev` 路由，可禁用 | `已确认`：零域名接入、快速测试；不等于必须用它做生产 |
| 生产建议 | “It's recommended to run production Workers on a Workers route or custom domain, rather than on your workers.dev subdomain.” | `已确认`：官方推荐生产用路由或自定义域 |
| `workers.dev` 的性质与用途 | “Your workers.dev subdomain is treated as a Free website and is intended for personal or hobby projects that aren't business-critical.” | `已确认`：有明确“个人/爱好、非业务关键”的用途限定 |
| 是否全面禁止商用 | 在本次查阅的 Workers Pricing、Limits、workers.dev 页面中，**没有找到**“Workers Free 一律不得商用”的明文；workers.dev 页面只写上述“intended for … personal or hobby … not business-critical” | **待核实**：不要扩大成“明确允许商用”，也不要编造“明确禁止商用”。若部署方把面向他人的代理服务当生产业务，建议改用自定义域并核对适用条款，这是风险判断 |
| 自定义域接入条件 | “To add a Custom Domain, you must have: 1. An active Cloudflare zone. 2. A Worker to invoke.” 自定义域把该域名/子域**所有路径**指向 Worker，自动建 DNS 记录和证书；精确主机名匹配，不支持通配符；`www` 与根域需分别处理 | `已确认`：需要自己拥有并接入一个活跃 Cloudflare zone；比 `workers.dev` 多一层域名/NS 要求 |
| 缓存与入口域 | 新 Workers Caching：“Workers Caching treats all of these as the same Worker and uses a single shared cache across them. The cache key does not include the host…” 支持 `workers.dev`、路由、自定义域、service binding，单 Worker 共享缓存且 key 不含 host | `已确认`（仅指 **Workers Caching**；不能套到 Cache API 或 zone 缓存） |

**商用结论写法建议**：`workers.dev` 官方定位为 Free website / 个人或爱好 / 非业务关键；未找到 Workers Free 的统一商用禁令，也未找到无条件商用授权。把“未证实”与“用途限定”分开写。

---

## 2. Cache API 与 CDN 缓存

### 2.1 机制、作用域与入口

来源：Cache API <https://developers.cloudflare.com/workers/runtime-apis/cache/>；How the Cache works <https://developers.cloudflare.com/workers/reference/how-the-cache-works/>；Workers Caching – Limitations <https://developers.cloudflare.com/workers/cache/limitations/>。

| 事实 | 原文关键句 | 状态 |
| --- | --- | --- |
| `caches.default` 是 Cache API 的默认命名空间 | “You can access the default cache (the same cache shared with `fetch` requests) by accessing `caches.default`.” `caches.open()` 是另一命名空间 | `已确认`；这里的 fetch cache 是传统 zone/colo 缓存，不是新 Workers Caching |
| 与 Workers Caching 独立 | “It is independent of Workers Caching — operations on one do not affect the other…”；Cache API“does not read through… every request still executes your Worker on the way in” | `已确认` |
| 作用域：**单数据中心（机房本地）** | “The Cache API is available globally but the contents of the cache do not replicate outside of the originating data center.” “`cache.match` does a lookup, `cache.put` stores a response, and `cache.delete` removes a stored response only in the cache of the data center…” | `已确认`；不全球复制、不参与 tiered caching；不同 colo 各自命中/回源 |
| `caches.default` 在自定义域 | “Workers deployed to custom domains have access to functional cache operations. So do Pages functions… However, any Cache API operations in Cloudflare Workers dashboard editor and Playground previews will have no impact.” | `已确认`：自定义域有功能；Dashboard 编辑器/Playground 预览不产生真实缓存效果 |
| `caches.default` 在 `workers.dev` / 是否必须自定义域 | 访问日 Cache API 文档**已无**“必须自定义域”或“workers.dev 不可用”的限制；`put()` 反而说明重定向键限制“does not apply on `.workers.dev` domains, which include the query string in the cache key by default.” 辅助证据：Cloudflare 官方文档仓库 commit `935b0366`（2025-03-05）标题即 `EW-6697 Remove workers.dev Cache API restriction (#20411)`，正文：“This bug was fixed about a year ago, but we forgot to update the docs.” 链接：<https://github.com/cloudflare/cloudflare-docs/commit/935b0366c6ca1576f47365c680dd62b83df16b5d> | **已确认：旧限制已移除，不再要求必须自定义域。** 页面仍保留的限制只是 Dashboard editor / Playground previews 无效、Access 前置时不可用。实际可用性仍受单机房、50 次/请求等通用限额约束；建议部署后用 `match/put` 实测作验收，而不是沿用旧限制 |
| 与并发回源 | Cache API“does not collapse concurrent requests for the same resource. A burst of traffic to a fresh URL invokes your Worker once per request.”；传统 zone CDN 在**单个数据中心**有 request collapsing | `已确认`；新 Workers Caching 也有 request collapsing |
| 新 Workers Caching 的位置与开关 | Enable 段要求添加 `cache` 块并设 `cache.enabled: true`；“Setting `cache.enabled` to `true` causes Cloudflare to check the cache before invoking your Worker on every HTTP request. This is the default for every entrypoint.” Disable 段：“To turn caching off, set `cache.enabled` to `false` (or remove the `cache` block) and redeploy.” | `已确认`：未配置 `cache` 块时不启用，需显式打开；“default for every entrypoint” 指顶层开关默认作用于所有入口，不是所有 Worker 默认开启。它不是 `caches.default` 的别名 |

### 2.2 `cache.put()` / `cache.match()` 语义

来源：Cache API <https://developers.cloudflare.com/workers/runtime-apis/cache/>（访问 2026-12-19）。

- **`put(request, response)` 是显式写入，不是 read-through**：`match` 未命中只返回 `undefined`，不会自动回源/自动写缓存；`put` “attempts to add… resolves to `undefined` regardless of whether the operation succeeded”。`已确认`
- **可缓存方法与状态**：`put` 只接受 `GET`；对 `206 Partial Content`、`Vary: *` 会抛异常；响应 `Cache-Control` 指示不可缓存或响应过大时返回 **413** 错误（官方原文用“returns a 413 error”，实际代码是否抛错需按运行时验证）。`已确认`
- **响应头处理**：`put` 会读取响应上的 `Cache-Control`、`Cache-Tag`、`ETag`、`Expires`、`Last-Modified` 等；`Cache-Tag` 不随 `match` 返回；不按浏览器式请求/响应头处理；`Set-Cookie` 永不缓存（可移除后再 `put`）。`已确认`
- **条件与 Range**：`match` 对带 `Range` 的请求可返回 `206`；带 `If-Modified-Since` / `If-None-Match` 且匹配时可返回 `304`；支持 `ignoreMethod` 选项，不支持 `ignoreSearch`/`ignoreVary`。`已确认`
- **未命中/过期**：`match` 返回 `undefined`；内部可能出现 504，但被过滤，不作为 `match` 返回值；底层 504 可在日志中看到。`已确认`
- **不支持的指令**：`stale-while-revalidate`、`stale-if-error` 不支持用于 Cache API 的 `match`/`put`。`已确认`
- **本地删除与全局清除**：`cache.delete()` 只删当前数据中心；全局清除需标准 Cache Purge，但并非所有 purge 端点都适用于 Cache API；具体见第 5 节。`已确认`

### 2.3 键、TTL 与 Cache-Control

| 问题 | 官方原文关键句 / 规则 | 状态 |
| --- | --- | --- |
| Cache API 的键 | “the `Request` object (or more specifically, the request URL) is the key, and the `Response` is the value”；`caches.default` 与 `fetch` 共享的缓存按请求 URL；`buildCacheKey` 是项目自定义 URL，不是 Cloudflare 的 `cf.cacheKey` | `已确认`（机制）；项目如何使用自定义键待代码审计 |
| `put` 的重定向键限制 | `301/302` 且 Location 含原请求查询串、缓存键又排除了查询串时，`put` 静默拒绝；`.workers.dev` 默认把查询串纳入缓存键，因此不受该限制 | `已确认` |
| 自定义键与清除 | “it is not possible to purge a URL that uses a custom cache key set by a Worker”；需改用 Cache Rules 自定义键或 purge everything/tag/host/prefix | `已确认`；与 README 的版本化 cache key 清理策略相关，交代码/运维审计判断 |
| Cache API TTL 上限 | 本次官方页面未列出 Cache API 的固定“最大 TTL”数值；它遵循 `Cache-Control`/`Expires` 等响应头。**不要写“上限 7 天/1 年”而没有来源** | **待核实/未取得明确上限** |
| Edge Cache TTL 最小值 | Cache Rules 的 Edge Cache TTL：Free 最小 **2 小时**，Pro 1 小时，Business/Enterprise 1 秒；“specifies the maximum time to cache a resource in the Cloudflare global network” | `已确认`；只适用于 zone Cache Rules 的 Edge TTL，不等于 Cache API 或 `cf.cacheTtl` 的限制 |
| Browser Cache TTL | 浏览器侧由 `Expires`/`Cache-Control` 决定，默认 4 小时；Free/Pro/Business 默认启用 Origin Cache Control 且不能关闭；Cloudflare 的缓存清除**不影响**访客浏览器里的副本 | `已确认` |
| `Cache-Control` 与 zone 默认行为 | 不缓存：`private`、`no-store`、`no-cache`、`max-age=0`、带 `Set-Cookie`、非 GET；缓存：`public` 且 `max-age>0`、未来 `Expires`；没有 `Cache-Control` 时也会按状态码缓存（如 200/206/301 120 分钟、302/303 20 分钟、404/410 3 分钟） | `已确认`（Default cache behavior）。注意该页说 `no-cache` 不缓存，而 Origin Cache Control 页说默认启用的 OCC 下 `no-cache` 可存但每次重验证；两页表述有张力，实际请以响应和日志核实，不能断章取义 |
| zone 默认不缓存 HTML/JSON | “The Cloudflare CDN does not cache HTML or JSON by default”；默认按文件扩展名，不按 MIME。要缓存 HTML/JSON 需 Cache Rules 或 Worker 的 `cacheEverything` 等显式覆盖 | `已确认` |
| 新 Workers Caching 的 `Cache-Control` | 启用后 Worker 就是 Cloudflare 缓存的 origin；标准 `Cache-Control` 决定缓存；**无 `Cache-Control` 也会缓存**（如 200 默认 7200 秒、404 180 秒）；`no-store`/`private`、`Set-Cookie`、`Authorization` 等触发 BYPASS；`no-cache` 会存储但立即过期，每个请求仍调用 Worker 并计 CPU；`stale-while-revalidate` 后台刷新仍会运行 Worker | `已确认`（Workers Caching – Configuration） |
| 边缘/浏览器分开控 TTL | 新 Workers Caching 文档：`cdn-cache-control` 或 `cloudflare-cdn-cache-control` 可只给边缘更长 TTL，`Cache-Control` 留给浏览器；优先级 `cloudflare-cdn-cache-control` > `cdn-cache-control` > `Cache-Control` | `已确认` |

### 2.4 `cf.cacheEverything`、`cf.cacheTtl`、`cf.cacheTtlByStatus` 的适用条件

来源：Cache using fetch <https://developers.cloudflare.com/workers/examples/cache-using-fetch/>；Request <https://developers.cloudflare.com/workers/runtime-apis/request/>；How the Cache works <https://developers.cloudflare.com/workers/reference/how-the-cache-works/>。

1. **这些是 Worker 发出 `fetch()` 子请求时的 `cf` 选项**，用来影响 Cloudflare 的**传出子请求缓存**，不是 `caches.default.put()` 的选项，也不是新 Workers Caching 对入口请求的开关。新 Workers Caching 文档说明：`cf.cacheTtl` 对发往自己 origin 的 outgoing fetch 支持，对 `ctx.exports.<entrypoint>.fetch()` 的 loopback 不支持（loopback 用响应 `Cache-Control: max-age` 或调用方 `cf.cacheControl`）。
2. **`cf.cacheEverything: true`**：把 HTML 等默认不缓存的类型也按可缓存处理，等价于 Cache Everything；但“**For TTL, Cloudflare will still rely on headers set by the origin**”。即它改的是可缓存性，不自动给 TTL。
3. **`cf.cacheTtl`**：强制 Cloudflare 按该 TTL 缓存，不管响应头；等价于 Edge Cache TTL + Cache Everything；值允许 0 或正数，0 立即过期；GET/HEAD。示例页同时用 `cacheTtl` 和 `cacheEverything`。
4. **`cf.cacheTtlByStatus`**：按响应状态码选 TTL（如 `{"200-299":86400,"404":1,"500-599":0}`），匹配时覆盖 origin 的缓存指令；**“does not automatically set `cacheEverything: true`”**。因此若要缓存 HTML/JSON/其他默认不缓存类型，必须另行让它具备可缓存性（通常同时 `cacheEverything: true`），或该类型本来就在默认可缓存范围。值可为任意整数（含 0、负数）：0 立即过期，负数完全不缓存；GET/HEAD。
5. **作用域限制**：这些 `cf` 设置只影响本 Worker 所代表 zone 的缓存或非 Cloudflare 主机；不能改变**另一个 Cloudflare zone**的缓存。How the Cache works：“fetch checks… a different zone… reads through that zone's cache… Otherwise, it reads through its own zone's cache, even if the URL is for a non-Cloudflare site.” 对另一个 Cloudflare 客户的 zone，由该 zone 自己控制，不能越权覆盖。故“对 `api.github.com` / `raw.githubusercontent.com` 设置 `cacheTtlByStatus` 是否按预期生效”要看目标主机是否属于其他 Cloudflare zone，以及请求入口是否有自己的可写 zone 缓存；**需代码审计 + 实测**，不能只看 README。
6. **计划限制**：本次查到的文档对 `cacheTtl` / `cacheTtlByStatus` / `cacheEverything` **未标注 Enterprise-only**；明确 Enterprise-only 的是 **custom cache keys**（`cf.cacheKey` 自定义键；“This feature is available only to Enterprise customers”）。不要把“自定义缓存键 Enterprise-only”扩大成“所有 cf 缓存选项都 Enterprise-only”。`cacheKey` 与项目自己的 `buildCacheKey` 字符串不是一回事。
7. **TTL 上限**：`cf.cacheTtl` / `cacheTtlByStatus` 的 Request 文档只给零/正数或任意整数规则，未列出最大值；**未取得可引用的统一上限**。Edge Cache TTL 文档只列最小值（Free 2 小时），未列最大值。`待核实`。

### 2.5 专项核实：回源 `fetch()` 的 `cf.cacheTtlByStatus` 是不是第二层缓存（回应 runtime-auditor）

**代码定位（仅列事实，不代替完整代码审计）**：`worker.js:517-526` 的 `handleProxyFetch(...)` 调用传入 `redirect: 'manual'` 和：

```js
cf: {
    cacheEverything: false,
    cacheTtlByStatus: { "200-299": cacheTtl }
}
```

`worker.js:501-508`：`isApiTarget` 时，没有调用方 Token 就用部署方 `GITHUB_TOKEN`，否则保留调用方 `Authorization`；非 API 目标则 `delete('authorization')`。下面只回答 Cloudflare 文档能支持到哪里。

#### （1）是否在 Cache API 之外形成第二层缓存？

**是另一条有官方依据的 `fetch()` 缓存查找/条目路径，但不能据此断言“必然留下副本”。**

- How the Cache works（<https://developers.cloudflare.com/workers/reference/how-the-cache-works/>，访问 2026-12-19）：
  > “In the context of Workers, a fetch provided by the runtime communicates with the Cloudflare cache. First, fetch checks to see if the URL matches a different zone. If it does, it reads through that zone’s cache (or Worker). Otherwise, it reads through its own zone’s cache, even if the URL is for a non-Cloudflare site.”
- 同页又说 `caches.default` 是 “the same cache shared with `fetch` requests”；但 Cache API 的键是代码传给 `cache.match/put` 的 Request URL（本项目为 `https://cache.key.v2/...` 合成键），`fetch()` 查的是传出子请求 URL（如 `https://api.github.com/...`）。因此应写成“**同一个 Cloudflare 缓存体系中的另一条查找路径/另一批 URL 键**”，不要写成“另一套完全独立存储”。
- Workers Caching – Limitations（<https://developers.cloudflare.com/workers/cache/limitations/>，页面标注 `dateModified: 2026-12-15`，访问 2026-12-19）把新前置缓存与回源缓存分开：
  > “It is a separate cache from the one that sits in front of outgoing `fetch()` subrequests your Worker makes to its own origins. … a `fetch()` subrequest hit saves a trip to your origin, while a Workers Caching hit saves your Worker from running at all.”
- Cache using fetch（<https://developers.cloudflare.com/workers/examples/cache-using-fetch/>）对 `cacheTtlByStatus` 的原文：
  > “This option is a version of the `cacheTtl` feature which chooses a TTL based on the response's status code and **does not automatically set `cacheEverything: true`**. If the response to this request has a status code that matches, Cloudflare will cache for the instructed time, and override cache directives sent by the origin.”
- **判断**：`cacheTtlByStatus` 只是在响应符合缓存资格时选择 TTL，并覆盖源站缓存指令；它不是“强制写入”开关，也不是新的 Workers Caching。若资格满足并实际写入，之后的相同 `fetch()` 可命中该 URL 的缓存条目，因而代码里基于 `caches.default` 的 `CACHE_VERSION` 合成键不是唯一可能的缓存层。**实际是否写入、是否命中，不能仅凭文档断定，需实测。**

#### （2）`cacheEverything: false` 会不会关闭这层缓存？

**不会把普通缓存关掉；它是默认值，表示不强制缓存默认范围之外的内容。**

- Request 的 `cf` 属性（<https://developers.cloudflare.com/workers/runtime-apis/request/>）：
  > “`cacheEverything` Treats all content as static and caches all file types beyond the Cloudflare default cached content. Respects cache headers from the origin web server. … Defaults to false. This option applies to GET and HEAD request methods only.”
- Cache by status code（<https://developers.cloudflare.com/cache/how-to/configure-cache-status-code/>，页面标注 `dateModified: 2026-09-04`，访问 2026-12-19）：
  > “Setting cache TTL based on response status overrides the default cache behavior (standard caching) for static files and overrides cache instructions sent by the origin web server. To cache non-static assets, set a Cache Level of Cache Everything using a Cache Rule.”
- **判断**：`false` 不是 `cache: 'no-store'`，也不取消普通静态文件的缓存；它只意味着没有开启 “Cache Everything”。所以不能写“`cacheEverything:false` 已关闭这层缓存”。反过来也不能写“设了 `cacheTtlByStatus` 就什么都缓存”：HTML、JSON、无默认缓存扩展名的 API 响应不在默认静态扩展范围内，仅有 TTL 覆盖不够（官方明确说它不自动设 `cacheEverything:true`）。

#### （3）跨域子请求、`api.github.com` / `raw.githubusercontent.com`、`workers.dev`、调用方 `Authorization`

| 场景 | 官方文档能确认的规则 | 能否仅凭文档下结论 |
| --- | --- | --- |
| 跨域/外部主机的一般规则 | How the Cache works：`fetch` 先看 URL 是否匹配另一个 zone；若是，读那个 zone 的缓存（或 Worker）；否则读自己 zone 的缓存，即使 URL 是非 Cloudflare 站点。Cache using fetch 进一步写：“You can only override cache keys when making requests within your own zone … or requests to hosts that are not on Cloudflare. When making a request to another Cloudflare zone … that zone fully controls how its own content is cached within Cloudflare; you cannot override it.” | **规则已确认；目标归属未确认。** Cloudflare 文档未说明 `api.github.com`、`raw.githubusercontent.com` 当前是否属于其他 Cloudflare 客户的 zone。若属于其他 CF zone，Worker 的 `cf` 覆盖不能改变其缓存；若属于非 CF 主机，Worker 侧可能按自己的 fetch 缓存规则处理。不能把两者一概而论 |
| `api.github.com` 的 JSON API 响应 | Default cache behavior（<https://developers.cloudflare.com/cache/concepts/default-cache-behavior/>）：“The Cloudflare CDN does not cache HTML or JSON by default.” Cache using fetch：`cacheTtlByStatus` 不自动设 `cacheEverything:true`。`worker.js:523-524` 的 `cacheEverything:false` 没有强制所有类型可缓存 | **文档规则支持“仅凭该选项不足以保证 JSON API 被缓存”；实际响应头/zone 归属/是否已有规则不明，需实测。** 不能断言 Release JSON 一定已在 fetch 缓存留副本 |
| `raw.githubusercontent.com` 的静态文件 | 默认可缓存性按文件扩展名而非 MIME；JS/CSS/ZIP/EXE/PDF/图片/音视频等属于默认静态范围，HTML/JSON 等不属于。`cacheTtlByStatus` 可覆盖默认静态缓存 TTL | **可能生效但非必然。** 具体 raw URL 是否带默认扩展名、响应是否 `no-store/private/Set-Cookie`、目标是否其他 CF zone，都会改变结果；对扩展名不在默认表内、无扩展名或动态 raw 路径，不能只凭该选项保证缓存。需实测 |
| 从 `*.workers.dev` 部署的 Worker 发 `fetch()` | 本次页面明确写了新 Workers Caching 支持 `workers.dev`，也写了 Cache API 的 `.workers.dev` 键行为；但**没有**找到“zoneless `workers.dev` Worker 对传出 `fetch()` 使用 `cf.cacheTtlByStatus` 的生效范围”这一组合的明文说明。How the Cache works 的规则以“自己的 zone / 另一个 zone / 非 CF 站点”表述 | **未证实，需实测。** “Cache API 在 workers.dev 已可用”不能推出“`cf.cacheTtlByStatus` 在 workers.dev 一定生效”；`cacheEverything:false` 也不会让问题变成“已关闭” |
| 带调用方 `Authorization` 的 API 子请求 | Origin Cache Control（<https://developers.cloudflare.com/cache/concepts/cache-control/>）与 Cloudflare cache responses（<https://developers.cloudflare.com/cache/concepts/cache-responses/>）：Free/Pro/Business 默认启用 Origin Cache Control；此时带 `Authorization` 的请求，响应只有在 `Cache-Control` 还含 `public`、`s-maxage` 或 `must-revalidate` 时才可缓存。`cacheTtlByStatus` 的文档说匹配时“override cache directives sent by the origin”；但没有原文说明它是否覆盖/满足上述 `Authorization` 独立条件，也没说 `cacheEverything:false` 会豁免它 | **规则确认；组合效果未证实，需实测。** 不能断言带 Token 的 API 响应一定缓存或一定不缓存。`worker.js:501-508` 显示 API 目标可能带调用方 Token 或部署方 Token；非 API 目标会移除 `Authorization`（因此 raw 目标“带调用方 Authorization”在代码层面已被去掉，不是直接转发） |

**对 runtime-auditor RQ-03 的文档侧结论**：把 `cacheTtlByStatus` 称为“独立于 `caches.default` 的第二条回源缓存路径”有官方依据；但“对所有回源 `fetch` 都会在 Cloudflare 缓存留下副本”说过头了。`cacheEverything:false` 并未关闭该路径，但 `cacheTtlByStatus` 也不自动把所有响应变为可缓存；跨域、`workers.dev`、调用方 `Authorization` 的具体组合，官方文档只有原则性规则，**无法仅凭文档确认，需实测**。验证时不要只查 `caches.default.match()`；应看子请求日志/上游命中与响应 `CF-Cache-Status`、`Age`，并在 `workers.dev` 与自定义域、匿名与带 Token、JSON API 与带静态扩展名的 raw 文件上分别测试。

### 2.6 免费计划下的缓存相关限额

- Cache API 每次请求最多 **50 次** `put`/`match`/`delete` 调用（Paid 1,000），与 subrequest 共用同一配额；单个缓存对象最大 **512 MB**（各计划同值；新 Workers Caching 启动期所有计划也受 Free 的 512 MB 可缓存大小限制）。`已确认`
- 使用 `put()` 写入分块（chunked）响应体且大小未知时，后续 `put()` 会阻塞直到前一个完成；不要把大文件缓存串行化。`已确认`
- zone CDN 默认可缓存大小：Free/Pro/Business **512 MB**，Enterprise 默认 5 GB。`已确认`
- Workers Caching 的 purge rate limit **始终按 Free tier** 计算，与账户/zone 套餐无关；其启动期限额见上。`已确认`
- 未找到“Cache API 需要付费计划”的官方表述；免费计划有 Cache API 限额，见上。`已确认`

---

## 3. 关键额度问题：逐种情形给原文依据

### 3.1 `caches.default` 命中

**官方原文：**

> “Only requests that hit a Worker will count against your limits and your bill. Since Cloudflare Workers runs before the Cloudflare cache, the caching of a request still incurs costs.”
> — Workers Pricing, Fine Print <https://developers.cloudflare.com/workers/platform/pricing/>（访问 2026-12-19）

> “It does not read through — responses are only cached when your Worker explicitly calls `put()`, and every request still executes your Worker on the way in.”
> — Workers Caching – Limitations <https://developers.cloudflare.com/workers/cache/limitations/>（访问 2026-12-19）

**结论**：`caches.default.match()` 命中仍是一次已经进入 Worker 的请求，计入 100,000/天；不会因命中而退回额度。它省掉的是回源 `fetch()`（以及该 subrequest 配额/时延），不是 Worker 请求数。`已确认规则；对 cache.match 的套用为直接推断`。

补充：即使 Worker 内的回源 `fetch()` 被 `cf.cacheTtlByStatus` 等选项缓存并命中，入口请求仍已执行 Worker，故同样不会减少 Workers 每日请求数；它只可能减少到上游（例如 GitHub）的请求。见 2.5。

### 3.2 Worker 返回 `Cache-Control` 后由边缘缓存

**官方原文：**

> “Since Cloudflare Workers runs before the Cloudflare cache, the caching of a request still incurs costs.” — Pricing Fine Print

> “When Workers Caching is enabled, requests served from the Worker's cache are billed at the same per-request rate as requests that invoke the Worker. … CPU time is only billed when the Worker runs (on a cache miss or bypass).” — Pricing 脚注 4

> “Cache hits count as requests but do not consume CPU time.” — Pricing Example 5

**结论**：

- 传统路径：请求先到 Worker，再由 Cloudflare 缓存 Worker 返回的响应；“缓存了该请求仍产生费用”，所以**不省每日请求额度**。
- 新 Workers Caching：命中时确实不运行 Worker，但 **仍按请求计费/计数**，只免 CPU。因此“缓存后刷新不再触发 Worker 执行”可以成立（仅新机制且已启用），但“可直接省每日请求额度”不成立。
- 该结论不依赖 GitHub 上游是否返回可缓存头；只要讨论的是 Worker 自己的请求额度，就按 Workers 侧规则判断。

### 3.3 浏览器本地缓存

**官方原文：**

> “The browser cache is controlled through the `Cache-Control` header sent in the response to the client (the `Response` instance return from the handler). Workers can customize browser cache behavior by setting this header on the response.”
> — How the Cache works, “Edge versus browser caching” <https://developers.cloudflare.com/workers/reference/how-the-cache-works/>

> “Purging Cloudflare’s cache does not affect assets stored by a visitor’s browser.”
> — Edge and Browser Cache TTL <https://developers.cloudflare.com/cache/how-to/edge-browser-cache-ttl/>

> “`private` — Indicates the response message is intended for a single user, such as a browser cache, and must not be stored by a shared cache like Cloudflare…”
> “`s-maxage` … Browsers ignore `s-maxage`.”
> “`no-store` … The response is never written to disk or memory, which means the browser must fetch it again every time.”
> — Origin Cache Control <https://developers.cloudflare.com/cache/concepts/cache-control/>

**结论**：浏览器缓存是另一层。浏览器若直接命中本地缓存，HTTP 请求没有到达 Cloudflare，Worker 不会执行，也就不会新增一次 Workers 请求计数。这是由“浏览器本地复用 → 无网络请求 → 无 Worker 调用”的机制推断，官方没有一句“browser hit 不计 Workers 配额”的原话；不要把它写成直接引文。反过来，`private` 只代表“浏览器可存、共享缓存不可存”，它**不会**让 CDN 命中免掉 Worker 计数。

### 3.4 对 README 的具体含义（只列待核实，不代替代码审计）

见第 6 节逐条对照。

---

## 4. Cloudflare 原生 Rate Limiting

来源：Rate limiting rules <https://developers.cloudflare.com/waf/rate-limiting-rules/>；Request rate calculation <https://developers.cloudflare.com/waf/rate-limiting-rules/request-rate/>（访问 2026-12-19）。

页面版本：Rate limiting rules 页面标注 `dateModified: 2026-12-18`；Request rate calculation 页面标注 `dateModified: 2026-04-16`。以下数值取自访问日页面。

| 问题 | 官方事实 / 原文 | 状态 |
| --- | --- | --- |
| 免费计划是否提供 | **提供，但只有 1 条规则**（Free 列：Number of rules = `1`；Pro 2，Business 5） | `已确认` |
| 免费规则能匹配什么 | 规则表达式可用字段：**Path、Verified Bot**；不能像付费版那样用 Host、Full URI、Method、Source IP、User Agent 等作为匹配字段；计数特征只有 **IP**；计数周期固定 **10 秒**；缓解时长固定 **10 秒**；不支持 custom counting expression；**Cache exclusion: No** | `已确认` |
| 是否全局共享计数 | **否**。“Counters are not shared across data centers, with the exception of data centers associated with the same geographical location.” “Cloudflare does not support global rate limiting counters across the entire network. Each data center maintains its own counters.” 每条规则强制带 `cf.colo.id` 特征 | `已确认`；README “计数全局共享”错误 |
| 是否“边缘层拦截、不占用 Worker 执行时间” | Rate Limiting 是 WAF 规则，属于请求进入应用安全规则引擎后的处置；命中限流后由 Cloudflare 直接执行动作，不需要 Worker 代码来计数或拦截，因此正常情况下不会为被限流请求增加 Worker 执行/CPU。**但本次检索到的 Rate Limiting 页面没有直接写“does not consume Worker execution time”这句原文**；且 Workers 子请求到同 zone 时可能被单独计数（官方 Troubleshooting 明确提到）。 | **结论方向合理，但“不占用 Worker 执行时间”作为官方逐字引文未证实**；实际 WAF→Worker 顺序与子请求计数需按流量实测/另查执行顺序页 |
| 作用域（挂在哪里） | 规则按 **zone** 创建（文档步骤为 create a rate limiting rule in dashboard for a zone；Enterprise 另有 account-level rulesets 预览）；不是给单个 Worker 的 binding。`workers.dev` 是 Cloudflare 管理的共享 zone，部署者没有自己的 zone 控制台；能否在 `workers.dev` 上自行创建该规则，官方文档未给正面步骤 → **待核实**；若要按 README 建议“在面板另配”，通常需自定义域/自有 zone | `已确认`（zone 级）；`workers.dev` 可行性 `待核实` |
| 30 秒窗口 | Free 固定 **10 s** 计数周期、**10 s** 缓解；30 s 不是免费原生规则的可用周期，更不能实现“30 秒 300 次”这一精确组合（免费只有 1 条且固定 10 s/10 s，计数 IP+colo） | `已确认`；300 次阈值是否允许、如何换算需另看参数，但仅周期已不匹配 |
| 与 Worker 的关系 | 官方说明 Workers 子请求到同一 zone 时，某些情况下会被计为独立请求，可能让规则更早触发（Troubleshooting 链接见该页）；不能假设它只统计外部 eyeball 请求 | `已确认`（有该注意项）；具体影响需审计代码是否对同 zone 发子请求 |

> **不要把 WAF Rate Limiting 与 Workers Rate Limiting binding 混淆。** 本节核对的是 README 所指“Cloudflare 面板另配原生 Rate Limiting 规则”。若代码使用 Workers 内置 Rate Limiting binding，其额度、作用域与本地计数语义不同，需另查 Workers Rate Limiting 文档，不能拿本节表格套用。

**结论**：免费账户确实有 1 条 WAF 原生限流规则，但仅 Path/Verified Bot 匹配、IP 计数、10 s/10 s、按机房（及同地理位置的机房组）分开计数；**不是全局**。README 的“30 秒 300 次、不占 Worker 执行时间、计数全局共享”三项均不能原样当作已证实的 Cloudflare 原生限流能力。

**对队长追加问题的逐项回答**：① 规则数：Free **1 条**（Pro 2、Business 5）；② 计数周期 **10 s**（固定，不支持 Free 自选 30 s）；③ 缓解时长 **10 s**（固定）；④ “全局共享”的官方反证原文：“Counters are not shared across data centers, with the exception of data centers associated with the same geographical location.” 以及 “Cloudflare does not support global rate limiting counters across the entire network. Each data center maintains its own counters.” 每条规则还强制带 `cf.colo.id`。⑤ “不占用 Worker 执行时间”在本次 Rate Limiting 两页没有逐字原文，只能确认规则由 Cloudflare WAF/Ruleset Engine 执行，不能把它写成官方原话。

---

## 5. 与项目相关的 Workers Logs / Observability 与 Cache Purge

### 5.1 Workers Logs / Observability 免费额度

来源：Workers Logs <https://developers.cloudflare.com/workers/observability/logs/workers-logs/>；Observability Pricing <https://developers.cloudflare.com/observability/pricing/>；Workers Pricing <https://developers.cloudflare.com/workers/platform/pricing/>（访问 2026-12-19）。

| 项目 | Free | Paid | 原文/备注 |
| --- | --- | --- | --- |
| Workers Logs 是否默认开启 | 新建 Worker 默认启用 observability；已有 Worker 需在 Wrangler 配置 `observability.enabled = true`（或等价的 Dashboard 设置）才写入 Workers Logs | 同左 | “All newly created Workers will come with the observability setting enabled by default.” 控制台手工新建是否落入该默认，需在账户确认；不要假定老 Worker 一定有日志 |
| ingestion 额度（账户级共享） | **0.5 GB（500 MB）/天**；到量停止摄入，00:00 UTC 恢复 | 50 GB/账期包含，超出 $0.25/GB；另有每日硬上限 5 TB（5,000 GB），超出后按账户采样 | Workers Logs 文档 Limits 表与 Observability Pricing；与 Traces、Issues 等共享。不要把 Paid 的 50 GB/账期误写成每日额度 |
| 存储/保留 | 7 天保留；Free 无额外存储费、不提供超量 ingestion | 10 GB-month 包含；超出 $0.10/GB-month；默认 7 天 | “On Free, Cloudflare stops ingesting new data when you reach the daily limit. Ingestion resumes … at 00:00 UTC.” 已存数据仍可查到 7 天期满 |
| 单条日志大小 | 256 KB；超出截断，`$cloudflare.truncated=true` | 同左 | 日志保留上限 7 天 |
| 生效日期 | 该计费自 **2026-12-01** 起；Free/Pro/Business 自动适用 | 同左 | 审计基准日 2026-12-19，已生效 |
| 与 Workers 请求额度关系 | Observability 的 GB 额度与 Workers 的 100k 请求额度是两套独立额度；日志 ingestion 不等于 Worker 请求计数 | — | `已确认`（两套文档分别计量） |

**与 README 的关系**：README 没有提到 Workers Logs，但 worker.js 若写 `console.log`，实际会产生日志数据并计入上述账户级额度；是否启用了 observability 以及输出量需代码/部署配置核实。不应把它算成“额外 Worker 请求额度”或免费无限日志。

### 5.2 Cache Purge

来源：Purge cache <https://developers.cloudflare.com/cache/how-to/purge-cache/>；How the Cache works（单文件 purge / Cache API purge）<https://developers.cloudflare.com/workers/reference/how-the-cache-works/>；Workers Caching – Limitations <https://developers.cloudflare.com/workers/cache/limitations/>（访问 2026-12-19）。

| 项目 | 官方事实 | 与项目的关联 |
| --- | --- | --- |
| Free 是否可用 purge | 可用：URL、Hostname、Tag、Prefix、Purge Everything 均在 Free 列出 | `已确认`；但只有自有 zone 才能操作对应 zone 缓存；`workers.dev` 无自有 zone 控制台，不能假设可 purge 其托管缓存 |
| 速率/操作上限 | 按账户：Free 5 requests/min（bucket 25）；单请求最多 100 operations；单文件 purge Free 800 URLs/s、每请求最多 100 URLs。Hostname/Tag/Prefix/Purge Everything 共用该速率；Paid 更高 | `已确认` |
| Cache API 资产如何清 | `cache.delete` 仅本机房；要全局清需标准 purge，但并非所有端点适用于 Cache API；Purge Everything 可清 zone 内所有数据中心相关资产；Worker 自定义 cache key 的 URL 不能直接按 URL purge，需按 tag/host/prefix 或 everything（另见 How the Cache works） | `已确认`；项目若用版本化合成 URL，需审计清理策略是否依赖不存在的自动全网失效 |
| Workers Caching 如何清 | 独立于 Cache API；`ctx.cache.purge()` / `invalidate()` 清它；它的 purge 速率**始终按 Free tier**，不管账户套餐；无 “purge by host”；可按 tag、path prefix、purgeEverything | `已确认`；仅在新 Workers Caching 已启用时相关 |
| 成功响应不等于已清除 | 成功 purge 返回 HTTP 200 只说明请求被接收，不保证命中了缓存条目；需再请求并看 `CF-Cache-Status` 不再为 HIT | `已确认`；不要用 200 当作缓存已清的唯一证据 |
| Browser cache 不受 purge 影响 | “Purging Cloudflare’s cache does not affect assets stored by a visitor’s browser.” | `已确认`；README 把浏览器缓存与边缘缓存混为一谈会误导 |

---

## 6. 对照 README 的待代码审计核实项

> 以下只做“README 说法 vs 官方文档”的核对与代码审计提示，**不代替代码审计，也不对 `worker.js` 实现下结论**。行号基于当前工作区 `README.md`。

| README 行号与说法 | 官方文档核对 | 待代码审计/验证项 |
| --- | --- | --- |
| `README.md:90-106` 的“缓存与限流”整体前提：把 Cache API、边缘 CDN、浏览器缓存当作同一个“边缘缓存/额度” | **不成立**：`caches.default` 是 Worker 内显式编程缓存，请求已进 Worker；新 Workers Caching 是另一套前置缓存且需显式启用；浏览器缓存是第三层。三者的计数与失效规则不同 | 查 `worker.js`：哪些路径调用 `caches.default.match/put/delete`，哪些依赖返回 `Cache-Control`，是否启用 Workers Caching（仓库是否有 Wrangler 配置）、是否另有 zone Cache Rules；三者逐一标注 |
| `README.md:105`：“首页 HTML 带 `Cache-Control: public, max-age=3600`。…缓存后刷新不再触发 Worker 执行，可直接省每日请求额度” | 若命中**浏览器本地缓存**：可不再发请求，故不新增 Worker 调用（推断）；若指望**边缘缓存**：官方明确 Workers 在缓存前运行、缓存请求仍计费；新 Workers Caching 命中也不省请求数，只免 CPU。且 Free 下新 Workers Caching 需 `cache.enabled:true`，纯控制台粘贴步骤未提供 | 查首页响应在哪些路径设置该头；该头是否会被后续 `new Response`/重写丢失；是否 `private`/`no-store` 等；是否真的用 `caches.default` 缓存 HTML；在无痕窗口/普通刷新/硬刷新分别看 DevTools 是 `from disk cache` 还是请求到边缘；不要以 README 结论代替实测 |
| `README.md:106`：“限流只统计需要回源的请求：命中边缘缓存的请求不计入额度，因此单 IP 额度放宽为 30 秒 300 次” | **两件事都要分开**：①“命中边缘缓存不计入 Workers 额度”对 `caches.default` 命中不成立；对浏览器命中不产生请求才可能不计；②这里的“额度/限流”若指项目自己的单 IP 计数，需看它是否只在 MISS 时自增；若指 Cloudflare 原生限流，Free 固定 10 s/10 s、IP+colo，不是 30 s/300 次。 | 查 `worker.js`：单 IP 计数器在 `cache.match` 之前还是之后？HIT 是否完全不进入限流函数？计数存内存/DO/KV/外部？多个 isolate/colo 是否共享？“300 次/30 秒”是滑动窗口/固定窗口/令牌桶？命中 HIT 的并发请求是否绕过；`429` 响应是否被自己/浏览器缓存。**特别核实**：代码是否把“缓存命中不计入项目自限流”误写成“Cloudflare 不计 Workers 请求额度” |
| `README.md:106`：“建议在 Cloudflare 面板另配原生 Rate Limiting 规则（在边缘层拦截，不占用 Worker 执行时间，且计数全局共享）” | 免费确有 1 条 WAF 规则，但只有 Path/Verified Bot 匹配、IP 计数、10 s/10 s，按机房/同地理组计数，**不是全局**；是否真正“不占 Worker 执行时间”未找到逐字原文；规则是 zone 级，`workers.dev` 是否能由用户自建待核实 | 核对部署入口：若是 `workers.dev`，是否有自有 zone 可挂 WAF 规则；如另配了规则，导出实际规则表达式/周期/动作确认；注意 WAF 对 Workers 子请求的额外计数；如实际是 Workers Rate Limiting binding，不要套 WAF 结论 |
| `README.md:100`：“超过 32 MB 的响应…补 `Cache-Control: public, max-age=86400` 交给浏览器…重复下载不必再经过 Worker” | 若真由浏览器本地缓存并复用，重复下载确实可不经过 Worker（推断）；`max-age=86400` 只对遵循该头的浏览器有效，且 `no-store`/强制刷新/隐私模式可能不复用。它不是边缘缓存，也不承诺节省边缘请求 | 查代码是否真的对大响应设该头、是否有 `Content-Disposition`/下载场景导致浏览器行为不同；测试 DevTools `from disk cache`；大响应是否被 gzip/分块影响头保留 |
| `README.md:97-99`：可变 ref raw 用 300 s、`cacheTtlByStatus` 和 `Cache-Control` 同时设置；命中时按当前配置重写 `Cache-Control` | 官方 `cacheTtlByStatus` 覆盖 origin 缓存指令但**不自动** `cacheEverything:true`；`caches.default` 的 `match` 返回的响应重写头后再返回，可影响浏览器/边缘；`cache.put` 不支持 SWR/stale-if-error；`Cache-Control: no-cache/no-store` 在 Cache API 的语义与普通 CDN 不同 | 查实际 `fetch` 调用是否同时设 `cacheEverything`、TTL 单位、状态码区间是否覆盖 206/302；查 `cache.put` 写入的是重写前还是重写后头；查 `caches.default.match` 命中后是否真的重写 `Cache-Control` 且不把内部 `x-cache-status` 泄漏给客户端；查 `no-cache` 请求是否按 README 跳过 `match`，而写入时 `put` 又是否接受该响应；核实 300 s 是否会被 Edge Cache TTL 最小值/其它规则覆盖（Free Cache Rules 最小 2h，但 `cf.cacheTtl` 不当然同此限制） |
| `README.md:95`：版本化缓存键 `https://cache.key.v2/{host}/{path}?{query}`，改版本即让全网旧键立即失效 | Cache API 是机房本地；`caches.default` 的键是传入的 Request URL，合成 key 可行但不会自动全网删除旧条目；旧条目会按 TTL 自然过期，且 Worker 自定义 cache key 的 URL 不能按 URL purge（How the Cache works）。是否使用 `cf.cacheKey`（Enterprise-only）需区分 | 查 `buildCacheKey` 返回给 `cache.match/put` 的 Request 还是 `cf.cacheKey`；若用 `caches.default`，确认各机房是否各自有旧 key 残留；新版本上线后旧条目是否仍占空间/是否影响计费；`CACHE_VERSION` 是否真进入键；query 排序/空值/编码是否稳定 |
| `README.md:93-94,98`：Release API 缓存 60 s；带 `Authorization` 时既不能读也不能写；匿名/部署 Token 共用？ | 新 Workers Caching 对带 `Authorization` 的请求默认 BYPASS（除非响应有 `public`/`must-revalidate`/`s-maxage`）；`caches.default` 的 `match/put` 本身不会自动按 `Authorization` 隔离，需代码手动分支；`Cache-Control: private` 只防共享缓存，不自动阻止 `cache.put` | 查 `cache.match` 前是否真的先判断 `Authorization`；部署方 `GITHUB_TOKEN` 是在子请求 `fetch` 时注入还是入站请求就有；如果入站带了任意 `Authorization`，是否绕过缓存读**和**写；缓存条目是否可能被不同身份复用；响应 `Vary`/`Set-Cookie`/`Cache-Control: private` 是否被正确设置 |
| `README.md:98`：带 `no-cache/no-store/Pragma: no-cache` 只在可变 raw 路径穿透；其他静态路径即使带强刷头也照常命中；回源后仍写回边缘缓存 | 对 `caches.default`：是否跳过 `match` 完全由代码决定；是否仍 `put` 由代码决定；`cache.put` 不支持 SWR/stale-if-error；对 zone CDN：Origin Cache Control 默认启用时 `no-cache` 可缓存但每次重验证，`no-store` 不缓存。新 Workers Caching 的 `no-cache` 会调用 Worker，`no-store` BYPASS | 查请求头判断是否大小写不敏感、是否只检查 exact token；是否把客户端 `Cache-Control` 透传给上游/缓存键；强刷绕过是否可被构造头滥用；写回缓存时是否把 `no-store` 响应误存；`Pragma` 非标准且官方 Workers 缓存主要看 `Cache-Control`；核实 32 MB 阈值与 `tee()` 分支是否可能把大响应写入 |
| `README.md:101-102`：GitHub 匿名 60/h、Token 5000/h；额度耗尽返回 403/429 + `x-ratelimit-*` | **不是 Cloudflare 额度**。GitHub 官方确认：未认证请求按**发起请求的 IP** 计，60/h；用个人访问令牌认证后计入个人 5,000/h；超过 primary limit 返回 403 或 429 且 `x-ratelimit-remaining: 0`。secondary limit 也可返回 403/429，但通常由错误消息指明，未必 `remaining=0`。README 第 102 行已区分“403 但仍有额度”，方向正确；第 101 行的 60/5000 与官方一致 | 查 Worker 是否原样透传 `x-ratelimit-*`、是否把 GitHub 403/429 与本地 429 混淆；Token 是否真在部署后生效；匿名出口 IP 是 Cloudflare 共享出口（README 此句的 Cloudflare 侧“所有访客同一出口”未在本页证实），60/h 是 GitHub 按来源 IP 的额度，不是 Cloudflare 额度；Release 缓存是否可能把匿名额度结果缓存给 Token 用户（README 说不会，需审计）；`x-ratelimit-reset` 是 UTC epoch **秒**，前端展示需按秒而非毫秒换算；GitHub 提醒不同区域处理时 `remaining` 可能波动，不应依赖精确值做硬逻辑 |
| `README.md:18,34,44`：匿名/Token 额度与“Release 列表受匿名额度限制” | 同上，属于 GitHub 官方 API 额度；Cloudflare 免费 Workers 的 100k/天与 GitHub 60/5000 每小时是两套独立额度，不能相互换算或写成一个“总额度”。GitHub 文档把个人访问令牌（未按 classic/fine-grained 区分额度）归入认证用户 5,000/h；不能套用 GitHub App installation token 或 `GITHUB_TOKEN` in Actions 的其他额度 | 查代码注释/提示文案是否把两套额度混写；`x-ratelimit-reset` 的秒/毫秒换算与本地时间展示；Token 提升是否真为 5,000/h 需以实际 `x-ratelimit-limit` 响应为准（例如 GitHub App token、Actions 内置 `GITHUB_TOKEN` 不是同一额度口径） |

---

## 7. GitHub 官方额度（不是 Cloudflare 额度）

> **明确标注：以下全部是 GitHub 的 API 速率限制，不是 Cloudflare Workers 的额度。** 仅用于核对 README 中涉及 GitHub 的表述；来源为 GitHub 官方文档，与 Cloudflare 免费额度无关。

来源（均访问于 2026-12-19）：

- GitHub Docs — Rate limits for the REST API：<https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api>（页面标注 API Version `2026-03-10`）
- GitHub Docs — Troubleshooting the REST API：<https://docs.github.com/en/rest/using-the-rest-api/troubleshooting-the-rest-api>
- GitHub Docs — Managing your personal access tokens：<https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens>

| README 说法 / 问题 | GitHub 官方原文关键句 | 状态 |
| --- | --- | --- |
| 匿名 60 次/小时，按来源 IP | “Unauthenticated requests are associated with the originating IP address, not with the user or application that made the request. The primary rate limit for unauthenticated requests is 60 requests per hour.” | `已确认`（GitHub 额度，不是 Cloudflare） |
| 配置 Token 后 5,000 次/小时 | “You can use a personal access token to make API requests. … All of these requests count towards your personal rate limit of 5,000 requests per hour.” | `已确认`（普通个人用户；GitHub Enterprise Cloud 所属 App/OAuth 可有 15,000/h；GitHub App installation token、Actions 内置 `GITHUB_TOKEN` 另有口径，不能混用） |
| 超过额度返回 403 或 429，带 `x-ratelimit-remaining: 0` | “If you exceed your primary rate limit, you will receive a `403` or `429` response, and the `x-ratelimit-remaining` header will be `0`.” | `已确认`（只对 **primary** limit 保证 remaining=0） |
| 额度恢复时间 `x-ratelimit-reset` | “The time at which the current rate limit window resets, in UTC epoch seconds.” | `已确认`：单位是秒；README 说透传该头没问题，展示逻辑需审计 |
| 二级限流也可能 403/429 | “If you exceed a secondary rate limit, you will receive a `403` or `429` response and an error message that indicates that you exceeded a secondary rate limit. If the `retry-after` response header is present, you should not retry your request until after that many seconds has elapsed. If the `x-ratelimit-remaining` header is `0`, you should not retry … until … `x-ratelimit-reset` … Otherwise, wait for at least one minute before retrying.” | `已确认`；secondary 限流可能 `remaining` 不为 0，所以 README 第 102 行“remaining 确实为 0 才提示额度耗尽，否则提示二级限流等”方向合理 |
| 限流响应头的权威性 | “The `x-ratelimit-*` headers are the authoritative source for your current rate limit status and may differ from values reported by the `GET /rate_limit` endpoint. If the two disagree, rely on the response headers.”；“rate limit values can vary from one response to the next based on the location handling the request” | `已确认`；不要依赖精确 remaining 做严格等于判断（应容忍上下波动） |
| 所有访客共用 Cloudflare 出口 IP | GitHub 文档确认匿名额度按 originating IP；但“所有请求都从同一个 Cloudflare 出口 IP 发出”不是该 GitHub 页的原文，也未在本次 Cloudflare 文档中核实 | 前半 `已确认`；共享出口 IP 的规模/是否同一 IP `待核实`，不要写成官方原话 |
| 文档列出的二级限流例子 | 并发 REST+GraphQL 不超过 100；单端点 REST 不超过 900 points/min；等等；且 “These secondary rate limits are subject to change without notice.” | `已确认`；与 README 的“仓库被禁用/二级限流/匿名不可访问”提示只是可能原因，不是官方对 403 的穷举分类 |

**边界**：GitHub 额度由 GitHub 按其文档执行，与 Cloudflare Workers 的 100,000 次/天、CPU、subrequest 配额是独立的两套限制。GitHub 的 `60/h` 不能写成“Cloudflare 免费版只有 60 次/小时”，Cloudflare 的 100k/天也不能抵消 GitHub 限流。

---

## 8. 检索限制与未证实事项汇总

- Cloudflare Docs 的 `.well-known/search` 在本次会话多次返回 36B 挑战/错误页；`web_search` 对站点限定查询返回无关结果。可直接访问的 `.md` 页面已读取；未能读取全部超长页面尾部，因此重定向最大跳数、Cache API/TTL 明确上限等未取得原文的项均标为“待核实/未证实”，没有用记忆补齐。
- 以上文档事实不包含任何真实 Cloudflare 账户、部署或线上请求测试；没有调用账户 API、没有修改 `worker.js` / `README.md` / `image/`，也没有运行部署。
- 仍需代码审计者回答的：`worker.js` 实际用了哪套缓存、计数在命中前还是后、是否真的启用了 Workers Caching/observability、合成 key 如何传入、原生限流是否只是建议并未配置等。
