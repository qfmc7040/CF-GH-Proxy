# CF-GH-Proxy 审计发现交叉核验与必要性裁剪

> 核验对象：`worker.js`、`README.md`，工作区 HEAD `82ad75619d3740298bf6d9e54c1c7d2d8985a833`（commit `82ad756`）。  
> 核验日期：2026-12-19。  
> 输入底稿：`audit/evidence/cf-docs.md`（t1）、`audit/evidence/runtime-quota.md`（t2）、`audit/evidence/security-abuse.md`（t3）。  
> 本文件为 t4 唯一新增产物。核验方式为**只读静态复核 + 官方文档复核**；未修改业务代码，未部署，未调用真实 Cloudflare 账户，未使用或验证任何 Token，未对线上 Worker 发请求。文中“已确认”均指静态代码或官方文档层面的确认，不等于已完成线上复现。

---

## 0. 结论摘要

1. **P0 只有四项，均为安全修复**：任意 API 使用部署方 Token（V-01）、私有 Release 元数据进入匿名共享缓存（V-02）、删除上游 CSP 导致 raw SVG 同源脚本风险（V-03）、显式 HTTP API 目标可能明文携带 Token（V-04）。四项都可用较小改动收口，不应被文档优化或架构建议淹没。
2. **一个高潜在风险需要实测，但可先隔离**：`cf.cacheTtlByStatus` 对所有回源 `fetch` 生效，API 目标也被赋予 **604800 秒** 的回源缓存 TTL（V-07）。官方文档只支持“可能形成另一条缓存路径”，没有证明本项目一定命中；在实测前不得写成“已发生泄露”。
3. **原先两条最醒目的“额度/缓存”结论要改的是 README，不是代码**：Cache API 命中仍会执行 Worker、仍计 Workers 请求与 CPU；它只不计本项目自己的回源限流。原生 WAF Rate Limiting 的免费规则按机房独立，不是全局，且“完全不占 Worker 执行时间”没有官方逐字原文。
4. **降级/裁剪**：通配 CORS（SA-05）不是独立漏洞，降为 Low 并接受现状；Azure 通配重定向域（SA-10）未证实可利用，明确不改；HTML 反代删 CSP（SA-11）并入 V-03，不单列修复；近似限流（RQ-04/SA-06）接受现状，只补文档，不引入 Durable Objects/KV。
5. **本次新增一项待实测的文档/功能不一致（V-16）**：README 第 24 行称私有 Release 附件可用部署方 `Contents: Read-only` 下载，但 UI 使用 `browser_download_url`（`worker.js:1052`），而非 API 目标的下载不会带部署方 Token（`worker.js:501-508`、`810-814`）。静态证据强，仍需部署实测确认。
6. **可优化点不是缺陷**：保留公开仓库 Release 缓存的收益、API 缓存统一到单层、开启 Workers Logs 观察现有失败分支、补齐 `If-Modified-Since`、公开部署的入口防护，均单列于第 4 节，并明确是否建议现在做。

---

## 1. 核验方法与边界

- 逐行复读 `worker.js` 的入口匹配、Token 注入、缓存分支、重定向、限流、响应头与 Release 前端资源链接；逐条对照 `README.md:18-107`。
- 重新读取三份底稿，并对其关键结论做独立核对：哪些是代码事实、哪些是官方原文、哪些只是机制推理、哪些必须实测。
- 对 Cloudflare 官方页面做同日复核，重点是 Workers Pricing、Cache API、Workers Caching Limitations、Cache using fetch、Fetch API、WAF Rate Limiting rules 与 Request rate calculation。官方页面会更新，URL 与访问日期见 5.3。
- 本环境尝试用 `curl` 查看公开 raw SVG 的真实响应头，但本机 schannel 报 `SEC_E_NO_CREDENTIALS`（exit 35），**没有取得 raw 实际 CSP 头**；因此 V-03 的上游 CSP 事实仅引用 t3 的外部公开证据，不冒充官方原文或本地实测。
- 未做任何线上验证，包括：真实 Token 权限、Worker 运行时是否把 HTTP 升级为 HTTPS、`cf-cache-status`/`age`、raw SVG 的浏览器执行、`cacheTtlByStatus` 是否实际落盘、并发限流偏差、Free 每日请求计数与 Workers Logs 实际用量。相关结论均标明“需实测”。

---

## 2. 统一发现台账

### 2.1 总表

| 统一 ID | 标题 | 最终等级 | 类别 | 确认状态 | 原编号 |
| --- | --- | --- | --- | --- | --- |
| V-01 | 通用 API 反代把部署方 Token 用作任意 API 凭据 | **Critical** | 必须修复 | 已确认（静态；前提是配置 Token） | SA-01 |
| V-02 | 私有 Release 列表写入共享缓存，匿名可读 | **High** | 必须修复 | 已确认（静态；前提是私有库 + Token） | SA-02、RQ-05 |
| V-03 | 删除上游 CSP：raw SVG 同源脚本风险，HTML 失去纵深 | **High（潜在）** | 必须修复 | 代码已确认；浏览器利用需实测 | SA-03、SA-11 |
| V-04 | 显式 `http://api.github.com` 保留明文目标，仍注入 Token | **Medium** | 必须修复 | 代码路径已确认；实际明文传输需实测 | SA-04 |
| V-05 | 通配 CORS 与宽方法预检 | **Low** | 接受现状 | 已确认设计；非独立漏洞 | SA-05 |
| V-06 | 公共代理可被耗尽 Workers/GitHub 额度 | **Medium（风险）** | 接受现状（附文档/运维说明） | 机制已确认；实际速率未测 | SA-06 |
| V-07 | `cf.cacheTtlByStatus` 可能形成绕过版本/身份/阈值的第二层缓存 | **High（潜在）** | 建议修复（先验证，可先隔离） | **需实测** | RQ-03、SA-07 |
| V-08 | 基于 Cache API 的限流非原子、单机房、窗口边界双倍突发、fail-open | **Medium（风险）** | 接受现状（附文档修正） | 代码已确认；偏差幅度需负载验证 | RQ-04 |
| V-09 | README 把本站限流/浏览器缓存写成 Workers 额度结论 | **Medium** | 文档修正 | 已确认 | RQ-01、RQ-07 |
| V-10 | README 称原生 Rate Limiting“全局共享、不占 Worker 执行时间” | **Medium** | 文档修正 | 已确认（官方资料） | RQ-02 |
| V-11 | README 暗示命中重写 `Cache-Control` 可避免旧条目滞留 | **Low** | 文档修正 | 已确认 | RQ-08 |
| V-12 | 静态缓存分支 `waitUntil(cache.put)` 无 `.catch`，且未删 `Set-Cookie` | **Low** | 建议修复 | 已确认（静态） | RQ-06、SA-09 |
| V-13 | 签名查询参数被清除的缓存键会延长已签名资源的可读期 | **Low** | 仅观察/接受现状 | 行为已确认；实际利用取决于是否使用签名私有链接 | SA-08 |
| V-14 | Azure 通配重定向域 | **Low** | 仅观察（明确不改） | 未证实可利用 | SA-10 |
| V-15 | 资源/性能上限观察 | **Info** | 仅观察 | 未发现确定超限；若干项需实测 | RQ-09 |
| V-16 | 私有 Release 附件下载说明可能未兑现 | **Medium（文档/功能）** | 文档修正（或补齐功能） | 本次新增；静态证据强，待部署实测 | 新增 |

> 正面发现 RQ-10、SA-12 及 t3 的 POS-01..POS-12 不构成修改项，映射与理由见 2.3。

### 2.2 详细台账

#### V-01 通用 API 反代把部署方 Token 用作任意 API 凭据

- **等级/类别/状态**：Critical / 必须修复 / 已确认（静态；线上利用未验证）。
- **证据**：
  - `worker.js:51` 的匹配规则接受任意 `api.github.com` 路径；`worker.js:420` 仅按主机名识别 API 目标。
  - `worker.js:486` 读取调用方 `Authorization`；`worker.js:501-505` 在调用方未带该头且配置了 `GITHUB_TOKEN` 时，**不检查方法、路径或 GraphQL**，直接注入 `Bearer`。
  - `worker.js:517-526` 将调用方的方法、请求体原样交给 `handleProxyFetch`；`worker.js:605-609` 原样返回 API 响应。
  - `README.md:21`、`24`、`36`、`72`、`103` 明确推荐配置带私有仓库读取或 `repo` 权限的 Token，并说明匿名请求会用部署方 Token。
  - GitHub 官方令牌文档（见 5.3）区分 Classic scopes 与 Fine-grained permissions；本项目建议的 Classic `repo` 权限范围远大于“读取 Actions Artifacts”。
- **机制与影响**：任何知道 Worker 地址的匿名调用方，都能借部署方 Token 调用任意 `api.github.com` REST 端点，包括 POST/PATCH/PUT/DELETE 和 GraphQL；也可读取该 Token 可访问的私有仓库、Actions 日志/产物、Release 元数据等。若 Token 为 Classic `repo`，还可能写入仓库内容、Issue、Release 等。影响上限由 Token 权限决定，但“任意路径 + 任意方法”使最小权限设计失效。
- **前提条件**：Worker 部署时配置了 `GITHUB_TOKEN`，且 Worker 地址可被调用方访问；Token 的仓库范围/权限决定具体影响。未配置 Token，或 Token 仅能读公开数据时，不构成本条 Critical，但仍有未授权消耗额度的问题。
- **最小建议**：在注入部署方 Token 前做**正向白名单**：仅允许所需只读方法（GET/HEAD）及明确路径，例如读取 Release 列表、按 ID 下载 Actions artifact 所需的精确端点；对写方法、GraphQL、其他仓库/其他 API 路径一律不注入部署方 Token（可匿名转发或直接 403）。不要只靠“调用方未带 Authorization”作为授权判断。立即缓解可同时把 Token 换成仅公开仓库、仅必要只读权限的 Fine-grained Token，但不能替代代码修复。
- **是否确认**：静态确认；未使用真实 Token 做越权请求。

#### V-02 私有 Release 列表写入共享缓存，匿名可读

- **等级/类别/状态**：High / 必须修复 / 已确认（静态；私有库 + Token 前提）。
- **证据**：
  - `worker.js:431-432` 的 `apiCacheable` 只检查“调用方没带 `Authorization`、GET、路径为 Release 列表”，不检查部署方 Token 是否存在、仓库是否公开。
  - `worker.js:535-554` 在 `response.ok` 时把使用部署方 Token 取到的响应 `tee()` 后写入 `caches.default`，缓存头设为 `public, max-age=60`。
  - `worker.js:446-475` 对后续匿名 GET 直接 `cache.match` 返回；命中分支不校验仓库可见性。
  - `README.md:94` 却称“只有用部署方 `GITHUB_TOKEN` 取到的结果才会被缓存”，没有说明结果可能来自私有仓库并被匿名读取。
- **机制与影响**：匿名请求 `/api.github.com/repos/<owner>/<repo>/releases` 时，Worker 用部署方 Token 回源；若该 Token 可读私有仓库，私有 Release 的标题、说明、附件名/大小/下载链接等元数据被写入共享缓存。知道仓库名的匿名用户随后可在 60 秒 TTL 内命中读取；持续轮询还可在每次过期后触发 Token 回源刷新。调用方自带 `Authorization` 时绕过缓存并不能阻止匿名路径。
- **前提条件**：部署方 Token 有私有仓库读取权限；攻击者知道 owner/repo；Worker 无额外访问控制。
- **最小建议**：只要存在部署方 Token，就**不要读/写共享 API 缓存**；最安全的简单做法是把 `apiCacheable` 收紧为“无调用方 Token 且无部署方 Token”的匿名公开请求，或彻底移除 API 响应缓存。若希望保留公开仓库的缓存收益，可后续做显式公开性判定（见 O-01），但不要用 Token 响应直接共享。同步修正 README 第 94 行。
- **是否确认**：静态确认；未在真实私有仓库验证。

#### V-03 删除上游 CSP：raw SVG 同源脚本风险，HTML 失去纵深

- **等级/类别/状态**：High（潜在）/ 必须修复 / 代码路径已确认；浏览器利用需实测。
- **证据**：
  - `worker.js:49` 放行 `raw.githubusercontent.com`；`worker.js:847-853` 对**所有**回源响应删除 `content-security-policy`、`clear-site-data`、`x-frame-options`、`set-cookie`，然后原样返回响应体与 `Content-Type`。
  - `worker.js:79-83` 的 `SECURITY_HEADERS` 只补 `nosniff`、`Referrer-Policy`、`X-Frame-Options: DENY`，没有补 CSP。
  - `README.md:87` 说明 `/tree/` 与裸仓库页面会原样反代 GitHub HTML。
  - t3 引用的第三方公开资料称 `raw.githubusercontent.com` 对 SVG 发送限制脚本的 CSP；本环境未能直连复核该响应头，故只作为“上游可能有保护”的线索，不作官方原文。
- **机制与影响**：SVG 以 `image/svg+xml` 顶层打开时，浏览器会执行其中的脚本。若 raw 上游原本靠 CSP 禁止脚本，而 Worker 删除 CSP 后仍以同源 `image/svg+xml` 返回，则任何公开仓库中的 SVG 都可能成为 Worker 源上的存储型 XSS；脚本可读取该源可访问的存储、发起同源 API 请求。与 V-01 组合时可进一步调用被注入 Token 的 API。HTML 反代页同样丢失上游 CSP，但目前没有证据表明 GitHub 对 README 等用户内容存在未转义注入，所以 HTML 部分只算纵深削弱，不单独计一个漏洞。
- **前提条件**：攻击者能控制仓库中的 SVG 并经 Worker 的 raw 路径访问；受害者打开该顶层 SVG；浏览器执行脚本；上游 raw 在删除 CSP 后没有其他阻止脚本的机制（如 `Content-Disposition: attachment`、不同源、独立 CSP）。部署实测是最后一项的缺口。
- **最小建议**：不要无条件删除上游 CSP。至少对 raw 返回的 `image/svg+xml`（以及其他可能被浏览器主动执行的类型）保留上游 CSP，或在 Worker 侧强制 `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; sandbox`（按实际 SVG 渲染需求调整）或改为附件下载；HTML 反代也优先保留上游 CSP 并回归测试页面是否仍可用。不要只依赖 `nosniff`。
- **是否确认**：删除 CSP 是确定代码事实；真实 raw 响应头与浏览器脚本执行未实测。

#### V-04 显式 `http://api.github.com` 保留明文目标，仍注入 Token

- **等级/类别/状态**：Medium / 必须修复 / 代码路径已确认；运行时是否明文发送需实测。
- **证据**：
  - `worker.js:124-129` 只在字符串不以 `http` 开头时补 `https://`；显式 `http://` 原样保留。
  - `worker.js:51` 的模式允许 `https?://api.github.com/...`；`worker.js:415-417` 从原始 URL 还原目标，保留 `http://`。
  - `worker.js:501-505` 仍按主机名判断并注入 Token；`worker.js:810-814` 的 `headersForTarget` 只检查主机名，不检查协议。
  - Cloudflare Fetch API 官方页说明 `fetch()` 用于发起 HTTP 请求，支持 HTTP 请求选项；该页没有“自动把显式 HTTP 升级为 HTTPS”的说明（见 5.1）。
- **机制与影响**：攻击者可构造 `/<worker>/http://api.github.com/...`，若 Workers 运行时按 HTTP 发出请求，部署方 Bearer Token 会先经过明文 HTTP 到达 GitHub；即使 GitHub 返回 301 到 HTTPS，第一跳的请求头已经发出。链路上的在途攻击者可截获 Token。该路径也绕过了 README“Token 只会安全发给 api.github.com”的直觉保证。
- **前提条件**：配置了部署方 Token；调用方显式使用 `http://` 目标；Cloudflare 到 GitHub 的实际 HTTP 路径存在可观察的在途攻击者。运行时是否自动升级未实测。
- **最小建议**：在 Token 注入前强制 `urlObj.protocol === 'https:'`，否则直接 400/403；或者只允许 HTTPS 的 API 目标。不要把“主机名是 api.github.com”当作传输安全的充分条件。
- **是否确认**：代码路径确定；实际明文传输与可利用性需部署验证。

#### V-05 通配 CORS 与宽方法预检

- **等级/类别/状态**：Low / 接受现状 / 已确认设计，非独立漏洞。
- **证据**：`worker.js:85-99` 设置 `Access-Control-Allow-Origin: *`，预检允许 GET/POST/PUT/PATCH/DELETE/HEAD/OPTIONS 及 `Authorization`；`worker.js:329` 对 OPTIONS 直接返回预检；`worker.js:790-806` 对 API/带 `token` 查询的请求反射请求 Origin 并 `Vary: Origin`；`worker.js:501-505` 才是让跨域写请求具备实际权限的根因。
- **机制与影响**：任意网页都能跨域读取代理响应并发起上述方法；但浏览器不会自动附带本站 Cookie（项目也不使用 Cookie 鉴权），调用方自己带的 Token 属于调用方。V-01 成立时，通配 CORS 让恶意网页可借浏览器驱动被注入 Token 的 API；修掉 V-01 后，通配 CORS 只是公开代理的预期行为。Origin 白名单挡不住 `curl`，不能作为安全边界。
- **前提条件**：浏览器跨域场景；实际危害依赖 V-01 或未来出现其他环境凭据。
- **最小建议**：不单独修改。若产品明确只服务自家前端，可再收紧 Origin/方法/请求头；否则保留现状，并把修复集中在 V-01。
- **是否确认**：设计已确认；未发现独立于 V-01 的凭据泄露。

#### V-06 公共代理可被耗尽 Workers/GitHub 额度

- **等级/类别/状态**：Medium（风险）/ 接受现状（附文档与运维说明）/ 机制已确认；实际攻击速率未测。
- **证据**：
  - `worker.js:286-319` 的计数仅在回源路径调用；`worker.js:446-479` 显示 Cache API 命中在限流之前直接返回，命中不消耗本站 30 秒/300 次计数。
  - `worker.js:17-18` 的注释与 `README.md:106` 说明本站限流只统计回源，单 IP 30 秒 300 次。
  - Workers Pricing 官方 Fine Print：进入 Worker 的请求计入限额/账单，Cloudflare 缓存位于 Worker 之后，缓存请求仍产生费用；Cache API 命中仍执行 Worker（5.1）。
  - Workers Free 为 100,000 请求/日，超过后请求失败（Error 1027，UTC 00:00 重置）；Paid 可能按官方定价计费/超量。
  - GitHub 官方：匿名 60 次/小时、PAT 认证 5,000 次/小时（5.3）。
- **机制与影响**：攻击者反复请求已缓存的公开 URL，每次仍进入 Worker、计入 100k/日，却绕过本地限流；可将 Free 计划当日额度打满，造成 Worker 全站不可用。若走未命中路径，单 IP 30 秒可触发 300 次回源，足以在很短时间内消耗共享 PAT 的 5,000/小时 GitHub 额度；分布式或换 IP 更易。Free 超限不会自动转成账单，但服务不可用；Paid 存在费用风险。这是公开代理的可用性/配额风险，不是“匿名请求不进入 Worker”或“缓存命中不计费”的漏洞。
- **前提条件**：Worker 对公众开放；Free 或付费计划；攻击者能持续发请求。实际能否在额度窗口内打满取决于流量与并发。
- **最小建议**：接受代码层近似限流的定位，不为此引入 Durable Objects/KV/全局计数器。文档写明“本地限流只保护回源，不保护 Workers 日请求额度”。公开或团队使用应在入口加 Cloudflare Access；公开匿名服务若挂在自有域名，可评估 Free 的 1 条 WAF Rate Limiting 规则（能力有限，见 V-10）。不要声称现有 30 秒/300 次能防止额度耗尽。
- **是否确认**：代码与官方计数规则确认；实际 DoS 速率、Free 账户计费表现未线上验证。

#### V-07 `cf.cacheTtlByStatus` 可能形成绕过版本/身份/阈值的第二层缓存

- **等级/类别/状态**：High（潜在）/ 建议修复（先验证；可先做低风险隔离）/ **需实测**。
- **证据**：
  - `worker.js:421-425`：`cacheable = !isApiTarget`；API 目标的 `mutableRawTarget` 必为 false，因此 `cacheTtl` 取 `CONFIG.CACHE_TTL = 604800`（7 天），不是 `API_CACHE_TTL = 60`。
  - `worker.js:517-526`：所有目标的回源 `fetch` 都传入 `cf: { cacheEverything: false, cacheTtlByStatus: { "200-299": cacheTtl } }`，包括 `api.github.com`。
  - `worker.js:446-475`、`535-554`：Cache API 层有 `CACHE_VERSION` 键、60 秒 API TTL、32 MB 阈值和调用方 Authorization 检查；回源 fetch 缓存不在这套键/分支里。
  - Cloudflare `Cache using fetch` 官方原文：`cacheTtlByStatus` “does not automatically set cacheEverything: true. If the response ... matches, Cloudflare will cache for the instructed time, and override cache directives sent by the origin.”（5.1）
  - 同一官方页/默认缓存行为：HTML/JSON 默认不缓存；Origin Cache Control 对带 Authorization 的响应有独立条件；这些规则与 `cacheTtlByStatus`、`cacheEverything:false`、workers.dev 的组合没有官方结论。
- **机制与影响**：若某个 200-299 API 响应被 Cloudflare 回源缓存层接纳，可能按 604800 秒保留，绕过 `CACHE_VERSION`、60 秒 TTL、32 MB 阈值和 API 身份隔离；后续匿名/其他 Token 请求可能拿到前一身份的响应。对静态非 API 路径，这一层同样不受 `CACHE_VERSION` 控制，可能导致版本升级后仍读到旧回源缓存。当前只能确认“配置存在且文档规则有这种可能”，不能确认“实际已缓存/已泄露”。
- **前提条件**：响应满足回源缓存资格（类型、响应头、zone/路由、Authorization 等组合）；本项目部署在 Cloudflare 且实际启用该路径。必须用真实响应头验证。
- **最小建议**：对 API 目标不要传正 TTL 的 `cacheTtlByStatus`；可只在非 API 目标设置，或对 API 使用 Fetch API 支持的 `cache: 'no-store'` 绕过 Cloudflare 缓存，再仅靠显式 Cache API 处理允许公开缓存的数据。上线前用 Token A / 匿名 / Token B、`CACHE_VERSION` 变更、>32 MB 对象和 `cf-cache-status`/`age` 做验收；若发现实际跨身份命中，立即升为 P0。
- **是否确认**：需实测；不能按“已确认泄露”表述。

#### V-08 基于 Cache API 的限流非原子、单机房、窗口边界双倍突发、fail-open

- **等级/类别/状态**：Medium（风险）/ 接受现状（附文档修正）/ 代码已确认；实际偏差需负载验证。
- **证据**：`worker.js:286-319` 读取 `caches.default` 计数 → 加一 → `waitUntil(cache.put)`；无原子操作/锁；窗口键为 `rl:<ip>:<floor(now/30)>`；`put` 失败只 `console.warn`；整个函数异常时返回 `null`（放行）；缺少 `cf-connecting-ip` 时使用共享字符串 `unknown`。`worker.js:446-479` 显示只对回源请求调用。
- **机制与影响**：并发 miss 可能同时读到旧值，导致少计；每个 30 秒固定窗口边界可能瞬间出现前后两个窗口各 300 次，形成约双倍突发；计数仅在单机房 Cache API 中，不同机房各自为政；缓存写入失败或异常时 fail-open。它是尽力而为的粗略保护，不是精确/全局限流，不能当作抗滥用边界。
- **前提条件**：并发请求、多机房访问、Cache API 异常或缺少客户端 IP 头。
- **最小建议**：保留当前轻量实现，不引入 Durable Objects/KV；在 README 写明“按 IP、按机房、近似、非原子、固定窗口、异常放行，仅计回源请求”。若未来确实需要严格配额，再单独评估付费/额外基础设施。
- **是否确认**：代码行为确认；实际并发下偏差幅度需压测，未做。

#### V-09 README 把本站限流/浏览器缓存写成 Workers 额度结论

- **等级/类别/状态**：Medium / 文档修正 / 已确认。
- **证据**：`README.md:105` 称首页浏览器缓存后“刷新不再触发 Worker 执行，可直接省每日请求额度”；`README.md:106` 称“命中边缘缓存的请求不计入额度”；`worker.js:26-28` 注释同样表述；`worker.js:446-479` 显示 Cache API 命中仍先进入 Worker，且 `checkRateLimit` 只在命中未返回后执行；Cloudflare Pricing Fine Print 与 Cache API 文档（5.1）。
- **机制与影响**：Cache API 命中仍会执行 Worker、计 1 次 Workers 请求并消耗 CPU，只节省回源/GitHub 请求和本站回源计数。浏览器本地缓存若无需网络请求，确实不产生新的 Worker 调用，但普通刷新通常重新验证，可能仍到 Worker；硬刷新更会绕过浏览器缓存。原文把“浏览器可能不请求”“Cache API 命中仍进 Worker”“本站回源计数”混成同一“额度”结论，会误导容量规划。
- **前提条件**：所有部署；浏览器是否复用缓存取决于请求模式与缓存头。
- **最小建议**：改为分句说明：①首页/大文件可能被浏览器本地缓存复用，只有不发起网络请求时才不增加 Worker 调用；刷新/硬刷新可能重新验证；②Cache API 命中仍计 Workers 请求与 CPU，只省回源和本站 30 秒/300 次计数；③本站计数不是 Cloudflare 额度。同步修正 `worker.js:26`、`17-18` 注释。
- **是否确认**：官方规则与代码路径确认。

#### V-10 README 称原生 Rate Limiting“全局共享、不占 Worker 执行时间”

- **等级/类别/状态**：Medium / 文档修正 / 已确认（官方资料）。
- **证据**：`README.md:106` 建议另配原生 Rate Limiting，并称“在边缘层拦截，不占用 Worker 执行时间，且计数全局共享”。Cloudflare 官方 Rate limiting rules / Request rate calculation（5.2）：免费计划仅 1 条规则，字段受限（底稿记录为 Path / Verified Bot），计数仅 IP，固定 10 秒计数 + 10 秒缓解；计数器不跨机房共享（同一地理位置的机房除外），不支持全网全局计数。`worker.js` 没有配置或绑定任何原生限流规则；是否另配属于部署方操作。
- **机制与影响**：把 WAF Rate Limiting 说成全局共享会高估防护；免费规则固定周期也不是本项目 30 秒/300 次。Workers Rate Limiting binding 是另一机制，同样按机房/近似，不能套 WAF 的免费额度结论。“不占用 Worker 执行时间”未找到官方逐字原文，不应作为设计依据。`workers.dev` 上能否由用户自建 zone 级 WAF 规则，本次资料未证实。
- **前提条件**：部署方想依赖 Cloudflare 原生规则；需自有 zone/域名与对应计划。
- **最小建议**：删去“全局共享”和未经证实的“不占 Worker 执行时间”；改为“若使用自有域名，可在 zone 上另配规则；免费计划仅 1 条、字段与周期受限、按机房近似，不等于本项目限流，也不能保证省下 Workers 请求额度”。若只有 `workers.dev`，先核实能否配置，不写为默认可用能力。
- **是否确认**：官方免费规则与计数范围确认；“不占 Worker 时间”未证实，已改为待核实。

#### V-11 README 暗示命中重写 `Cache-Control` 可避免旧条目滞留

- **等级/类别/状态**：Low / 文档修正 / 已确认。
- **证据**：`README.md:96-97`；`worker.js:461-467` 只修改从 `cache.match` 取出的响应头 `hitHeaders` 再返回；`worker.js:535-554`、`639-642` 在 `cache.put` 时写入原始 TTL；`README.md:95` 说明 `CACHE_VERSION` 换键。
- **机制与影响**：命中时重写 `Cache-Control` 只影响返回给客户端/下游缓存的头，不会缩短 Cache API 条目的剩余 TTL，也不能让旧条目提前失效。调小 `API_CACHE_TTL`/`MUTABLE_REF_TTL` 对已写入条目不会追溯生效；需要换 `CACHE_VERSION` 或等 TTL。当前 README 把“不信任旧 max-age”说得像能防止键被旧值锁住，容易造成错误预期。
- **前提条件**：已有旧配置写入的缓存条目，随后调小 TTL。
- **最小建议**：仅改文档：说明重写的是响应头；要提前失效旧条目，递增 `CACHE_VERSION`（只影响 Cache API 层）或等待 TTL；回源 fetch 缓存另见 V-07。无需改代码。
- **是否确认**：代码与缓存语义确认。

#### V-12 静态缓存分支 `waitUntil(cache.put)` 无 `.catch`，且未删 `Set-Cookie`

- **等级/类别/状态**：Low / 建议修复 / 已确认（静态）。
- **证据**：`worker.js:639-642` 的 `e.waitUntil(cache.put(...))` 没有 `.catch`，是全文件唯一未接错误处理的 `cache.put`（API 分支 `550-553` 有 `.catch`，限流 `310-312` 有 `.catch`）；`worker.js:622-624` 的 `finalHeaders` 直接复制上游头，未删除 `set-cookie`，随后 `633-642` 用该头写缓存并返回客户端；API 分支 `533`、大文件/流式分支 `656`、`660` 都删除了 `set-cookie`。
- **机制与影响**：`cache.put` 可能因响应不可缓存、大小/头不合规等 reject；未接住会产生未处理的 Promise 拒绝，至少污染日志，也可能使 `waitUntil` 任务被标记失败。若上游静态响应带 `Set-Cookie`，当前缓存分支既会把 Cookie 透传给客户端，又可能因 Cache API 不接受带 `Set-Cookie` 的响应而写入失败。GitHub 静态源通常不发此类 Cookie，因此概率低，但修复成本极小。
- **前提条件**：`cache.put` 拒绝或上游静态响应带 `Set-Cookie`。
- **最小建议**：在 `639-642` 追加 `.catch(err => console.warn('Cache API response failed', err))`；在 `622` 复制头后、写缓存/返回前删除 `set-cookie`（保留现有流式分支的删除）。这是小改，不需要重构。
- **是否确认**：静态确认。

#### V-13 签名查询参数被清除的缓存键会延长已签名资源的可读期

- **等级/类别/状态**：Low / 仅观察/接受现状 / 行为已确认；实际利用取决于是否使用签名私有链接。
- **证据**：`worker.js:700-710` 对 `STATIC_HOSTS`、`/releases/download/`、`/archive/`、`/blobs/` 清空 `search` 与 `hash`；`worker.js:446-475` 按该键命中；`README.md:95`、`98` 说明签名参数被清空且这些路径无强刷手段。
- **机制与影响**：若某个带过期时间的签名 URL 经 Worker 成功取回并写入缓存，之后即使签名过期，同一路径仍可在缓存 TTL 内（静态默认 7 天，可变 raw 300 秒）被任何知道路径的人读到。项目定位是公开镜像，签名参数清空可避免缓存键碎片化；没有证据表明存在跨用户内容泄露或实际私有签名链接被这样使用。
- **前提条件**：使用带时限签名、且内容私密的 GitHub 下载链接；路径可被第三方获知。
- **最小建议**：默认不改缓存键；文档明确“签名参数不参与缓存键，过期不等于缓存失效”。只有明确要支持私密签名链接时，才考虑把相关 host/路径排除共享缓存或保留签名参数，并评估键基数与缓存命中率。
- **是否确认**：行为确认；利用条件未证实。

#### V-14 Azure 通配重定向域

- **等级/类别/状态**：Low / 仅观察（明确不改）/ 未证实可利用。
- **证据**：`worker.js:68` 允许 `.blob.core.windows.net`、`.azureedge.net`；`worker.js:282-284` 仅做后缀匹配；`worker.js:833-838` 只在从允许的 GitHub 目标收到重定向后，才跟随到这些域；`worker.js:810-814` 每跳按目标删除 `Authorization`；`worker.js:821` 最多 5 跳。`README.md:74`、`83` 也说明了下载域与 SAS。
- **机制与影响**：理论上允许任何 Azure 租户后缀，但重定向来源必须是允许的 GitHub 主机/模式；没有发现攻击者可控制 GitHub `Location` 指向任意 Azure 的路径，也没有内网/元数据 SSRF 证据。收紧到固定 Azure 主机可能破坏 GitHub 动态分配的下载域，收益不足。
- **前提条件**：需要 GitHub 可信响应本身被攻陷或存在未发现的重定向注入。
- **最小建议**：不改；若未来出现可控制的 GitHub 重定向链，再按实际下载域做白名单。
- **是否确认**：代码路径确认；未证实可利用。

#### V-15 资源/性能上限观察

- **等级/类别/状态**：Info / 仅观察 / 未发现确定超限；需实测。
- **证据**：`worker.js:175-219` 的 Range 切片使用 `getReader()` + `subarray()` 流式丢弃前缀，不是整段 `arrayBuffer()`；`worker.js:577` 的 `response.text()` 仅用于 artifact 403/404 的小错误体；`worker.js:517-526` 的深层请求约 6 次 fetch + 4 次 Cache API 操作；`worker.js:631-642` 对 ≤32 MB 响应 `tee()` 并 `waitUntil(cache.put)`。Cloudflare Free：10 ms CPU/调用、128 MB 内存、50 subrequests/调用、6 个同时出站连接（底稿 5.1）。
- **机制与影响**：静态计数远低于 50 subrequest；Range 不把 64 MB 整体载入内存。但 32 MB `tee()` 的并发内存、写缓存支路背压、`waitUntil` 30 秒上限、64 MB Range 读取前缀的 CPU/I/O、首页 HTML 拼装在 Free 10 ms CPU 下的余量，均不能仅凭静态分析排除。没有证据支持立即调小阈值或改流式方案。
- **前提条件**：大文件并发、慢客户端、高延迟缓存写入、Free 计划 CPU 限制。
- **最小建议**：不改阈值；按 t2 的实测清单在真实 Worker 上测峰值内存、CPU 时间、缓存写入耗时与并发。若实测超限再针对性优化。
- **是否确认**：静态未见确定超限；性能需实测。

#### V-16 私有 Release 附件下载说明可能未兑现（本次新增）

- **等级/类别/状态**：Medium（文档/功能）/ 文档修正（或补齐功能）/ 本次新增；静态证据强，待部署实测。
- **证据**：`README.md:24` 称“如需用本代理下载私有仓库的 Release 附件，再加 `Contents: Read-only`”；`README.md:43` 的 Release 列表附件链接由前端生成；`worker.js:1031-1052` 使用 `asset.browser_download_url` 并交给 `proxyUrl`；`worker.js:501-508` 只对 `api.github.com` 注入部署方 Token，非 API 目标删除 `Authorization`；`worker.js:810-814` 重定向时也只对 `api.github.com` 保留 Token。`README.md:72`、`103` 也明确非 API 目标不带 Token。
- **机制与影响**：经认证的 Release API 返回的 `browser_download_url` 通常指向 `github.com/<owner>/<repo>/releases/download/...`。列表 UI 走代理访问该 `github.com` 地址时，Worker 不会附带部署方 Token，调用方自带的 `Authorization` 也会被删除；私有仓库的附件下载因此很可能返回 404/需登录。项目实际支持的是：用 Token 读 Release 列表元数据（V-02 的泄露路径），以及按 V-01 的通用 API 能力手动走 `/repos/.../releases/assets/{id}`（如果设置 `Accept: application/octet-stream`）；README 并没有给出后者路径，却让用户为附件下载增加 `Contents: Read-only`。
- **前提条件**：私有仓库、部署方 Token 可读该仓库、Release 有附件；部署后按 README 的 UI 流程点击附件。
- **最小建议**：先在部署环境实测私有 Release 附件链接；若如静态分析所示失败，最小改动是修正 README（说明私有附件不通过该 UI 路径下载，移除 `Contents: Read-only` 的误导），不要为了补齐它扩大 Token 注入面。若确实要支持，另设计只针对 Release asset API 的只读白名单（并确保不落入 V-01/V-02）。
- **是否确认**：新增发现；静态路径确认，实际 GitHub 私有附件行为需部署实测。

### 2.3 原发现映射与正面确认

| 原编号 | 处置 | 说明 |
| --- | --- | --- |
| RQ-01、RQ-07 | 合并为 V-09 | 都是 README 把浏览器缓存/Cache API 命中/本站限流与 Workers 请求额度混写。 |
| RQ-02 | → V-10 | 原生 WAF 免费规则按机房、字段受限；“不占 Worker 时间”无原文。 |
| RQ-03、SA-07 | 合并为 V-07 | 同一根因：API 目标也被设置 604800 秒回源 TTL；不是两个独立漏洞。 |
| RQ-04 | → V-08 | 限流近似性属合理取舍，保留代码，补文档。 |
| RQ-05 | 并入 V-02 | L94 的“只有部署方 Token 结果才缓存”既与代码不符，也被私有库泄露放大。 |
| RQ-06、SA-09 | 合并为 V-12 | 同一处静态缓存分支：缺 `.catch`、未删 `Set-Cookie`。 |
| RQ-08 | → V-11 | 响应头重写不改变缓存条目 TTL，属文档表述问题。 |
| RQ-09 | → V-15 | 资源未发现确定超限，列实测项，不改阈值。 |
| RQ-10 | 正面/无需修改 | Cache API 键版本、静态/API 键差异、只缓存 GET/200/206、Range 流式、重定向剥离 Auth 等已确认合理。 |
| SA-01 | → V-01 | 保留 Critical。 |
| SA-02 | → V-02 | 保留 High。 |
| SA-03、SA-11 | 合并为 V-03 | 根因都是无条件删上游 CSP；raw SVG 风险高，HTML 仅纵深，避免重复计数。 |
| SA-04 | → V-04 | 保留 Medium，最小修复是强制 HTTPS。 |
| SA-05 | → V-05 | 从 Medium 降为 Low，接受现状，不单列修复。 |
| SA-06 | → V-06 | 保留为公开部署风险，不当作代码计费漏洞，不引入重型架构。 |
| SA-08 | → V-13 | 行为确认，利用条件未证实，默认不改。 |
| SA-10 | → V-14 | 未证实可利用，明确不改。 |
| SA-12 | 正面/无需修改 | 生产错误不泄栈、错误日志不含 Token、`x-oauth-scopes` 等元数据头不单独处理。 |
| POS-01..POS-12 | 正面/无需修改 | 调用方 Auth 优先、重定向逐跳剥 Auth、Cookie 删除、无任意 SSRF、API 缓存仅 GET/无调用方 Auth、DOM sink 安全、`nosniff`/Referrer/XFO、owner/repo 编码等均保留。 |

---

## 3. 必要性审查与裁剪

### 3.1 逐项必要性

| ID | 是否修复具体问题 | 成本/收益 | 更简单做法 | 结论 |
| --- | --- | --- | --- | --- |
| V-01 | 是：任意 API 越权使用部署方 Token | 成本低；收益极高，阻止私有数据/写操作 | 正向路径+方法白名单，比引入 OAuth/用户体系简单 | **P0，必须** |
| V-02 | 是：私有 Release 元数据匿名泄露 | 关闭共享缓存成本极低；损失公开库缓存收益，可后补 | 有部署 Token 时直接禁用 API 缓存，比判断仓库公开性简单 | **P0，必须** |
| V-03 | 是：raw SVG 同源脚本风险；HTML 纵深 | 保留/补 CSP 成本低；收益高 | 对 raw 可执行类型保留上游 CSP 或加 `sandbox`，不必重写 HTML | **P0，必须** |
| V-04 | 是：明文 HTTP 可能泄露 Token | 一行协议校验；成本极低 | 在注入前强制 `https:`，比全链路自定义传输简单 | **P0，必须** |
| V-05 | 否：无独立凭据可滥用 | 白名单只防浏览器跨域，不防脚本；收益有限 | 不单改；修 V-01 即可 | **接受现状** |
| V-06 | 部分是：公开代理固有权额耗尽风险，非代码 bug | 重型全局限流成本高，不符合单文件免费定位 | 文档说明 + Access/自有域 WAF，按部署需求选择 | **接受风险/文档与运维** |
| V-07 | 潜在是：可能绕过身份/版本/TTL | 对 API 去掉正 TTL 成本低；需实测避免误判 | 先仅对 API 禁用回源正 TTL，再按实测决定静态路径 | **P1，先隔离并验证** |
| V-08 | 是风险，但精确限流不是项目承诺 | DO/KV 成本与架构变化大，收益不匹配 | 保留代码，文档写明近似与 fail-open | **接受现状/文档** |
| V-09 | 是：额度说明错误，影响容量判断 | 只改文字，成本极低 | 分句改写 105-106 与注释，不需要改行为 | **P1 文档** |
| V-10 | 是：原生限流能力表述错误 | 只改文字，成本极低 | 删除“全局/不占时间”，补充免费限制 | **P1 文档** |
| V-11 | 是：缓存失效说明误导 | 只改文字 | 说明重写仅影响响应头，换版本才能提前失效 | **P2 文档** |
| V-12 | 是：未处理拒绝 + Cookie 透传 | 两行小改，成本极低 | 加 `.catch` 和 `delete('set-cookie')` | **P1 小修** |
| V-13 | 条件性：只有私密签名链接才成问题 | 保留签名参数会增键；默认无证据需改 | 文档披露；有需求再排除路径 | **P2 观察** |
| V-14 | 未证实可利用 | 收紧白名单可能破坏动态下载域，负收益 | 不改 | **明确不改** |
| V-15 | 未发现确定超限 | 调阈值/重写流式没有数据依据，可能损害性能 | 先实测再决定 | **P2 观察** |
| V-16 | 是：README 承诺的私有附件流程缺 Token | 修正文档成本低；补功能需新白名单，成本高 | 先实测，若失败改文档，不扩大 Token 注入 | **P1 核实/文档** |

### 3.2 被驳回、降级或合并的建议

- **SA-05 通配 CORS（Medium → Low，接受现状）**：没有 Cookie/环境凭据，通配 CORS 本身不构成越权；它只是 V-01 的浏览器放大面。Origin 白名单可被 `curl` 绕过，不应作为安全修复。只有产品明确要限制前端来源时才考虑，且不列为 P0/P1。
- **SA-06 作为代码缺陷（保留风险，不升 P0）**：Free 计划额度打满的后果是可用性而非自动计费；任何公开代理都面临同样问题。本地加计数或改 DO 都不能解决分布式/缓存命中洪水，且会破坏单文件免费定位。保留为风险说明与部署建议。
- **RQ-04 严格全局限流（驳回）**：Cache API 读改写不原子是已知取舍；改 Durable Objects/KV 会增加依赖、成本、延迟和部署复杂度，超出本项目“免费单文件代理”的定位。只在文档写清近似性。
- **SA-11 单独修复（合并）**：HTML 反代删 CSP 与 raw SVG 同根因；没有独立 HTML XSS 证据。随 V-03 一并保留/补 CSP 即可，不单列漏洞或单独改 HTML 重写器。
- **SA-10 收窄 Azure 白名单（驳回）**：未发现可控重定向链，且 GitHub 下载域可能动态变化；现在收窄风险大于收益。
- **SA-08 立即改缓存键（驳回/观察）**：签名参数被清空是项目公开缓存设计的一部分；没有证据表明私密签名链接被使用。改成保留 query 会增加缓存键基数、降低命中率。先文档披露。
- **RQ-08 改代码让旧条目立即缩短 TTL（驳回）**：Cache API 不支持对已写入条目原地改 TTL；重写返回头是合理实现。改文档即可，提前失效用 `CACHE_VERSION`。
- **RQ-09 调整 32 MB/64 MB 阈值或 Range 实现（驳回）**：静态分析未见确定超限，且代码已采用流式读取；没有线上测量就调阈值属于猜测性优化。
- **“workers.dev 不可用 Cache API”（不采纳）**：当前官方 Cache API 页面已无该限制，旧说法不应作为修改理由；但也没有本项目的部署实测，所以只写“当前文档允许，实测待做”，不反过来说“已实测可用”。
- **“原生 Rate Limiting 不占 Worker 执行时间”（改为待核实并删除）**：官方页面没有逐字保证；不要把它当设计依据或 README 事实。
- **“CORS 白名单/删 `x-oauth-scopes`/502 改文案”等泛化或低价值项（驳回）**：没有具体可利用路径或收益不足；`x-oauth-scopes` 只是权限元数据，生产错误已不泄栈，502 仅非生产模式返回 `err.message`。

### 3.3 明确不改

- 不引入 Durable Objects、KV、外部数据库或独立限流服务；保持单文件 Worker、Free 可部署。
- 不启用新的 Workers Caching 来“省每日请求额度”：其命中仍计请求，且需显式 `cache.enabled: true`，会新增配置与鉴权语义复杂度。
- 不改 32 MB 缓存阈值、64 MB Range 上限、Range 流式算法，除非实测发现超限。
- 不把 CORS Origin 白名单当安全边界；不收紧 Azure 后缀；不重写 GitHub HTML、不注入通用 HTML 消毒器。
- 不新增全局强一致限流、管理后台、强制全站鉴权；这些会改变公开代理定位，应作为另一个产品决策。
- 不做纯风格/结构重构（拆分 2500 行单文件、改 CSS/首页、换框架、加依赖）；本次审计只保留与具体风险/文档正确性相关的修改。

---

## 4. 可优化点清单（不是已确认缺陷）

> 以下各项都有具体代码/官方文档依据，目标是可衡量的额度、可靠性、性能或可维护性收益；不把猜测、风格偏好或会改变项目定位的大改造列入。它们不替代 P0 安全修复。

### O-01 修复 V-02 后，为公开仓库保留 Release 列表缓存

- **现状**：`worker.js:431-432` 对匿名 GET Release 列表一律允许缓存；`535-554` 用部署方 Token 回源后写入共享缓存，导致 V-02。最安全的修复是“有部署 Token 就完全不缓存 API”，但这会连公开仓库的 60 秒缓存收益一起丢掉。
- **优化做法**：只有在确认仓库/响应为公开数据时才写共享缓存。可选方案：缓存 miss 时先做一次匿名可见性检查（不把私有响应写入），或部署方维护公开仓库白名单；私有仓库一律不缓存。必须保留“调用方带 Authorization 不读不写”和“Token 响应不直接共享”的边界。
- **预期收益**：公开 Release 列表仍可在 60 秒内复用 Cache API，减少 GitHub API 请求（同一 URL 每秒 1 次时，理想情况下约 59/60 的请求被缓存吸收）并降低首字节延迟；不牺牲私有库安全。
- **成本/风险**：每次 miss 多一次 GitHub 探测或需要维护白名单；公开性判断可能过期/受仓库改名影响；若实现不当会重新引入跨身份缓存。需要额外测试。
- **是否现在做**：**否**。先按 V-02 用最简单方式禁用 Token 响应共享缓存；待安全修复稳定后，再把 O-01 当作可选性能优化评估。

### O-02 API 缓存统一到单层：去掉 API 目标的正回源 TTL

- **现状**：`worker.js:517-526` 对所有目标设置 `cacheTtlByStatus`，API 目标实际拿到 604800 秒；同时 `worker.js:535-554` 又用 Cache API 给 Release 列表 60 秒。两层策略、两套失效规则，是 V-07 的根源之一。
- **优化做法**：对 `api.github.com` 不再传正 TTL 的 `cacheTtlByStatus`；如需禁止回源层缓存，使用 Fetch API 支持的 `cache: 'no-store'`，或只让显式 Cache API 管理允许公开缓存的响应。非 API 静态路径是否保留回源缓存，待实测后决定。
- **预期收益**：API 缓存行为只由代码中的 Cache API 分支控制；`CACHE_VERSION`、60 秒 TTL、32 MB 阈值和 Authorization 隔离变得可预测，排障和审计成本降低，消除 V-07 的大部分不确定性。
- **成本/风险**：若回源层此前确实缓存了 API，改动后未命中 Cache API 的 API 请求会更多直达 GitHub，GitHub 额度消耗可能上升；需通过 `x-cache-status`、`cf-cache-status` 与 GitHub 额度头测量。静态路径保留 `cacheTtlByStatus` 时仍有第二层，不要声称 `CACHE_VERSION` 能清它。
- **是否现在做**：**是（仅 API 目标）**，作为 V-07 的低风险隔离措施；静态路径等实测后再评估。

### O-03 启用 Workers Logs 观察现有失败分支，而不是增加请求日志噪音

- **现状**：`worker.js:312`（限流计数写失败）、`316`（限流 fail-open）、`553`（API 缓存写失败）、`646`（tee 失败）、`120`/`673`（错误）已有 `console.warn/error`；但若部署未开启 Workers Logs，这些信号不可见，也无法量化缓存写入失败或限流放行次数。
- **优化做法**：在 Cloudflare 控制台为该 Worker 开启 Workers Logs（免费 0.5 GB/天、7 天保留、单条 256 KB，00:00 UTC 恢复；Paid 口径不同，见 5.2），先只收集现有错误/警告并做筛选；如需统计 429、403、429 上游、缓存命中率，再增加低基数、采样的结构化日志。不要记录 `Authorization`、Token、完整签名 query 或敏感响应体。
- **预期收益**：能回答“缓存写失败多少次”“限流是否经常 fail-open”“GitHub 403/429 是否集中”等可量化问题，缩短定位时间；先利用已有日志，代码改动可为零。
- **成本/风险**：消耗 Workers Logs Free 每日 0.5 GB 配额；日志保留 7 天，不是长期指标系统；记录请求信息有隐私/密钥风险；高流量下采样与脱敏要设计。
- **是否现在做**：**可选，建议公开部署时开启现有错误日志**；不要求为了审计先加大量日志代码。

### O-04 为缓存命中增加 `If-Modified-Since` 条件响应

- **现状**：`worker.js:453-458` 只比较客户端 `If-None-Match` 与缓存条目的 `ETag`，匹配才返回 304；客户端若只带 `If-Modified-Since`，会收到完整响应体。
- **优化做法**：缓存条目有 `Last-Modified` 时解析并比较 `If-Modified-Since`；无效日期忽略；`If-None-Match` 优先于日期验证。保持现有 304 头/安全头行为。
- **预期收益**：对仅使用日期验证器的客户端，把完整响应体降为 304，节省带宽和传输时间；对大文件/Range 场景的收益可用命中日志衡量。
- **成本/风险**：需处理日期解析、时区、未来日期和弱验证器；现代浏览器通常同时支持 ETag，实际收益可能有限；误判可能导致客户端拿不到更新内容，需测试。
- **是否现在做**：**否（P2 可选）**。优先级低于安全修复与文档修正，除非日志显示存在大量仅 IMS 的客户端。

### O-05 公开/团队部署把入口防护放在 Access 或自有域 WAF

- **现状**：`worker.js:286-319` 的本站限流只在回源前生效，命中缓存不计数、单机房、非原子；`worker.js:446-479` 还表明缓存命中洪水直接消耗 Workers 100k/日。`README.md:106` 的“全局 WAF”表述不准确（V-10）。
- **优化做法**：团队/私有使用优先 Cloudflare Access 做身份校验；公开匿名服务如使用自有域名，再评估 Free 的 1 条 WAF Rate Limiting 规则（固定 10 秒计数/10 秒缓解、仅 IP、按机房）。`workers.dev` 能否配置 zone 级规则需先核实。不要把 Access 强加给公开镜像，否则改变定位。
- **预期收益**：在入口拦截明显的自动化滥用，减少进入 Worker 的请求与 GitHub 回源；对团队场景 Access 还能把 V-01/V-02 的匿名暴露面收窄到已认证用户。效果应以 Workers 请求量、429/1027 次数、GitHub 额度消耗衡量。
- **成本/风险**：Access 需要身份配置、会改变公开访问方式；Free WAF 仅 1 条规则、按机房、不是全局，不能保证拦截分布式攻击；自有域名才有 zone 级配置前提。不是代码修复，不能替代 V-01/V-02。
- **是否现在做**：**条件性建议**。公开高流量或团队使用建议先做 Access/入口评估；个人低流量公开演示可先只修代码与文档。

---

## 5. 官方引用核验

### 5.1 核心结论逐条核对

| 结论 | 核验结果 | 证据/原文要点 | 仍缺什么 |
| --- | --- | --- | --- |
| Cache API 命中仍计 Workers 请求 | **确认** | Workers Pricing Fine Print：“Only requests that hit a Worker will count against your limits and your bill. Since Cloudflare Workers runs before the Cloudflare cache, the caching of a request still incurs costs.” Cache API 文档：Cache API 是 Worker 内编程缓存；Limitations 页说明每次请求仍执行 Worker，新 Workers Caching 才是前置缓存且命中不执行 Worker。 | 无需补证；但不要把“仍计请求”误解为“仍计回源”或“仍耗 CPU 的全部场景”；Cache API 命中仍执行 Worker，通常也计 CPU。 |
| 新 Workers Caching 命中免 CPU、仍计请求 | **确认** | Pricing 脚注与示例：缓存命中计请求、不耗 CPU；需显式 `cache.enabled: true`（底稿）。 | 本项目未启用该机制；不要把它当成 Cache API。 |
| 浏览器本地缓存复用不计 Worker 请求 | **机制推理，非官方逐字** | 若浏览器直接复用本地缓存而不发网络请求，请求不会进入 Worker；官方只说明缓存请求仍计费、浏览器缓存与边缘缓存独立。 | 刷新/硬刷新是否复用取决于浏览器与缓存头，需 DevTools 实测；README 不应写成“刷新必省额度”。 |
| `workers.dev` 不可用 Cache API | **旧说法已过时，不采纳** | 当前官方 Cache API 页面已无该限制；t1 还记录了 `cloudflare/cloudflare-docs` commit `935b0366`（2025-03-05）“Remove workers.dev Cache API restriction”。 | 当前文档允许 ≠ 本项目已实测可用；部署前用 `caches.default.put/match` 做最小验证，不能在 README 写“不可用”或“已验证可用”。 |
| 免费原生 WAF Rate Limiting 1 条规则、10 秒/10 秒、按 IP | **确认（免费计划）** | 官方 Rate limiting rules：Free 仅 1 条规则，可用字段受限（底稿记录 Path/Verified Bot），计数仅 IP，固定 10 秒计数/10 秒缓解；Cache exclusion 在 Free 不可用。 | 具体可用字段随官方更新，若写文档请用“以控制台/官方当前页为准”；不要把 Paid 的多规则/自定义计数套到 Free。 |
| 原生 Rate Limiting 计数全局共享 | **错误** | Request rate calculation：“Counters are not shared across data centers, with the exception of data centers associated with the same geographical location.” “Cloudflare does not support global rate limiting counters across the entire network.” 每条规则带 `cf.colo.id`。 | 同地理组例外、按机房独立；本项目若用 Workers Rate Limiting binding 也应按其独立文档，不可套 WAF。 |
| 原生 Rate Limiting “不占 Worker 执行时间” | **无官方逐字，改为待核实** | 官方免费规则文档确认在边缘匹配/处置，但本次未找到“不占用 Worker 执行时间”的逐字原文。 | 不要作为设计承诺；若需写，只能写“规则在边缘层处理”并注明实际执行顺序/是否省 CPU 未验证。 |
| `workers.dev` 可自行配置 WAF 规则 | **待核实** | WAF Rate Limiting 规则是 zone 级；`workers.dev` 是平台分配域名，能否由用户自建 zone 规则未在本次官方资料中证实。 | 需要实际账户/控制台验证；README 不能把它写成默认步骤。 |
| `cf.cacheTtlByStatus` 是第二层缓存路径 | **官方规则支持可能，组合效果需实测** | `Cache using fetch`：“does not automatically set cacheEverything: true. If the response ... matches, Cloudflare will cache for the instructed time, and override cache directives sent by the origin.” `cacheEverything:false` 不等于关闭普通缓存。 | 官方未给“JSON API + Authorization + `cacheEverything:false` + `cacheTtlByStatus` + workers.dev”的组合结论；必须看真实 `cf-cache-status`/`age`、不同身份响应。 |
| API 目标实际使用 7 天 TTL | **代码确认，是否落缓存待实测** | `worker.js:421-425` 使 API 的 `cacheTtl` 为 `CACHE_TTL=604800`；`524` 将它传给 `cacheTtlByStatus`。 | 仅说明传给运行时的值；是否被接纳取决于缓存资格。 |
| Fetch API 会自动把 HTTP 升级为 HTTPS | **无官方依据** | Fetch API 页面说 `fetch()` 是异步 HTTP 请求接口，未称自动升级；代码保留显式 `http://`。 | 需在部署 Worker 实测；在证实前按“可能明文”处理。 |
| `cache.put` 支持 SWR/stale-if-error 或自动忽略 Authorization | **不适用/需手动隔离** | Cache API 文档：只缓存显式 `put()` 的内容，命中仍执行 Worker；请求身份隔离由代码判断。`Cache-Control: private` 不自动阻止 `cache.put`。 | 项目手动检查调用方 Authorization，但没检查部署方 Token/私有仓库，见 V-02。 |

### 5.2 免费版 vs 付费版是否混用

| 项目 | Workers Free（本次审计口径） | Paid/其他计划（不要混用） | 本报告使用边界 |
| --- | --- | --- | --- |
| 请求 | 100,000/日/账户，UTC 00:00 重置，超限失败（底稿 Error 1027） | Paid 有不同包含量/超额计费；不要用 Paid 账单数字解释 Free 硬上限 | V-06 明确 Free 是可用性风险；Paid 仅提示可能有费用，不混写额度。 |
| CPU | 10 ms/次调用 | Paid 不同；新 Workers Caching 命中不耗 CPU，Cache API 命中仍执行 Worker | V-09/V-15 只用 Free 10 ms 口径。 |
| 内存/子请求 | 128 MB/isolate；50 subrequests/调用；6 个同时在途出站连接 | Paid 上限不同 | V-15 只用 Free 数字做静态对照，未声称实测。 |
| 新 Workers Caching | 可用但需显式启用；命中仍计请求、不执行 Worker、不耗 CPU | 不应把“命中免 CPU”说成 Cache API；Paid 也不免请求计数 | 本项目使用 `caches.default`，不把新机制能力算到 Cache API 头上。 |
| WAF Rate Limiting | 1 条规则；字段受限（Path/Verified Bot）；仅 IP 计数；固定 10 秒计数 + 10 秒缓解；按机房（同地理组除外）；Cache exclusion 不可用 | Paid 更多规则/字段/周期；不要引用 Paid 能力证明 Free 可行 | V-10 只引用 Free 限制；“不占 Worker 时间”无逐字，不引用为事实。 |
| Workers Logs | 0.5 GB/天，UTC 00:00 恢复；7 天保留；单条 256 KB | Paid 50 GB/账户/账期，另有 5 TB/日硬上限；不要写成 Free 额度 | O-03 只建议在 Free 0.5 GB/天范围内使用现有日志；不把 Paid 50 GB 当 Free。 |
| Cache API 可用性 | 当前官方文档未写仅 Paid；`workers.dev` 旧限制已移除 | 自定义缓存键 `cf.cacheKey` 属 Enterprise 能力；本项目用的是自定义合成 Request 键，不是 `cf.cacheKey` | 不因“免费版不能用 Cache API”而改代码；实际 `workers.dev` 行为仍待实测。 |
| GitHub 额度 | 不是 Cloudflare 额度：匿名 60/h、PAT 5,000/h（GitHub 官方口径） | GitHub Enterprise/App/Actions 内置 Token 口径不同 | README 的 60/5000 只作为 GitHub 额度；不写成 Cloudflare 额度。 |

### 5.3 官方引用清单（均访问于 2026-12-19）

| 来源 | URL | 用于核验的要点 |
| --- | --- | --- |
| Cloudflare Workers Pricing | <https://developers.cloudflare.com/workers/platform/pricing/> | Free 100k/日；Fine Print：进入 Worker 的请求计费/限额；新 Workers Caching 命中计请求、不耗 CPU；缓存请求仍计费。 |
| Cloudflare Workers Limits | <https://developers.cloudflare.com/workers/platform/limits/> | Free 10 ms CPU、128 MB 内存、50 subrequests、6 个同时在途出站连接；脚本/变量等其他限制。 |
| Cloudflare Cache API | <https://developers.cloudflare.com/workers/runtime-apis/cache/> | Cache API 是 Worker 内显式编程缓存；与 Workers Caching 独立；数据不自动复制到其他机房；自定义域/workers.dev 当前限制说明。 |
| Cloudflare Workers Caching — Limitations | <https://developers.cloudflare.com/workers/cache/limitations/> | 新 Workers Caching 命中不执行 Worker；Cache API 每次仍执行 Worker；不能把新缓存行为套到 Cache API。 |
| Cloudflare Cache using fetch | <https://developers.cloudflare.com/workers/examples/cache-using-fetch/> | `cacheTtlByStatus` 覆盖源站缓存指令，但不自动设置 `cacheEverything:true`；`cacheEverything:false` 不是关闭缓存。 |
| Cloudflare Fetch API | <https://developers.cloudflare.com/workers/runtime-apis/fetch/> | `fetch()` 支持 HTTP 请求；`cache: 'no-store'` 对非 Cloudflare 源绕过 Cloudflare 缓存；未称自动升级 HTTPS。 |
| Cloudflare WAF Rate limiting rules | <https://developers.cloudflare.com/waf/rate-limiting-rules/> | 免费规则数量/字段/固定周期；WAF 规则与 Workers Rate Limiting binding 的区别。 |
| Cloudflare Request rate calculation | <https://developers.cloudflare.com/waf/rate-limiting-rules/request-rate/> | 计数器按机房独立，同地理组例外；不支持全网全局计数；每条规则带 `cf.colo.id`。 |
| Cloudflare Workers Logs | <https://developers.cloudflare.com/workers/observability/logs/workers-logs/> | Free 0.5 GB/天、7 天保留、256 KB/条；用于 O-03。 |
| GitHub REST API rate limits | <https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api> | 匿名 60/h 按来源 IP；PAT 5,000/h；primary 超限 403/429 且 `x-ratelimit-remaining: 0`；reset 为 UTC epoch 秒；secondary 可能不同。 |
| GitHub Managing personal access tokens | <https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens> | Classic/Fine-grained Token 范围与权限概念；用于 V-01/V-16 的权限边界。 |

**引用纪律**：

- 官方原文与机制推理已分列：Pricing Fine Print、Cache API/Limitations、WAF Request rate calculation 是原文依据；“浏览器不发请求就不计 Worker”是机制推理；“raw 上游 CSP 可被删除后执行脚本”依赖第三方响应头证据；“HTTP 可能明文”“`cacheTtlByStatus` 可能落缓存”是代码/文档支持的待实测推断。
- 不使用 Paid 的 Workers Logs 50 GB/账期、WAF 多规则、自定义缓存键 Enterprise 能力来论证 Free 行为。
- 不把 Cloudflare 的 100k/日与 GitHub 的 60/5,000/h 写成同一额度。
- `workers.dev` 的 Cache API 旧限制不再作为结论；当前文档无限制，但实际部署未测。
- 第三方 raw CSP 资料不是 Cloudflare/GitHub 官方原文；本报告未将其冒充官方，V-03 仍以代码删 CSP 为主要证据。

### 5.4 仍需补齐的证据缺口

1. 部署 Worker（Free 或测试账户）访问 raw SVG，记录原始/经代理响应头，验证 CSP 是否被删除及浏览器是否执行脚本。
2. 配置真实测试 Token，分别验证匿名、Token A、Token B 对 `/api.github.com/repos/.../releases` 的 `x-cache-status`、`cf-cache-status`、`age`、响应体；验证 `CACHE_VERSION` 变更后回源缓存是否仍命中。
3. 用显式 `http://api.github.com/...` 验证 Worker 是否发出明文请求/是否升级 HTTPS；不要用真实生产 Token，使用测试 Token 并观察跳转。
4. 验证 `workers.dev` 上 `caches.default.put/match` 是否正常、Free WAF 是否可配置、Workers Logs 是否开启及用量。
5. 验证私有仓库 Release 附件 UI 链接是否如 V-16 静态分析所示返回 404；验证私有 Release 元数据匿名缓存复现。
6. 并发/多机房限流偏差、32 MB `tee()` 并发内存、64 MB Range CPU、`waitUntil` 30 秒、首页 10 ms CPU 余量。
7. 官方页面动态变化：上述 URL 与页面日期为 2026-12-19；后续部署前重新核对 WAF Free 字段、Workers Logs 配额与 Cache API 页面。

---

## 6. README 不一致项最终判定

> 判定标签：**实现 bug** / **文档过时** / **说法误导** / **正确**。有前提或只部分正确时在括号中限定。

| README 行号 | 原说法（摘要） | 最终判定 | 依据/最小修正 |
| --- | --- | --- | --- |
| 18、34、101 | 匿名 60/h、配置 Token 5,000/h；访客共用 Cloudflare 出口 IP | **正确**（GitHub 额度）；“共用同一出口 IP”**待核实** | GitHub 官方确认 60/5,000 与按来源 IP；Cloudflare 出口 IP 是否所有访客同一个未证实。改为“匿名额度按来源 IP；Cloudflare 出口 IP 可能被多人共享，具体地址/规模以实际出口为准”。 |
| 21 | Classic `repo` 包含 Actions 读权限 | **正确**（scope 事实），但风险被低估 | `repo` 范围远大于只读 Actions；V-01 下会放大写权限。建议优先 Fine-grained 最小权限，并注明 `repo` 的广范围风险。 |
| 24 | 私有 Release 附件需 `Contents: Read-only`，本代理可下载 | **实现 bug / 文档超前（待实测）** | 见 V-16：UI 用 `browser_download_url`，非 API 目标不带部署 Token。先实测，失败则改文档；若保留功能需单独安全白名单。 |
| 34、36 | 部署 Token 后额度提升到 5,000/h；头只发 api.github.com，不会泄漏给 CDN/其他目标 | **说法误导**（额度正确，安全承诺过强） | 5,000/h 是 GitHub PAT 额度，不是 Cloudflare；主机域限制在重定向中成立，但任意 API 路径可被借 Token（V-01），显式 HTTP 还可能明文（V-04）。“不会泄漏”改为“仅向 api.github.com 目标注入；使用 HTTPS 且需配合端点白名单”。 |
| 43、72、103 | Release 列表/附件链接、Token 使用顺序、非 API 剥离 Authorization | **正确**（机制），但 V-01/V-02 风险需同步说明 | 调用方 Auth 优先、重定向逐跳剥 Auth 已确认；但“匿名回退部署方 Token”的任意路径问题必须修。 |
| 76 | 私有 artifact 对所有知道 Worker 域名者开放 | **正确**（风险披露） | 继续保留，并补充 V-01 使影响不止 artifact、V-02 使私有 Release 元数据也可匿名读。 |
| 81-83 | artifact 不缓存、32 MB 只作用静态路径、Azure 跳转不带 Auth | **正确** | 代码 `apiCacheable` 仅 Release 列表、artifact 在 API 分支返回、32 MB 分支仅非 API、每跳剥 Auth 均确认。 |
| 87 | `/tree/`/裸仓库 HTML 原样反代；静态路径可能缓存 7 天 | **正确**（缓存行为），但 CSP 风险见 V-03 | 代码匹配/缓存行为确认；保留上游 CSP 或补安全策略。 |
| 92 | API 默认不写边缘缓存，直接回源并 `no-store` | **正确（仅 Cache API 层）/待实测（回源层）** | 代码不 `cache.put` API 默认响应，但 `cacheTtlByStatus` 可能让回源层缓存（V-07）。若实测命中，L92 的“不写边缘缓存”应改为“不写 Cache API；回源层需禁用”。 |
| 93 | Release 列表 60 秒边缘短缓存，其余 API `BYPASS-API` | **正确（Cache API 层）/待实测（回源层）** | Cache API TTL 60 确认；回源层 TTL 实际为 604800（V-07），需实测并修正“唯一例外”的表述。 |
| 94 | 只有用部署方 Token 取到的结果才会被缓存 | **说法误导** | 无部署 Token 时匿名结果也会被缓存；有部署 Token 时私有结果也可被匿名读（V-02）。改为“匿名 GET Release 列表可写共享缓存；部署 Token 的私有响应不得共享”。 |
| 95 | `CACHE_VERSION` 递增后全网旧键立即不命中，不用等自然过期 | **正确**（仅 Cache API 层） | 新请求不再用旧键；旧条目不会删除，按 TTL 自然过期；不影响回源 fetch 缓存、浏览器缓存。补上范围即可。 |
| 96 | 命中重写 API `Cache-Control`，否则旧 `max-age` 会让键在边缘滞留很久 | **说法误导** | 重写只影响返回给客户端的头，不改变 Cache API 条目 TTL（V-11）。改为“命中时返回当前配置的响应头；旧条目需换 `CACHE_VERSION` 或等 TTL”。 |
| 97 | 可变 raw 的 `cacheTtlByStatus` 与响应头均 300 秒，命中重写不信任旧值 | **正确**（设置值），但“旧值不滞留”需限定 | 代码 425/633/465-467 确认设置与重写；仅 Cache API 条目和返回头受控，回源层另见 V-07，旧条目寿命同 L96。 |
| 98 | 强刷只在可变 raw 穿透；其他静态路径仍命中，无强制刷新手段 | **正确** | `bypassCache` 仅 `mutableRawTarget && requestsStrongRefresh`；其他静态缓存命中优先。注意这是 Cache API 层，不等于 Cloudflare 全层。 |
| 99-100 | 只缓存 32 MB 内；超 32 MB 加 `max-age=86400` 给浏览器；GitHub 下载源不发 `Cache-Control` | **正确**（设置行为）；源站不发 Cache-Control **待核实** | 代码 631-657 确认；无有效 `Content-Length`/0 时也不缓存；浏览器是否复用受下载头/隐私模式影响。GitHub 源站响应头未实测，不应写成官方事实。 |
| 101-102 | GitHub 60/5,000、403/429、remaining/reset 提示 | **正确** | 官方确认 primary/secondary 区分、reset 秒；不要把共享出口 IP 的推断当官方原文。 |
| 103 | Authorization 只转发 api.github.com，其他目标移除，每跳重判 | **正确**（目标域规则），但安全保证不完整 | 代码确认；补 V-01（任意 API 使用部署 Token）与 V-04（显式 HTTP）限定；不要写“绝不会泄漏”。 |
| 104 | 支持 `release-assets.githubusercontent.com`、`github-releases.githubusercontent.com` | **正确**（静态） | 模式/主机列表确认；未实测各下载域的实际重定向。 |
| 105 | 首页带 `Cache-Control: max-age=3600`，刷新不再触发 Worker，可直接省每日额度 | **说法误导** | 浏览器本地缓存命中且不发请求才不增加 Worker 调用；普通刷新可能重新验证并进入 Worker；Cache API 命中仍计 Workers 请求。改成分情况说明（V-09）。 |
| 106 | 限流只统计回源；命中边缘缓存不计入额度；30 秒 300；原生 Rate Limiting 全局共享、不占 Worker 时间 | **说法误导/错误** | “不计入本站回源计数”正确；把它写成 Workers 额度错误；WAF 按机房非全局；“不占 Worker 时间”无官方原文；免费仅 1 条规则/固定周期（V-09、V-10）。 |
| 107 | Range 命中切片 206；起点 >32 MB、切片 >64 MB、gzip、多段回源；If-Range 不匹配返回完整 200 | **正确** | 代码 `serveRangeFromCache`、`sliceCachedResponse`、`If-Range` 分支确认；注意“超过 32 MB”是严格 `>`，与 README 用词一致。 |

**README 修正优先级**：先改 105-106（额度与原生限流误导）和 94（缓存归属/私有泄露），再改 96（头重写不缩短条目寿命）与 36/103（安全承诺过强），最后核实 24（私有附件）与 100（GitHub 源站 Cache-Control）。这些修正不替代 V-01..V-04 的代码安全修复。

---

## 7. 最终优先级

### P0 — 必须

| ID | 一句话理由 |
| --- | --- |
| V-01 | 任意路径/方法借部署方 Token 是直接越权与凭据滥用，必须先做正向端点白名单。 |
| V-02 | 私有 Release 元数据被匿名共享缓存读取，泄露真实且修复成本低。 |
| V-03 | 无条件删除 CSP 可能让 raw SVG 成为同源存储型 XSS，且可能放大 V-01。 |
| V-04 | 显式 HTTP API 目标可能明文携带 Token，一行协议校验即可消除。 |

### P1 — 建议

| ID | 一句话理由 |
| --- | --- |
| V-07 | 高潜在回源缓存绕过需实测，但先对 API 去掉正 TTL/改用 `no-store` 成本低；阳性则升 P0。 |
| V-12 | `waitUntil(cache.put)` 缺 `.catch` 与静态分支 `Set-Cookie` 透传是两行可修的低风险缺陷。 |
| V-09 | README 把 Cache API 命中/浏览器刷新写成省 Workers 额度，会直接误导容量规划。 |
| V-10 | “原生限流全局共享/不占 Worker 时间”与官方免费规则不符，应删除或限定。 |
| V-16 | 私有 Release 附件说明静态证据强，先实测；失败则改 README，避免用户误配 `Contents` 权限。 |
| V-06 | 公开代理额度耗尽风险需在部署前知情，文档与 Access/入口防护比改代码更合适。 |
| V-08 | 限流近似性应披露，避免把本站 30 秒/300 次当全局安全边界。 |

### P2 — 可选优化/观察

| ID | 一句话理由 |
| --- | --- |
| V-11 | 缓存头重写与条目 TTL 的说明只需改文档，不影响当前代码正确性。 |
| V-13 | 签名 URL 缓存键只有在实际使用私密签名链接时才是问题，先观察/披露。 |
| V-14 | Azure 通配域未证实可利用，收紧可能破坏下载，保持不改。 |
| V-15 | 资源上限未发现确定超限，先按清单实测再决定是否调阈值。 |
| O-01 | 修复 V-02 后再评估公开仓库缓存收益，属于性能优化而非当前必需。 |
| O-02 | API 缓存统一到单层与 V-07 同步推进，优先仅处理 API 目标。 |
| O-03 | 开启 Workers Logs 观察现有失败分支，成本低但非功能必需。 |
| O-04 | `If-Modified-Since` 是可选兼容优化，现代浏览器收益有限。 |
| O-05 | Access/自有域 WAF 按公开或团队场景选择，会改变访问定位，不能盲目开启。 |

### 明确不改

- 不引入 Durable Objects/KV/外部数据库/全局强一致限流；不改变单文件 Free Worker 定位。
- 不启用新 Workers Caching 来省每日请求额度；不把新机制命中免 CPU 套到 Cache API。
- 不改 32 MB/64 MB/Range 实现；不做纯风格重构；不新增依赖/框架。
- 不把 CORS 白名单、Azure 后缀白名单、删 `x-oauth-scopes` 等当作必要安全修复。
- 不为了“私有 Release 附件”扩大通用 Token 注入；若补齐功能，必须另做窄白名单与安全测试。

---

## 8. 交付边界与复现清单

- 本文件只做核验与裁剪，不提供可直接部署的补丁；所有“最小建议”是修复方向与验收边界，不是已完成代码。
- 本次未修改 `worker.js`、`README.md`、配置或任何业务文件；未部署；未调用真实 Cloudflare 账户；未用真实 Token 做越权测试；未发线上 Worker 请求。
- 复现优先级建议：先部署测试 Worker + 测试 Token 验证 V-01/V-02/V-04/V-07/V-16；再验证 V-03 raw SVG 响应头；最后做并发/内存/CPU 实测。任何涉及私有仓库、真实 Token、生产额度的测试应在隔离测试账户/测试仓库进行，并遵守不泄露 Token 的原则。
- 官方 URL 与页面内容访问日期为 2026-12-19；若后续官方文档更新，先复核 5.3 对应页面，再沿用本报告结论。
