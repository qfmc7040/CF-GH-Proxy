# 安全、Token 权限与滥用风险审计

- 审计对象：`worker.js`（2536 行）、`README.md`（110 行），基线 commit `82ad756`（工作区 `git rev-parse --short HEAD` 已核对）
- 审计角色：security-auditor（task t3）
- 方法：只读静态审计；未修改业务文件、未部署、未调用真实 GitHub Token、未进行真实攻击或压测
- 官方资料抓取日期：2026-12-19；Cloudflare 事实沿用同队 `audit/evidence/cf-docs.md` 与 `audit/evidence/runtime-quota.md` 的官方引用，不重复造轮子
- 行号均指 `E:\Git Fork\CF-GH-Proxy\worker.js` 或 `README.md` 的当前行号

---

## 0. 结论摘要（先看这里）

**最严重的问题不是缓存，而是 Token 信任边界：`GITHUB_TOKEN` 被无条件注入到匿名调用方的任意 `api.github.com` 请求中，且 Worker 原样转发任意 HTTP 方法和请求体。** 只要部署了 Token，任何知道 Worker 域名的人都能借用部署方身份读取该 Token 可访问的私有仓库数据；如果按 README 推荐给 Classic Token 勾了 `repo`，还能写代码、改 Issue/Webhook/部署状态、调 GraphQL mutation。README 只披露了“私有仓库 artifact 对知道域名的人开放”（`README:76`），实际暴露面远大于 artifact。

按优先级：

| ID | 等级 | 状态 | 一句话 | 必须修改 |
|---|---|---|---|---|
| SA-01 | Critical | 已确认（需部署了 Token） | 匿名调用方可借用部署方 Token 发任意 GitHub API 读/写/GraphQL 请求 | **是（P0）** |
| SA-02 | High | 已确认（需 Token 可访问私有仓库） | 私有仓库 Release 列表由部署方 Token 取回后写入共享缓存，匿名可读 | **是（P0/P1）** |
| SA-03 | High | 代码确认；上游头需部署实测 | raw 反代删除上游 CSP，`raw.githubusercontent.com` 的 SVG 可在 Worker 同源执行脚本 | **是（P1）** |
| SA-04 | Medium | 代码确认；运行时需核实 | `http://api.github.com` 不被升级为 HTTPS，Token 可能明文发往 GitHub | **是（低成本）** |
| SA-05 | Medium | 已确认 | CORS 反射任意 Origin，预检放行写方法与 Authorization | **是（随 SA-01）** |
| SA-06 | Medium | 已确认（滥用面） | 本站限流可被并发/多 IP/缓存绕过；共享 GitHub 配额与 Workers 每日 100k 可被匿名耗尽；README 两处说法误导 | **是（文档 + 公开部署前加固）** |
| SA-07 | Medium（潜在 High） | **需实测** | `cf.cacheTtlByStatus` 可能形成不受控的 fetch 缓存层，绕过 API 身份隔离（同队 RQ-03） | 先实测，确认后必须修 |
| SA-08 | Low | 已确认（设计取舍） | 静态缓存键丢弃 query：签名 URL 的授权有效期被缓存延长 | 建议修，非阻塞 |
| SA-09 | Low | 已确认（低概率） | 普通静态 200 分支未删除 `Set-Cookie`，且 `cache.put` 无 `.catch()`（同队 RQ-06） | 建议修，小改动 |
| SA-10 | Low | 代码确认；影响有限 | Azure 重定向后缀放行覆盖所有租户的 `*.blob.core.windows.net` / `*.azureedge.net` | 建议收窄，非阻塞 |
| SA-11 | Low | 合理取舍 + 纵深防御 | `/tree/` 与裸仓库 HTML 同源反代并删除 CSP；未发现独立可利用 XSS | 建议随 SA-03 一并修 |
| SA-12 | Info | 已确认 | 错误与日志未发现 Token 泄漏；但上游 `x-oauth-scopes` 等元数据头会透传 | 无需单独改 |

**一句话给部署者**：不要把带私有仓库写权限的 Token 配到公开可达的 Worker 上；当前代码下它等同于把 Token 交给互联网。最低限度先做 SA-01 的方法/路径白名单（或移除通用 API 的 Token 注入），再处理 SA-02/SA-03。

---

## 1. 发现详情

### SA-01 · Critical · 认证/授权边界 —— 匿名调用方可借用部署方 Token 访问任意 `api.github.com`（含写操作与 GraphQL）

**状态**：已确认漏洞；前提是部署方按 README 配置了 `GITHUB_TOKEN`（README 推荐配置，`README:16-36`）。

**位置**

- `worker.js:43-58`（尤其 `worker.js:51`）
- `worker.js:420-432`
- `worker.js:481-508`
- `worker.js:517-526`
- `worker.js:531-609`
- `README.md:21-26`、`README.md:36`、`README.md:70-76`、`README.md:92-94`、`README.md:103`

**代码证据**

1. 路径白名单 `GITHUB_PATTERNS` 对 API 只有一条：`/^(?:https?:\/\/)?api\.github\.com\/.*$/i`（`worker.js:51`），即 **`api.github.com` 下任意路径**都放行，没有方法、路径或操作类型限制。
2. `proxyRequest` 中 `isApiTarget = urlObj.hostname.toLowerCase() === 'api.github.com'`（`worker.js:420`）；`apiCacheable` 只约束“是否缓存”（`worker.js:431-432`），不约束是否转发。
3. 请求头准备：`callerToken = reqHdrNew.get('authorization')`（`worker.js:486`）；若目标是 API 且调用方没带 Authorization、部署方有 Token，则执行 `reqHdrNew.set('authorization', 'Bearer ' + serverToken)`（`worker.js:501-505`）。**不区分 GET 与 POST/PUT/PATCH/DELETE，不区分路径，不要求调用方证明身份。**
4. 回源 fetch 直接透传 `method: req.method` 与 `body: req.body`（`worker.js:517-526`）；非缓存的 API 响应经 `worker.js:605-609` 原样返回。
5. `/graphql` 同样被 `worker.js:51` 匹配；POST 请求体与 `Content-Type: application/json` 原样转发，Token 被注入。
6. README 的权限建议放大了影响：
   - `README:21`：Classic token “要下载私有仓库的 Actions Artifacts，勾 `repo`（`repo` 已包含 Actions 读权限）”。
   - GitHub 官方 scopes 文档原文：`repo` “Grants full access to public and private repositories including read and write access to code, commit statuses, repository invitations, collaborators, deployment statuses, and repository webhooks… also grants access to manage organization-owned resources including projects, invitations, team memberships and webhooks.”（<https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps>，2026-12-19 抓取 HTTP 200）
   - Fine-grained token（`README:22-24`）只给 `Actions: Read-only`，若要下载私有 Release 附件再加 `Contents: Read-only`：虽然都是只读权限，但匿名调用方仍可**读取该 Token 被授权的所有私有仓库**的 Actions/Contents 元数据与内容，这是未授权访问，不是“只读就没事”。
7. 注意准确边界：Classic `repo` 不自动包含 `delete_repo`（删仓库需单独 scope）；改 `.github/workflows` 文件通常还需 `workflow` scope；不要把这些算进 `repo` 的能力。除此之外的仓库读写已足够严重。

**攻击前提**

- Worker 对公网可达（workers.dev 默认就是）。
- 部署方在 Secret 中配置了 `GITHUB_TOKEN`。
- 攻击者不需要任何凭据，只需要 Worker 域名；也不需要诱导用户点击（`curl` 即可）。

**触发步骤（只读复现思路，未实际执行）**

1. `curl -s https://<worker>/api.github.com/user` —— 无 Authorization 头，Worker 注入部署方 Token；返回 Token 所属账号信息。
2. `curl -s 'https://<worker>/api.github.com/user/repos?visibility=private&per_page=100'` —— Classic `repo` Token 下可枚举可访问的私有仓库（分页即可列全）。
3. 写操作（Classic `repo`）：`curl -X POST https://<worker>/api.github.com/repos/<owner>/<repo>/issues -H 'Content-Type: application/json' --data '{"title":"...","body":"..."}'`；或 `PUT /repos/<owner>/<repo>/contents/<path>` 提交文件；或修改 Webhook、部署状态、协作者邀请等。
4. GraphQL：`curl -X POST https://<worker>/api.github.com/graphql -H 'Content-Type: application/json' --data '{"query":"query { viewer { login } }"}'`；Classic `repo` 下可执行对应的 mutation。
5. 若 Token 是 fine-grained 只读，则写操作会被 GitHub 拒绝，但步骤 1/2 对应的私有数据读取仍然成立。

**影响**

- 部署方 Token 授权范围内的**完整机密性、完整性风险**：私有仓库代码/元数据、私有 Release、Actions 产物、组织项目/团队/Webhook 信息等。
- 可匿名消耗部署方 GitHub API 配额（见 SA-06）。
- Classic `repo` 下可对私有仓库进行写操作（代码、Issue、Webhook、部署状态、组织项目等），具体以 Token 实际权限为准。
- Worker 的 CORS 全开放（SA-05）使任意网页也能在访客浏览器里驱动这些调用。
- 上游 API 响应头原样透传，攻击者可从 `x-oauth-scopes`、`x-ratelimit-limit` 等判断 Token 权限和配额，便于选择攻击面。

**是否必须修改**：**是，P0。**

**最小建议（不替用户改代码）**

- 匿名调用方不再注入部署方 Token，除非请求同时满足：
  1. 方法仅为 `GET` / `HEAD`（无调用方 Authorization 时拒绝所有写方法，直接 401/403 或匿名转发由 GitHub 返回 401）；
  2. 路径在最小白名单内——例如只允许本功能真正需要的 `/repos/<owner>/<repo>/releases`（若仍需 Release 列表）和 `/repos/<owner>/<repo>/actions/artifacts/<id>/zip`（若开启 artifact 功能，并保留 `ARTIFACT_DOWNLOAD_ENABLED` 总开关）；
  3. 显式拒绝 `/graphql`。
- 其他 `api.github.com` 路径只转发调用方自带 Authorization，或直接拒绝。
- 如果 artifact 下载需要继续对匿名用户开放，README 必须明确写成“部署方 Token 能访问的所有私有仓库 Actions 产物、Release 数据、Contents 等均可被知道 Worker 域名的人读取”，并给出收紧 Token 范围、Cloudflare Access 或关闭功能的指引。
- 不要求一次引入 OAuth/多用户体系；先做方法 + 路径白名单即可消除 Critical 面。

---

### SA-02 · High · 缓存隔离/隐私 —— 私有仓库 Release 列表经部署方 Token 取回后写入共享缓存，匿名可读

**状态**：已确认漏洞；前提是部署方 Token 可访问至少一个私有仓库，且攻击者知道或猜到 `owner/repo`。

**位置**

- `worker.js:429-432`、`worker.js:439`、`worker.js:446-475`
- `worker.js:535-554`
- `worker.js:754-757`
- `README.md:92-94`、`README.md:76`

**代码证据**

- 可缓存的 API 路径仅 `GET /repos/{owner}/{repo}/releases`（`worker.js:754-757`）。
- `apiCacheable = isApiTarget && req.method === 'GET' && !req.headers.get('authorization') && isCacheableApiPath(urlObj)`（`worker.js:431-432`）。它只判断“调用方有没有带 Authorization”，**不判断仓库是否公开、Token 是否具有私有权限**。
- 部署方 Token 存在时，匿名请求会被补上 `Bearer <GITHUB_TOKEN>`（`worker.js:501-505`），若上游返回 2xx，则响应体 `tee()` 后以 `public, max-age=60` 写入 `caches.default`（`worker.js:535-554`）。
- 缓存命中分支（`worker.js:446-475`）直接返回缓存 body，且用当前请求的 Origin 重写 CORS 头；不重新校验调用方身份，也不重新询问 GitHub。缓存条目 60 秒过期后，匿名请求再次回源时 Worker 又会用部署方 Token 取回并写回，**不需要原请求者再次访问，缓存可以一直被匿名访问刷新**。
- 缓存键为 `buildCacheKey(urlObj.href)`，`api.github.com` 在 `NO_SIMPLIFY` 中保留完整 query（`worker.js:439`、`worker.js:713-724`），不同分页参数不撞键，这一点是正确的；问题不在键碰撞，而在“谁能读这个键”。

**攻击前提**

- `GITHUB_TOKEN` 具有私有仓库访问权限（Classic `repo`，或 fine-grained 的 `Only select repositories` / `All repositories` + 至少 `Contents: Read-only` 等可读权限）。
- 攻击者知道私有仓库的 `owner/repo`（私有仓库名可能来自泄露、其他公开信息、前员工、组织命名规律等；不需要调用者拥有任何 GitHub 权限）。
- Worker 公网可达。

**触发步骤（复现思路，未实际执行）**

1. 匿名请求 `GET https://<worker>/api.github.com/repos/<owner>/<private-repo>/releases?per_page=100`。
2. 首次为 `x-cache-status: MISS-API`；60 秒内再次匿名请求（不带 Authorization）为 `HIT`，返回同一私有仓库 Release 列表。
3. 等待 60 秒后再次请求，会重新用部署方 Token 回源并写回；因此只要周期性匿名访问，就能持续读取。
4. 其他 API 路径虽然不写这层缓存（`worker.js:605-609` 为 `no-store`），但可直接通过 SA-01 匿名读取，因此本条是 SA-01 在缓存层的额外持久化/放大。

**影响**

- 私有仓库 Release 的标题、tag、发布时间、作者、Release 正文（含未发布草稿在 Token 有 push 权限时）、附件名称/大小/下载 URL、预发布标记等泄露。
- 泄露不需要攻击者持有 GitHub 身份，也不体现在 GitHub 的“某个用户访问”审计里（请求用的是部署方 Token）。
- 与 SA-01 不同，即使后续只修了写方法或 GraphQL，只要匿名 GET 仍注入 Token，这条缓存泄露依然存在。

**是否必须修改**：**是，P0/P1（随 SA-01 的匿名 Token 收紧一起修）。**

**最小建议**

- 最简：`serverGithubToken()` 存在时禁用 `apiCacheable`（即 `apiCacheable` 追加 `!serverGithubToken()`）；或直接移除 API 缓存。Release 列表的 60 秒缓存收益远小于私有数据泄露风险。
- 若坚持缓存：只缓存明确公开的仓库（需先做公开性判断，但当前设计明确不做预检，不建议引入），或要求调用方自带 Token 并把缓存键按 Token 身份哈希分区——复杂度高，不推荐。
- README `README:94` 应明确“未带 Authorization 的请求结果（可能由部署方 Token 取得）会写入共享缓存；如果 Token 可访问私有仓库，私有 Release 列表会被匿名读取”，不能只写“只有部署方 Token 取到的结果才会被缓存”而让读者以为安全。

---

### SA-03 · High · 代理/页面安全 —— raw 反代删除上游 CSP，SVG 可在 Worker 同源执行脚本

**状态**：代码行为已确认；上游 GitHub 响应头在当前环境未直接实测，**部署前需一条 `curl -I` 验证**。公开资料一致显示 `raw.githubusercontent.com` 对 raw 文件发送 `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; sandbox`。

**位置**

- `worker.js:847-851`（删除 `content-security-policy`、`clear-site-data`、`x-frame-options`、`set-cookie`）
- `worker.js:43-58`（`worker.js:49` 放行 `raw.githubusercontent.com` 任意路径）
- `worker.js:367-369`、`worker.js:619-663`（静态反代与缓存）
- `worker.js:79-83`（仅补 `nosniff`、`referrer-policy`、`X-Frame-Options: DENY`）

**代码证据**

```js
// worker.js:847-851
const resHdrNew = new Headers(res.headers)
resHdrNew.delete('content-security-policy')
resHdrNew.delete('clear-site-data')
resHdrNew.delete('x-frame-options')
resHdrNew.delete('set-cookie')
```

- `raw.githubusercontent.com` 在 `GITHUB_PATTERNS` 内（`worker.js:49`），且属于 `STATIC_HOSTS`（`worker.js:690-698`），会走静态反代，并可能被写入 7 天缓存（`worker.js:619-663`）。
- Worker 原样转发上游 `Content-Type`（例如 SVG 的 `image/svg+xml`），只补 `x-content-type-options: nosniff` 等头，不会对 SVG 做净化或强制下载。
- 公开资料（非本次直连实测）：
  - <https://github.com/edgar-bonet/test-svg-mime> README：GitHub raw 以 `image/svg+xml` 提供 SVG，并发送 `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; sandbox`；在 GitHub 原始域下脚本不执行，推测正是 CSP 的作用。
  - <https://www.context.dev/blog/playwright-mcp-browser-evaluate-hangs>：作者用 `curl -I` 确认 `raw.githubusercontent.com` 返回上述 CSP `sandbox` 头。
- 本环境从 shell 直连 `raw.githubusercontent.com` 失败（网络重置），所以“GitHub 当前仍发送该 CSP”标为**待部署实测**；但 Worker 删除 CSP 的代码行为是确定的。

**攻击前提**

- Worker 公网可达。
- 攻击者有一个公开 GitHub 仓库（或 Token 可读的私有仓库），能提交一个 `.svg` 文件。
- 受害者用浏览器直接打开 `https://<worker>/raw.githubusercontent.com/<attacker>/<repo>/<branch>/x.svg`（或 `https://<worker>/github.com/<attacker>/<repo>/raw/<branch>/x.svg`，后者会 302 到 raw 域，同样进入 Worker）。
- 上游 raw 响应的 CSP 确实为 `sandbox`（历史与公开证据如此；若 GitHub 已改头，则本条降级为纵深防御，但 Worker 不应依赖上游）。

**触发步骤（复现思路，未实际执行）**

1. 攻击者在公开仓库放 `x.svg`，内容为 SVG `<script>...</script>`。
2. 诱导受害者点击 Worker 域上的 raw SVG 链接；或在允许嵌入/新标签打开的场景中直接导航。
3. Worker 去掉 `Content-Security-Policy`，浏览器按 `image/svg+xml` 渲染顶层文档，脚本以 Worker 源执行。
4. 脚本同源调用 `/api.github.com/...`：因为同源且未带 Authorization，Worker 会注入部署方 Token（SA-01）；读取私有仓库数据后发往攻击者服务器。也可以读取 `localStorage` 中的历史记录/Release 模式开关。
5. 若部署方 Token 是 Classic `repo`，脚本还可直接通过同源 Worker 发起写操作；若是 fine-grained 只读，则可外传所有该 Token 可读的私有数据。

**影响**

- Worker 源上的存储型/反射型 XSS（取决于把 SVG 视为存储内容还是直接链接）：任意脚本可在 Worker 域执行。
- 与 SA-01 组合后，受害者无需是部署者；任何打开链接的人都会让脚本借用部署方 Token 的权限。
- `localStorage` 中的代理历史（包含用户曾粘贴的完整目标 URL，可能含私有签名 URL 查询参数）可被读取外传。
- 如果 Worker 域被用于其他用途（自定义域），同源信任边界一起失守。

**是否必须修改**：**是，P1。**

**最小建议**

- 不要删除上游的 `content-security-policy`；至少对非 API 响应保留它。
- 更稳妥：对 `raw.githubusercontent.com`、`raw.github.com`、`gist.githubusercontent.com` 返回的 `text/html`、`image/svg+xml`、`application/xhtml+xml` 等可执行/可渲染类型，强制加 `Content-Security-Policy: default-src 'none'; sandbox`（或 `Content-Disposition: attachment`），或让这些内容在独立沙箱源提供。上游 CSP 是外部行为，不能作为唯一防线。
- 保留 `X-Frame-Options: DENY` 与 `nosniff` 的现有做法；`clear-site-data` 删除对安全影响较小，可保留上游值。
- 与 SA-01 的修复一并做：即使 XSS 发生，匿名同源 API 不再自动获得部署方 Token，能显著降低链式影响。

---

### SA-04 · Medium · Token 传输边界 —— `http://api.github.com` 不会被升级为 HTTPS，Token 可能明文发送

**状态**：代码路径已确认；实际可利用性取决于 Cloudflare Workers 运行时是否允许 `http://` 子请求以及是否强制升级，需部署核实。

**位置**

- `worker.js:124-129`（`newUrl`）
- `worker.js:51`（模式允许可选 `http://`）
- `worker.js:416-420`、`worker.js:501-505`
- `worker.js:808-814`

**代码证据**

- `newUrl` 只在字符串不以 `http` 开头时补 `https://`；显式 `http://` 原样保留（`worker.js:124-129`）。
- `GITHUB_PATTERNS` 的 API 模式 `/^(?:https?:\/\/)?api\.github\.com\/.*$/i` 接受 `http://api.github.com/...`（`worker.js:51`）。
- `targetPath.startsWith('http')` 判断后直接作为目标（`worker.js:415-417`）；`isApiTarget` 只比较 hostname（`worker.js:420`）；Token 注入只看 `isApiTarget` 和是否有调用方 Authorization（`worker.js:501-505`）。
- `headersForTarget` 只比较 hostname，不检查协议（`worker.js:810-814`）。
- 例如请求 `https://<worker>/http://api.github.com/user`，Worker 会以 `http://api.github.com/user` 为上游并带上 `Authorization: Bearer <部署方 Token>`。

**攻击前提**

- 部署方配置了 Token。
- Workers 运行时允许明文 HTTP 子请求（或首次请求在升级前已发出 Authorization）。
- 攻击者能触发该路径（任意匿名调用者均可），并处于 Cloudflare 到 GitHub 的明文链路可被观测的位置，或利用 HTTP 响应被中间人篡改。

**影响**

- Token 在 Cloudflare 出口到 GitHub 的明文 HTTP 请求中传输，存在被网络中间人窃取的风险；即使 GitHub 立即 301 到 HTTPS，Authorization 已在第一个明文请求里发出。
- 属于“配置了 HTTPS 却因输入归一化缺失而降级”的边界问题；利用门槛高于 SA-01，故列 Medium。

**是否必须修改**：**是（低成本，建议与 SA-01 一起修）。**

**最小建议**

- `newUrl` 对所有目标强制 `https:`（至少 `api.github.com` 必须强制），或显式拒绝 `http:` 目标。
- `headersForTarget` 在附加 Authorization 前同时要求 `urlObj.protocol === 'https:' && hostname === 'api.github.com'`，双保险。

---

### SA-05 · Medium · CORS/浏览器攻击面 —— 任意 Origin 反射、预检放行写方法与 Authorization

**状态**：已确认（浏览器端可被任意站点驱动）；与 SA-01 组合时危害放大。

**位置**

- `worker.js:85-99`（`CORS_HEADERS`、`PREFLIGHT_RESP`）
- `worker.js:107-111`、`worker.js:113-116`
- `worker.js:329`
- `worker.js:470`、`worker.js:544`、`worker.js:608`
- `worker.js:790-806`（`getDynamicCorsHeaders`）

**代码证据**

- 预检响应：`access-control-allow-origin: *`，`access-control-allow-methods: GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS`，`access-control-allow-headers: Content-Type, Authorization, Accept, X-Requested-With, Range`，`access-control-max-age: 1728000`（`worker.js:85-99`）。
- `OPTIONS` 在 `fetchHandler` 最开始直接返回预检响应（`worker.js:329`），不检查目标路径、不经过限流。
- API 响应走 `getDynamicCorsHeaders`：只要目标 host 是 `api.github.com`（或 URL 带 `token` 查询参数），就把请求的 `Origin` 原样写回 `access-control-allow-origin`，并加 `Vary: Origin`（`worker.js:790-806`）；其他响应使用 `*`。
- 没有 `access-control-allow-credentials`，但本代理不使用 Cookie 鉴权，部署方 Token 由服务端注入，因此不需要 credentials 也能被任意网页调用。

**攻击前提**

- 受害者只是用浏览器访问了攻击者的网页，不需要登录 Worker、不需要点击授权。
- 部署方 Token 存在且 SA-01 未修（此时写操作也成立）；即使 SA-01 修了，仍可驱动匿名读请求/消耗额度。

**触发步骤（复现思路，未实际执行）**

```js
// 攻击者页面
fetch('https://<worker>/api.github.com/repos/<owner>/<repo>/issues', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ title: 'pwned', body: '...' })
}).then(r => r.text()).then(console.log)
```

- 浏览器先发 `OPTIONS` 预检；`PREFLIGHT_RESP` 允许 `POST` 与 `Content-Type`，并允许 `*` origin。
- 实际请求不带 Authorization，Worker 注入部署方 Token；响应带 `Access-Control-Allow-Origin: <攻击者 Origin>`，页面可读取结果。
- 即使调用方带自己的 Authorization，CORS 也允许任意站点读取该调用方凭据下的响应；不过调用方凭据本来就是攻击者页面自己持有的，风险较低。

**影响**

- 任意网站都可以把公开 Worker 当作带部署方 Token 的 API 代理使用（读/写取决于 SA-01 的修复情况），无需用户交互，也不受同源策略保护。
- 预检不经过限流，可被用来低成本探测/放大请求（虽然 OPTIONS 本身不消耗 GitHub 配额，但消耗 Workers 请求额度）。
- 对公开代理而言，通配 CORS 可能是为了“方便其他前端调用”的合理取舍；但在部署方 Token 注入场景下不再是可接受的默认值。

**是否必须修改**：**是，P1，随 SA-01 一起修。**

**最小建议**

- 引入显式 Origin 白名单（例如只允许自己的站点），不反射任意 `Origin`；没有跨域需求时直接移除 CORS 头。
- `Access-Control-Allow-Methods` 只保留实际需要的 `GET, HEAD, OPTIONS`（或至少去掉 `DELETE/PATCH/PUT/POST`）；`Allow-Headers` 去掉不需要的 `Authorization`（若调用方 Token 功能保留则保留）。
- 预检不应在未校验目标路径的情况下对所有路径返回 204；可先校验路径/方法再返回。
- 在 README 中说明 CORS 策略，避免部署者误以为“只有自己前端能调”。

---

### SA-06 · Medium · 滥用与免费额度 —— 本站限流可绕过，共享 Token 配额与 Workers 每日 100k 可被匿名耗尽；README 表述误导

**状态**：已确认（代码与官方计费口径）；对个人/小团队是可用性风险，对公开分享的 Worker 是现实滥用面。

**位置**

- `worker.js:16-18`（`RATE_LIMIT_WINDOW=30`、`RATE_LIMIT_MAX=300`）
- `worker.js:286-319`（`checkRateLimit`）
- `worker.js:329`（OPTIONS 在限流前返回）
- `worker.js:446-479`（缓存命中在限流前返回）
- `README.md:18`、`README.md:34`、`README.md:101-106`
- 同队 `audit/evidence/runtime-quota.md`：RQ-01、RQ-02、RQ-04、RQ-10；`audit/evidence/cf-docs.md:37,50,54,86,147-153,200-210`

**机制**

1. **本站限流不是安全边界**：`checkRateLimit` 以 `cf-connecting-ip` + 30 秒时间片为键，存在 `caches.default` 中（`worker.js:288-310`）。流程是 `match` 读旧值 → 内存 `+1` → `waitUntil(cache.put(...))` 写回，**非原子**；同机房并发请求可以同时读到同一计数并一起放行。Cache API 按机房存储、不跨机房复制，因此每个机房各自有 300/30s 配额；固定窗口边界还能产生约 2 倍瞬时突发。`catch` 中 `console.warn` 后 `return null`（`worker.js:315-318`），即 **fail-open**。
2. **缓存命中与 OPTIONS 不计入本站限流**：`worker.js:446-479` 先查缓存，命中即返回；`worker.js:329` 的 OPTIONS 直接返回。这符合 README L106 的“只统计回源请求”的设计，但也意味着缓存热点不消耗本站计数。
3. **共享 GitHub Token 配额可被匿名耗尽**：配置 `GITHUB_TOKEN` 后，所有匿名调用者共用同一个 Token 的 5,000 次/小时（GitHub 官方：个人访问令牌按用户计 5,000/h，不是每个调用者独立）。攻击者可以：
   - 对任意 API 路径发并发请求（SA-01），不需要缓存键，直接消耗 Token 配额；
   - 对 `/repos/<owner>/<repo>/releases` 加随机查询参数（如 `?x=1`、`?x=2`），`api.github.com` 在 `NO_SIMPLIFY` 中保留完整 query（`worker.js:713-724`），每次都是不同缓存键、每次回源，绕过 60 秒 Release 缓存；
   - 几分钟内打满 5,000/h 后，所有合法用户收到 GitHub 403/429，还可能触发 GitHub secondary rate limit。
   - 未配置 Token 时，所有访客共用 Cloudflare 出口 IP 的匿名 60/h（README L18/L101 已披露），同样可被耗尽。
4. **Workers 免费账户每日 100,000 请求额度**：官方计费口径是“进入 Worker 的请求都计数”，Cache API 命中（`x-cache-status: HIT`）仍然先执行 Worker，**仍计入每日 100k**；超过后 Workers 返回 Error 1027 直到 UTC 00:00 重置（`runtime-quota.md` F1/F3/F14）。攻击者只要持续发请求即可把当天额度耗尽，让所有用户不可用。免费计划不会自动扣费，但可用性归零；若升级 Paid 计划，超量会产生费用（定价页）。
   - 只有浏览器强缓存（请求根本没发出）不计数；`curl` 或禁用缓存的客户端不受影响。首页 `Cache-Control: public, max-age=3600` 只能帮助遵守缓存的浏览器。
5. **README 两处不准确**（与 `runtime-quota.md` RQ-01/RQ-02 一致）：
   - `README:106`：“命中边缘缓存的请求不计入额度”——只对**本站自建的 30 秒 300 次限流**成立；对 Cloudflare Workers 每日 100k **不成立**。同句把“额度”与 Workers 每日额度并置，读者会误以为热点命中不耗每日额度。
   - `README:106`：“原生 Rate Limiting 规则……计数全局共享”——错误。Cloudflare WAF Rate Limiting 计数按机房独立、不跨机房共享；Free 计划只有 1 条规则、字段仅 Path/Verified Bot、按 IP、计数/缓解周期各 10 秒，配不出“30 秒 300 次”。`*.workers.dev` 无用户可配的 zone，要用 WAF 需绑定自定义域（同队 RQ-02 已标为推断/需控制台核实）。
   - `README:105` “缓存后刷新不再触发 Worker”不准确：普通重新打开可命中浏览器强缓存，但 F5/手动刷新通常带 `Cache-Control: max-age=0` 重新验证，Worker 仍会执行（RQ-07）。

**攻击前提**

- Worker 公网可达且被分享/被发现；攻击者无需凭据。
- 对于 Token 配额耗尽：部署方配置了 Token；对 Workers 额度耗尽：任何公网请求均可。

**影响**

- 可用性：Worker 每日 100k 额度被打满后，当天所有用户不可用；共享 Token 配额被打满后，GitHub API 相关功能全部失败。
- 成本：Free 计划是硬上限不扣费；Paid 计划超额按请求计费，存在费用风险（具体单价见 Cloudflare 定价页，未在本次重新核对）。
- 安全误判：部署者若按 README L106 以为有“全局共享”的原生限流，会低估被刷风险。

**是否必须修改**：**是（文档必须改；代码是否加固取决于是否公开分享）。**

**最小建议**

- README L105-106 按 `runtime-quota.md` RQ-01/RQ-02 的建议改写：明确“本站限流是单机房、近似、非原子、fail-open，只防误用，不是防滥用/DDoS 边界”；明确“Cache API 命中仍计入 Workers 每日 100k”；删除“原生限流全局共享”说法。
- 如果 Worker 只给自己/小范围使用：绑定 Cloudflare Access（零信任前置，未授权请求在到达 Worker 前被拦截，不消耗 Workers 额度），或不要公开分享域名。
- 如果必须公开：至少加一层可验证的访问控制（Access / 自定义域 + WAF 规则 / 请求预算告警），并限制匿名 Token 的使用范围（SA-01）；仅靠当前 `checkRateLimit` 不足以防刷。
- 可选的代码级小改动：对未带调用方 Authorization 的匿名 API 请求设置更低的独立配额或全局计数器（Durable Object/KV），但会引入成本/复杂度，非最小必要；先修 SA-01 和文档收益更大。

---

### SA-07 · Medium（潜在 High）· 缓存隔离 —— `cf.cacheTtlByStatus` 可能形成第二层 fetch 缓存，绕过 API 身份隔离

**状态**：**需实测**，不能当作已确认漏洞。与同队 `runtime-quota.md` 的 RQ-03 为同一问题，本节只从安全视角说明影响。

**位置**

- `worker.js:517-526`（`cf: { cacheEverything: false, cacheTtlByStatus: { "200-299": cacheTtl } }`）
- 相关：`worker.js:424-432`、`worker.js:439`、`worker.js:535-554`、`worker.js:680-683`
- `audit/evidence/runtime-quota.md:108-133`

**机制与安全影响**

- `cacheTtlByStatus` 对所有回源 fetch 生效，包括带调用方 Authorization 的 `api.github.com` 请求；`cacheTtl` 对 API 目标是 `CACHE_TTL=604800` 秒（`worker.js:8`、`worker.js:425`），但注释称 API 短缓存 60 秒。按 Cloudflare 官方 `Request cf` 文档，`cacheTtlByStatus` 命中状态码时“Cloudflare will cache for the instructed time and override cache instructives sent by the origin”；`cacheEverything:false` 只是不把所有扩展名当静态资源，并不等于关闭该缓存层。
- 这层缓存键是**原始目标 URL**，不是代码自造的 `https://cache.key.v2/...` 键，因此不受 `CACHE_VERSION`、32MB 阈值、`apiCacheable` 判断控制。
- **最严重情形**：如果 fetch 层实际缓存了带调用方 Token 的 `api.github.com` 响应，60 秒内（或按实际 TTL）其他调用方（包括无 Token 的匿名请求）可能直接从 Cloudflare 缓存拿到该响应，绕过 `worker.js:431-432` 的“调用方带 Authorization 不读不写缓存”隔离，造成跨身份私有数据泄露。GitHub API 通常返回 `Cache-Control: private, max-age=60, s-maxage=60` 和 `Vary: Accept, Authorization`，但 `cacheTtlByStatus` 是否覆盖 `private` 与 Authorization 缓存规则，官方文档没有明确组合结论，必须实测。
- 若成立，README L94“自带 Authorization 时既读不到也写不进这层缓存”只对 Cache API 层成立；L95“CACHE_VERSION +1 后旧键立即失效”和 L99“>32MB 不缓存”也只对 Cache API 层成立（fetch 层可能继续保留旧内容/大文件）。

**验证方法（由部署方在测试环境做，不使用生产敏感数据）**

1. 用 Token A 请求 `GET https://<worker>/api.github.com/repos/<owner>/<private-repo>/releases`（带 `Authorization: Bearer A`），立即用无 Token 请求同一 URL，比较响应体并观察 `cf-cache-status`、`age`。
2. 换 Token B（不同权限）请求同一 URL，确认是否返回 A 的数据。
3. 升级 `CACHE_VERSION` 后检查旧内容是否仍被 fetch 层返回。
4. 请求一个 >32MB 的静态文件两次，观察 `cf-cache-status` 与回源日志。

**是否必须修改**：**先实测；若确认 fetch 层按上述方式工作，则必须修（升级为 High）。**

**最小建议（若实测成立）**

- API 目标不要设置 `cacheTtlByStatus`（或对 API 单独传 `cacheTtl: 0` / 不缓存）；所有缓存统一由 Cache API 层管理并受 `apiCacheable` 控制。
- 不要依赖 `Cache-Control` 头覆盖来保证 fetch 层隔离；在代码层显式关闭 API 的 fetch 缓存。
- README L94/L95/L99 同步限定为“Cache API 层”。

---

### SA-08 · Low · 缓存键/隐私 —— 静态路径缓存键丢弃查询参数，签名 URL 的授权有效期被缓存延长

**状态**：已确认的设计取舍；未发现跨资源缓存投毒。是否算问题取决于部署方是否把私有签名链接交给不可信方。

**位置**

- `worker.js:685-750`（`buildCacheKey`，静态资产清空 `search` 与 `hash`：`worker.js:705-710`）
- `worker.js:690-703`（`STATIC_HOSTS` 与 `/releases/download/`、`/archive/`、`/blobs/`）
- `worker.js:8`、`worker.js:633`、`README.md:95`、`README.md:97`

**机制**

- `raw.githubusercontent.com`、`raw.github.com`、`codeload.github.com`、`objects.githubusercontent.com`、`github-releases.githubusercontent.com`、`release-assets.githubusercontent.com`、`github.githubassets.com` 以及 `/releases/download/`、`/archive/`、`/blobs/` 路径的 `?query` 被清空后作为缓存键；`api.github.com` 和 gist 保留完整 query。
- 好处：同一附件/raw 文件的不同签名 URL 不会制造大量垃圾缓存条目，且不会因 `?per_page` 等参数撞键（API 保留 query）。
- 安全代价：GitHub 的私有附件/raw 私有链接常用查询参数携带签名/过期时间（如 `?token=...`、S3 风格的 `X-Amz-Expires` 等）。缓存键忽略这些参数后：
  1. 只要某个签名 URL 被 Worker 回源并缓存（默认 `CACHE_TTL=604800` 秒；可变 ref raw 为 300 秒），**之后即使签名过期，知道路径的人仍能从 Worker 缓存读取同一内容**，直到缓存 TTL 结束。
  2. 如果同一路径存在不同内容变体（例如按 query 区分下载变体），它们会共用同一键，后写入者覆盖先写入者；对 GitHub 当前这些静态主机而言，路径通常已唯一标识对象，未发现可被攻击者利用来覆盖他人资源的“缓存投毒”路径。
- 另外，`getDynamicCorsHeaders` 对任何含 `token` 查询参数的 URL 反射任意 Origin（`worker.js:790-806`）；若签名 URL 被嵌入第三方页面，该页面可读取缓存/响应（但仍需知道签名 URL）。这属于通配 CORS 的同一类问题（SA-05）。

**攻击前提**

- 攻击者获得了一个私有/签名资源的 URL 路径（或能猜到；私有仓库路径通常需要先泄露）。
- 该资源已被 Worker 缓存过。
- 缓存尚未过期。

**影响**

- 签名 URL 的“过期即失效”语义在 Worker 缓存层被绕过，最长 7 天（可变 ref raw 300 秒）；属于授权窗口延长，不是无条件公开私有内容。
- 若签名 URL 仅发给可信用户，风险较低；若会出现在 Referer、日志、聊天记录中，风险上升。
- 未发现任意攻击者可污染其他仓库缓存条目的问题：缓存键包含 host 与 path，攻击者只能写入自己控制的路径。

**是否必须修改**：**建议修，非阻塞（视是否使用私有签名链接而定）。**

**最小建议**

- 对带签名参数（如 `token`、`X-Amz-*`、`sig` 等）的静态 URL 不写缓存，或把关键签名参数哈希进缓存键；至少让缓存 TTL 不超过签名剩余有效期（很难从 query 安全解析，简单做法是签名 URL 一律 `no-store`）。
- 如果保持当前设计，README 应明确“静态签名 URL 的查询参数不参与缓存键，缓存命中可能晚于签名过期”，让部署者知情。

---

### SA-09 · Low · 响应头/缓存健壮性 —— 普通静态 200 分支未删除 `Set-Cookie`，且 `cache.put` 无 `.catch()`

**状态**：已确认代码事实；低概率。与同队 `runtime-quota.md` RQ-06 重复，本节只补安全视角。

**位置**

- `worker.js:619-644`（`finalHeaders` 直接复制上游头；`worker.js:622`）
- `worker.js:639-642`（`e.waitUntil(cache.put(...))` 无 `.catch()`）
- 对比：`worker.js:533`、`worker.js:656`、`worker.js:660`、`worker.js:842`、`worker.js:851` 均有删除 `set-cookie`

**机制**

- 普通静态 200 且 `contentLength <= 32MB` 的分支：`finalHeaders` 复制上游响应头后直接用于客户端响应和 `cache.put`，没有 `finalHeaders.delete('set-cookie')`。
- 若上游 GitHub 静态响应带 `Set-Cookie`：
  - 客户端会收到该 Cookie（在 Worker 源下）；若 Cookie 没有 `Domain` 限制或浏览器按 Worker 域保存，可能污染 Worker 源 Cookie 状态。
  - 带 `Set-Cookie` 的响应不会被 Cache API 缓存（Cloudflare 文档：带 `Set-Cookie` 不缓存），导致该 URL 永远不命中，浪费回源。
- `cache.put` 返回的 Promise 未加 `.catch()`，若异步拒绝会成为未处理拒绝（仅观测噪音，不影响已返回客户端响应）；同文件其他 `waitUntil` 都有 `.catch()`。
- 其他分支（API、重定向、大文件、STREAM）都删除了 `Set-Cookie`，因此这是遗漏而非全局设计。

**攻击前提**

- GitHub 某个被代理的静态 200 响应携带 `Set-Cookie`（当前 GitHub 下载/raw 域通常不带；需要上游行为变化或特殊端点）。
- 攻击者无法直接控制 GitHub 响应头，因此低概率。

**影响**

- 低概率的 Cookie 透传/污染；缓存永不命中导致额外回源；未处理 Promise 拒绝日志。

**是否必须修改**：**建议修，小改动，非阻塞。**

**最小建议**

- 在 `worker.js:633` 附近加 `finalHeaders.delete('set-cookie')`（与 `worker.js:656`、`worker.js:660` 一致）。
- `worker.js:639-642` 的 `waitUntil` 加 `.catch(err => console.warn('Cache API response failed', err))`。

---

### SA-10 · Low · SSRF/重定向白名单 —— Azure 后缀放行覆盖所有租户，范围偏宽

**状态**：代码确认；未发现可直接利用的 SSRF 链，影响有限。

**位置**

- `worker.js:68`（`AZURE_BLOB_SUFFIXES = ['.blob.core.windows.net', '.azureedge.net']`）
- `worker.js:282-284`（`isSafeAzureRedirect`）
- `worker.js:827-844`（重定向跟随）
- `README.md:74`、`README.md:83`

**机制**

- `isSafeAzureRedirect(hostname)` 仅判断 `hostname.endsWith('.blob.core.windows.net') || hostname.endsWith('.azureedge.net')`；任何 Azure 租户的 Blob/Front Door 域名都满足，而不是 GitHub 自有存储账户的白名单。
- 重定向只有在当前允许的 GitHub 源返回 `Location` 指向该域名时才会跟随；普通匿名请求不能直接把 `https://evil.blob.core.windows.net/...` 作为目标（`GITHUB_PATTERNS` 不匹配，返回 404）。
- 跟随到 Azure 域时会经 `headersForTarget` 删除 `Authorization`（`worker.js:808-814`），且 Azure 下载链接使用 query 中的 SAS 签名；Token 不会泄漏给 Azure。
- 重定向最多 5 次（`worker.js:821`），非白名单目标返回空 body 3xx（`worker.js:841-844`），不会把任意未知域当代理目标。

**攻击前提**

- 某个允许的 GitHub 源存在可被攻击者控制的重定向到任意 Azure 租户域名，或 GitHub 自己把响应重定向到非 GitHub 拥有的 Azure 租户（目前未见证据）。
- 攻击者拥有 Azure 存储账户，能构造 `*.blob.core.windows.net` 内容。

**影响**

- 若条件成立，Worker 可能代理任意 Azure Blob 内容；由于不带 Authorization，影响主要是把 Worker 当作 Azure 内容代理（可能被用于绕过某些网络限制/消耗 Worker 额度），而不是窃取 Token 或访问内网。
- 未发现 `*.azureedge.net` 之外的内网地址/元数据地址（169.254.169.254 等）被放行；Workers 本身也不在用户 VPC 内，SSRF 危害有限。

**是否必须修改**：**建议收窄，非阻塞。**

**最小建议**

- 将 Azure 放行范围收窄为 GitHub 实际使用的存储账户/主机（若当前 GitHub 已不使用 Azure 下载域，可直接移除这两个后缀），或至少限制为具体的 `*.blob.core.windows.net` 账户白名单。
- 保留每跳剥离 Authorization 与重定向次数上限的现有做法。

---

### SA-11 · Low · HTML 反代/CSP —— `/tree/` 与裸仓库 HTML 同源反代并删除 CSP；未发现独立可利用 XSS

**状态**：合理取舍 + 纵深防御建议；不把“HTML 反代本身”当漏洞。

**位置**

- `worker.js:46-48`（`/tree/` 与裸仓库 HTML 被允许）
- `worker.js:847-851`（删除 CSP、clear-site-data、x-frame-options、set-cookie）
- `worker.js:79-83`、`worker.js:107-111`（补 nosniff、referrer-policy、X-Frame-Options: DENY）
- `README.md:85-87`

**机制**

- Worker 不重写 HTML，只原样转发 GitHub HTML；请求侧删除 `Cookie`（`worker.js:482`），响应侧删除 `Set-Cookie`（`worker.js:851`），因此不会把 GitHub 登录态带到 Worker 域。
- 响应头删除上游 CSP 后，Worker 没有为 HTML 响应设置自己的 CSP；对 `/tree/` 页面，GitHub 原有 CSP 的防护被移除。`applyCommonHeaders` 只补 `nosniff`、`referrer-policy`、`X-Frame-Options: DENY`（后两者/前者不能阻止页面内脚本执行）。
- 未发现 Worker 自身把不可信输入拼进 HTML 或改写 GitHub HTML；GitHub 对仓库名/README/Issue 内容有服务端转义与 CSP，但依赖上游不出 XSS 才能保证 Worker 源安全。

**攻击前提**

- 需要 GitHub 自身 HTML 存在可被利用的注入点（未发现），或与 SA-03 的 SVG/其他 raw 可执行内容组合。
- 单独的“删除 CSP”不构成可直接利用的 XSS；不把它夸大为独立漏洞。

**影响**

- 纵深防御削弱：若 GitHub HTML 出现 XSS 或第三方内容注入，Worker 同源会受影响；与 SA-03 同属“删除上游 CSP”的根因，可一并修。
- 原样反代页面中的绝对链接会指向 `github.com`，用户可能离开代理；这是可用性问题，不是安全问题。

**是否必须修改**：**建议随 SA-03 一起修（保留/补回 CSP）；单独不必紧急。**

**最小建议**

- 与 SA-03 共用方案：对 HTML 保留上游 CSP，或统一加 `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'`（需评估 GitHub 页面正常渲染所需资源，至少不应无条件删除上游 CSP）。
- 维持删除请求 Cookie / 响应 Set-Cookie 的现有做法（正确）。

---

### SA-12 · Info · Token 泄漏面核查 —— 未发现日志/错误泄漏 Token；上游权限元数据头会透传

**状态**：已核查，正面结论；无必须修改项。

**位置**

- `worker.js:119-122`（`makeErrorRes`）
- `worker.js:672-674`、`worker.js:854-856`（错误处理）
- `worker.js:531-609`（API 响应头透传）
- `worker.js:501-505`、`worker.js:810-814`

**核查结果**

- `makeErrorRes`：`console.error('[Worker Error]', err)` 只记录错误对象；生产模式返回通用 `Internal Server Error` 500，非生产才回 `err.stack || err.message` 502（`worker.js:119-122`）。未发现打印请求头或 Token 的代码路径；`console.warn`/`console.error` 仅打印缓存错误、tee 错误、代理错误对象，不包含 Authorization。
- `fetch` 失败时 `handleProxyFetch` 返回 `Proxy Error: ${err.message}`（`worker.js:854-856`），`err.message` 通常为网络错误/URL 信息，不含请求头；没有证据表明会回显 Token。502 响应可能暴露上游域名/URL，属于轻微信息泄露，不单列问题。
- 上游 API 响应头（包括 `x-oauth-scopes`、`x-accepted-oauth-scopes`、`x-ratelimit-*`、`x-github-*`）原样透传；`x-oauth-scopes` 会告诉匿名调用方 Classic Token 的 scope（如 `repo`），帮助其选择写接口。这不是 Token 本身，但属于权限元数据泄露；随 SA-01 收紧后影响消失，不需要单独改头。
- Artifact 403/404 的可读提示会区分“部署方配置了 GITHUB_TOKEN”与“未配置”（`worker.js:589-598`），暴露部署配置状态，但不含 Token；可接受。
- Token 仅从全局/环境变量读取并 `trim`（`worker.js:133-142`）；README 要求存 Secret（`README:30`），未硬编码在仓库中。正面。

**是否必须修改**：**否（无需单独改；随 SA-01 修复后元数据头暴露面自然收窄）。**

---

## 2. 正面发现（做得对的控制）

| # | 正面控制 | 证据 | 说明 |
|---|---|---|---|
| POS-01 | 调用方 Authorization 优先，部署方 Token 不覆盖调用方身份 | `worker.js:485-486`、`worker.js:501-505` | 只有 `!callerToken` 时才注入部署方 Token；调用方自带 Token 时不借用、不拦截。 |
| POS-02 | Authorization 仅发往 `api.github.com`，非 API 域初始与每跳重定向都剥离 | `worker.js:501-508`、`worker.js:808-814`、`worker.js:825`、`worker.js:838` | 初始请求非 API 直接 `delete('authorization')`；`headersForTarget` 每跳按 hostname 重新判断；跟随到 Azure/CDN 不会带 Token。 |
| POS-03 | 请求 Cookie 被删除，API/重定向/大文件/流式分支的 Set-Cookie 被删除 | `worker.js:481-483`、`worker.js:533`、`worker.js:656`、`worker.js:660`、`worker.js:842`、`worker.js:851` | 不把 GitHub 登录 Cookie 带给 Worker，也不把上游 Cookie 回写给用户（普通静态 200 分支遗漏见 SA-09）。 |
| POS-04 | 重定向白名单 + 最多 5 跳 + `redirect:'manual'`，非白名单 3xx 不跟随且去 body | `worker.js:820-844`、`worker.js:821`、`worker.js:833-835` | 不会变成任意 URL 的开放重定向代理；跟随 301/302/303/307/308 有次数上限。 |
| POS-05 | 主机/路径校验较严格，普通请求无法任意 SSRF | `worker.js:43-58`、`worker.js:367-369`、`worker.js:331-350`、`worker.js:70-77` | 只允许固定 GitHub 相关 host；`?q=` 跳转同时要求 `GITHUB_PATTERNS` 与 `ALLOWED_HOSTNAMES`；未匹配返回 404；不把任意 URL 当上游。 |
| POS-06 | API 缓存只在“调用方无 Authorization”时读写，且 API 键保留完整 query | `worker.js:429-432`、`worker.js:439`、`worker.js:713-724` | 防止不同调用方 Token 的结果在 Cache API 层互相混用；`per_page`/`page` 不撞键；仅 Release 列表缓存，其他 API `no-store`。 |
| POS-07 | 只对 GET 读写缓存，206 不写缓存，Range 命中路径有边界限制 | `worker.js:431`、`worker.js:446`、`worker.js:626-629`、`worker.js:176-280` | 不会误缓存 POST 结果；206 不进入 `cache.put`；缓存对象有 32MB 写入上限、64MB 单次切片上限。 |
| POS-08 | `releaseModeClient` 与历史列表未发现 DOM XSS/开放重定向 | `worker.js:938-941`、`worker.js:967-970`、`worker.js:1002-1006`、`worker.js:1051-1066`、`worker.js:2425-2427`、`worker.js:2455-2477` | 用户/上游数据走 `textContent`；`innerHTML` 仅模块内常量 SVG（`worker.js:870-871`）；`href` 经 `proxyUrl`/`targetUrl` 前缀同源 origin，`javascript:` 也会变成同源路径；外链 `target="_blank" rel="noopener"`。 |
| POS-09 | 基础安全响应头齐备 | `worker.js:79-83`、`worker.js:107-111` | `x-content-type-options: nosniff`、`referrer-policy: strict-origin-when-cross-origin`、`x-frame-options: DENY`；错误/普通响应都经 `applyCommonHeaders` 补齐。 |
| POS-10 | 错误响应生产模式不返回堆栈，未发现 Token 日志 | `worker.js:119-122`、`worker.js:672-674`、`worker.js:854-856` | 只记录错误对象，不回显请求头；502 的 `err.message` 未发现含 Token。 |
| POS-11 | `artifactPageDownloadUrl` 对 owner/repo 做 `encodeURIComponent` | `worker.js:764-774` | 防止路径段注入/穿越到其他 API 路径；只接受严格的 Actions artifact 页面格式。 |
| POS-12 | 对敏感配置使用 Secret，README 明确指引 | `README.md:30`、`worker.js:133-142` | Token 不在代码/URL 中，来自运行时 Secret/全局变量。 |

---

## 3. 不构成漏洞 / 合理取舍（避免误报）

1. **`releaseModeClient` 的 DOM sink**：`innerHTML` 仅用于两个模块内常量 SVG（`worker.js:870-871`、`worker.js:1056`、`worker.js:1066`），所有 Release 标题、正文、tag、文件名、大小、历史 URL 都经 `textContent`（`worker.js:967-970`、`worker.js:1232-1233`、`worker.js:2455-2471`）。`href` 均经 `proxyUrl`/`targetUrl` 拼成同源路径（`worker.js:938-941`、`worker.js:2425-2427`），不是直接赋上游 URL；`javascript:` 等 scheme 会被当作路径，不会执行。未发现 DOM XSS 或开放重定向。
2. **HTML 反代本身**：只反代 GitHub 自己的 `/tree/` 与裸仓库页面，不重写 HTML、不拼接不可信内容；未发现 Worker 引入的 HTML 注入。删除 CSP 的问题归 SA-03/SA-11，不单独算“HTML 反代漏洞”。
3. **静态 query 清空导致缓存投毒**：缓存键包含 host + path，攻击者只能影响自己控制的仓库/路径；未发现可覆盖其他仓库资源或让其他用户看到攻击者内容的路径。剩余风险是签名 URL 授权期被延长（SA-08），属于设计取舍，不是经典 cache poisoning。
4. **通配 CORS 是否“漏洞”**：作为公开下载代理，`*` 可能是刻意方便前端调用；但在部署方 Token 自动注入的前提下，它把服务端 Token 暴露给任意网页（SA-05），因此当前组合下必须收紧；若未来完全移除 Token 注入，可重新评估是否接受 `*`。
5. **限流为非原子/单机房**：对个人/小团队代理是零成本近似限流，作为防误用合理；但 README 不应把它描述成可依赖的全局防护，且不应与 Workers 每日额度混淆（SA-06）。
6. **删除 `clear-site-data`**：影响很小，属于上游站点清理指令在代理下的语义问题，不单独列漏洞。
7. **`referrer-policy: strict-origin-when-cross-origin`**：对同源/跨源都较合理，未发现泄漏签名 URL 的路径（签名在 query，严格来源策略跨源只发 origin）。
8. **502 回显 `err.message`**：可能包含上游 URL/网络错误信息，但未发现 Token 或内部密钥；属于轻微实现细节，不列必须修改。

---

## 4. 滥用与免费额度（集中说明）

| 维度 | 事实/判断 | 依据 |
|---|---|---|
| Workers Free 每日请求 | 100,000 次/账户/日，UTC 00:00 重置；超额 Error 1027 直到重置 | `cf-docs.md:37,54`；[Workers Limits](https://developers.cloudflare.com/workers/platform/limits/) |
| 计费口径 | 进入 Worker 即计数，Cache API 命中仍执行 Worker、仍计 1 次；浏览器强缓存不发请求才不计数 | `cf-docs.md:147-153`；`runtime-quota.md` F1/F3/F14；[Workers Pricing](https://developers.cloudflare.com/workers/platform/pricing/) |
| 本站限流 | 30 秒 300 次/IP，基于 Cache API，单机房、非原子、fail-open；OPTIONS 与缓存命中不计；多 IP/多机房/并发可绕过 | `worker.js:286-319`、`worker.js:329`、`worker.js:446-479`；`runtime-quota.md` RQ-04 |
| GitHub Token 配额 | Classic/fine-grained PAT 5,000 请求/小时（按用户计，不按调用者分）；所有匿名访客共用部署方 Token | [GitHub Rate limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api)；`README:34,101` |
| GitHub 匿名配额 | 未配置 Token 时所有访客共用 Cloudflare 出口 IP 的 60 请求/小时，易被他人用光 | `README:18,101`；GitHub 官方 rate limits |
| 攻击成本 | 攻击者无需凭据：`curl` 即可消耗 100k/日或 5,000/h；随机 query 绕过 Release 缓存；并发/多 IP/多机房绕过本站限流；浏览器端还可借任意网页发起（SA-05） | SA-01/05/06 代码路径 |
| 费用 | Free 计划超限不自动扣费，表现为 Error 1027/服务不可用；Paid 计划超额可能计费（单价见官方定价页） | [Workers Pricing](https://developers.cloudflare.com/workers/platform/pricing/)；`runtime-quota.md` F1 |
| 原生限流误解 | README L106 的“原生 Rate Limiting 全局共享”错误；WAF 计数按机房独立，Free 仅 1 条规则/10 秒计数与缓解；workers.dev 无自有 zone 可配 WAF | `runtime-quota.md` RQ-02；[Rate limiting rules](https://developers.cloudflare.com/waf/rate-limiting-rules/) |
| 缓解优先级 | 先修 SA-01（移除匿名通用 Token 能力），再改文档、加 Access/自有域 WAF；仅靠 `checkRateLimit` 不足 | 本报告 SA-01/SA-06 |

**给部署者的容量直觉**：一个单 IP 攻击者即使被本站限流挡住 300/30s，仍可用多 IP/多机房/并发突破，并在约 5 分钟内打满 5,000 次 Token 配额；Workers 每日 100k 也会被同等规模的无效请求耗尽。不要把“免费额度”当作安全预算。

---

## 5. 官方与外部引用

### GitHub 官方

- Scopes for OAuth apps（2026-12-19 抓取 HTTP 200，`repo` 定义原文）：<https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps>
- Rate limits for the REST API（PAT 5,000/h、未认证 60/h 等）：<https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api>
- Fine-grained PAT permissions（README 的 `Actions: Read-only` / `Contents: Read-only` 对应官方权限模型；本次未逐页抓取）：<https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens>

### Cloudflare 官方（沿用同队底稿，2026-12-19 抓取）

- Workers Limits：<https://developers.cloudflare.com/workers/platform/limits/>
- Workers Pricing（计费口径）：<https://developers.cloudflare.com/workers/platform/pricing/>
- Cache API：<https://developers.cloudflare.com/workers/runtime-apis/cache/>
- Request `cf` options（`cacheTtlByStatus` 覆盖源站缓存指令）：<https://developers.cloudflare.com/workers/runtime-apis/request/>
- WAF Rate limiting rules：<https://developers.cloudflare.com/waf/rate-limiting-rules/>
- Workers Rate Limiting binding：<https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/>
- Default cache behavior / Cache-Control：<https://developers.cloudflare.com/cache/concepts/default-cache-behavior/>、<https://developers.cloudflare.com/cache/concepts/cache-control/>

### raw SVG CSP 公开证据（第三方，非 GitHub 官方文档，本次未直连实测）

- edgar-bonet/test-svg-mime README：<https://github.com/edgar-bonet/test-svg-mime>（通过 raw 抓取 HTTP 200；说明 GitHub raw 以 `image/svg+xml` 发送 `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; sandbox`，脚本不执行）
- context.dev：<https://www.context.dev/blog/playwright-mcp-browser-evaluate-hangs>（作者 `curl -I` 确认 `raw.githubusercontent.com` 返回 CSP `sandbox`）

### 同队底稿

- `audit/evidence/cf-docs.md`（Cloudflare 官方事实与 URL）
- `audit/evidence/runtime-quota.md`（RQ-01、RQ-02、RQ-03、RQ-04、RQ-06、RQ-07、RQ-10；与本文 SA-06/07/09 交叉引用）

---

## 6. 审计限制与部署前验证清单

**未运行/未验证**

- 未部署 Worker，未发送任何真实 GitHub API 请求，未使用任何真实 Token，未进行攻击或压测。
- 本环境 shell 直连 `raw.githubusercontent.com` 失败（网络重置），因此 raw SVG 的当前上游响应头未直接实测；SA-03 的上游前提依赖公开资料。
- Workers 运行时是否允许 `http://` 子请求、是否实际按 `cacheTtlByStatus` 缓存 API 响应，均需在测试环境实测（SA-04/SA-07）。
- 未对 README 之外的官方页面逐字复核 fine-grained PAT 权限矩阵；`Actions: Read-only` / `Contents: Read-only` 的只读性质以 GitHub 权限模型与 README 自身描述为准。

**部署前最小验证（由部署方在测试环境做，不碰生产敏感数据）**

1. 匿名 `curl -i https://<worker>/api.github.com/user`：确认是否返回部署方身份（SA-01）；修复后应返回 401 或不再注入。
2. 匿名 `curl -i https://<worker>/http://api.github.com/user`：确认是否被升级为 HTTPS 或拒绝（SA-04）。
3. `curl -I https://<worker>/raw.githubusercontent.com/<public-repo>/<branch>/x.svg`：看返回头是否还带 CSP（SA-03）。
4. 带 Token A / 无 Token / 带 Token B 访问同一 Release URL，记录 `cf-cache-status`、`age` 与响应体（SA-07、SA-02）。
5. 用不同 IP/并发请求验证本站限流是否按预期（SA-06），并确认 Workers 每日请求计数包括缓存命中。
6. 检查 README L94/L105/L106 的表述是否已按 `runtime-quota.md` 修正（SA-06）。

---

*本文件仅记录只读审计结论；未修改 `worker.js`、`README.md` 或任何业务文件。*
