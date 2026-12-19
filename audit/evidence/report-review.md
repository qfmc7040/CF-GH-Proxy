# 最终报告复核记录（t6）

## 1. 结论

**结论：通过（修正 1 处额度表事实错误后）。**

- 复核对象：`audit/cloudflare-free-tier-audit.md`（以下称“最终报告”）。
- 对照材料：`worker.js`、`README.md`、`audit/evidence/cf-docs.md`、`audit/evidence/runtime-quota.md`、`audit/evidence/security-abuse.md`、`audit/evidence/verification.md`。
- 审计基准：`82ad75619d3740298bf6d9e54c1c7d2d8985a833`；复核期间未修改业务文件、未部署、未向线上发送测试请求。
- 复核发现 1 项需要修正的事实错误：最终报告 §4.1 “子请求与 Cache API 操作”一行把 Paid 的 **Cache API 操作**上限 1,000 写在了“Paid 上限”位置，容易误读为 Paid 总子请求上限。已按负责人指示改写为 Free/Paid 两套子请求上限与两套 Cache API 操作上限，当前报告已修正。
- 除该处外，未发现需要阻塞交付的事实错误、严重遗漏或违反任务约束的问题。

**修正后的报告 SHA-256：** `0568E4B1CB3376A9FF5D6A3B11E873E6E9E78F5847226D570E6E6FB7F0803B27`  
**复核所依据的 verification.md SHA-256：** `71DB505379AD83F2D696569B1698A2A0E74D09DA87222818F930B8B8B876C3CF`

## 2. 额度表专项复核

### 2.1 复核结论

Cloudflare 官方 Limits 页当前列出的 Workers 子请求上限是：

| 计划 | 每次 Worker 调用的子请求上限 | 每次 Worker 调用的 Cache API 操作上限 |
| --- | ---: | ---: |
| Free | 50 | 50 |
| Paid | 10,000 | 1,000 |

关键区别：

1. **子请求（subrequests）**：Free 为 50，Paid 为 10,000。Paid 的 10,000 是总子请求上限，不是 Cache API 操作上限。
2. **Cache API 操作（cache operations）**：Free 为 50，Paid 为 1,000。官方说明计数对象是每请求的 `put()`、`match()`、`delete()`，并明确“shares the same quota as subrequests (`fetch()`）”。
3. 因此，把 Paid 写成“上限 1,000 个”而不说明这是 Cache API 操作数，会与 Paid 子请求上限 10,000 混淆；同时必须写明两者共用配额，不能把 10,000 个子请求与 1,000 次 Cache API 操作说成可以相加的两份额度。

官方依据：

- [Cloudflare Workers Limits — Subrequests](https://developers.cloudflare.com/workers/platform/limits/#subrequests)：当前页面列出 Free 50、Paid 10,000（可配置至 10M）个子请求/调用。
- [Cloudflare Workers Limits — Cache API limits](https://developers.cloudflare.com/workers/platform/limits/#cache-api-limits)：Free 50、Paid 1,000 次 `put()`/`match()`/`delete()` 调用/请求；原文明确 “This shares the same quota as subrequests (`fetch()`）”。
- [Cloudflare Workers Pricing](https://developers.cloudflare.com/workers/platform/pricing/)：计费按进入 Worker 的请求，Cache API 命中不会绕过 Worker 执行。

### 2.2 最终报告的修正

最终报告 §4.1 原句的问题是把 Paid 的 Cache API 操作数放在“Paid 上限”位置，未明确区分“子请求”和“Cache API 操作”。已改为：

- Free：每次调用最多 50 个子请求；Cache API 的 `put`/`match`/`delete` 最多 50 次/请求。
- Paid：默认 10,000 个子请求/调用（可配置至 10M）；Cache API 操作最多 1,000 次/请求。
- 明确写出 Cache API 操作与 `fetch` 子请求共用同一配额，避免被读成两份额度或把 Paid 子请求上限写成 1,000。

该修正只影响报告文字，不改变审计结论。

## 3. 复核范围与逐项检查

### 3.1 报告结构与交付约束

- 报告为中文，按“摘要 → 范围/方法 → 代码与额度机制 → 发现 → README 核对 → 优先级 → 可优化点 → 验证 → 引用”组织，满足“有官方引用、按优先级排序、只保留必要修改建议”的目标。
- 报告只新增 `audit/cloudflare-free-tier-audit.md`（及证据文件），未修改 `worker.js`、`README.md`、配置或部署状态。
- 报告明确区分“已确认 / 需实测 / 条件性 / 仅观察”，没有把未执行的线上测试写成已通过。
- 241 个 Markdown 相对链接全部可解析；未发现缺失文件或越界行号锚点。

### 3.2 关键事实复核

| 关键结论 | 复核结果 | 依据 |
| --- | --- | --- |
| Cache API 命中仍进入 Worker、仍计 Workers 请求，不能靠它省每日 100k 请求额度 | 成立 | `worker.js:434-479` 使用 `caches.default.match` 后仍由 Worker 返回；官方 Pricing 明确 Worker 在缓存前运行，缓存请求仍计入；官方 Cache API 文档说明需显式 `put()`，没有自动绕过 Worker 的语义 |
| 只有浏览器复用本地缓存且不发网络请求时才不产生新的 Worker 请求 | 成立（机制推断，报告已标注边界） | 浏览器缓存与边缘缓存分层；报告未把该推断伪装成官方逐字原文 |
| `workers.dev` 已不存在官方 Cache API 限制 | 报告采用“旧限制已移除、仍建议实测”的克制表述 | 当前官方 Cache API 页已无该限制，历史文档提交可佐证；报告未把“可实测”写成“已实测” |
| Free 原生 WAF Rate Limiting 为 1 条规则、固定 10 秒计数/10 秒缓解、按机房而非全局 | 成立 | 官方 WAF Rate Limiting 文档的 Free 计划限制；报告同时区分了 WAF 与 Workers Rate Limiting binding |
| Workers Logs Free 为 0.5 GB/天、7 天保留、单条 256 KB | 成立 | 官方 Workers Logs / Observability 文档；报告区分 Paid 的 50 GB/账期与 5 TB/日硬上限 |
| `cf.cacheTtlByStatus` 是 Cache API 之外的第二层缓存路径，可能绕过版本与身份隔离 | 作为 High 潜在风险成立，报告正确标注需实测 | `worker.js:420-425` 中 `cacheable = !isApiTarget`，但 `cacheTtl` 对所有目标都进入后续 `fetch` 选项；官方文档未给出 `cacheEverything:false`、`cacheTtlByStatus`、Authorization、workers.dev 组合的确定结论 |
| 部署方 Token 可被匿名调用者借去访问任意 `api.github.com` 路径/方法 | 成立 | `worker.js:51`、`420-432`、`486`、`501-505`、`517-526`、`605-609`；报告给出的正向白名单与只读限制是直接修复 |
| 私有 Release 元数据可能进入共享缓存并被匿名读取 | 成立（条件性，需 Token 能读私有库） | `worker.js:431-432` 只检查调用方无 Authorization，`535-554` 使用部署方 Token 的响应写入 `caches.default`，`446-475` 对后续匿名命中直接返回 |
| raw SVG 删除 CSP 后可能形成同源脚本执行 | 代码行为已确认，浏览器利用与上游响应头需实测 | `worker.js:847-851` 删除 CSP；第三方关于 raw.githubusercontent.com 的 CSP 证据在报告中明确标为未直连线索，未冒充官方原文 |
| README 的额度、限流、缓存失效表述存在多处误导 | 成立 | 报告 §6 逐条区分实现 bug、文档过时、说法误导与正确项，并给出最小改写方向 |

### 3.3 发现台账与必要性

最终报告的 V-01 至 V-16 覆盖了 `verification.md` 的统一台账，并保留：

- 严重度与优先级：V-01 为 Critical；V-02、V-03 为 High；V-04 为 Medium 但因一行协议校验即可消除而列 P0；V-07 为 High 潜在、先隔离后实测；V-12 为 Low 但成本极低列 P1；V-09、V-10 为文档修正；V-05、V-08、V-11、V-13、V-14、V-15 为接受现状、观察或降级项。
- 必要性与成本：V-05 的 CORS 通配不单独升级为 P0/P1，理由是 Origin 白名单可被 curl 绕过，真正的风险来自 V-01；V-08 的近似限流保留为合理取舍，不要求引入 Durable Objects；V-14 的 Azure 通配未证实可利用，保持不改；V-15 的资源阈值未发现确定超限，先实测。
- 被驳回或降级的泛化建议：不强制全局强一致限流、不强制新增日志/框架/依赖、不把所有静态路径的 `cacheTtlByStatus` 立即删除（仅 API 目标先隔离）、不把 Workers 新 Caching 当作免费请求方案、不把 HTML 反代本身当作独立漏洞。

### 3.4 README 最终判定

报告 §6 对 README 92–107 行的判定与源码一致：

- **实现 bug / 实现缺口**：V-01 通用 Token 注入、V-02 私有 Release 共享缓存、V-03 无条件去 CSP、V-04 接受明文 HTTP API、V-12 缺少 `.catch` 与 Cookie 透传。
- **文档过时或说法误导**：L105 “刷新”措辞、L106 把本站 300/30 秒限流说成全局且不占额度、L100 对上游 Cache-Control 的推断、L96 对缓存头重写的因果说明、L36/103 安全承诺过强。
- **正确项**：L92 关于 Cache API 的基本描述（限本层）、L93 的 60 秒 API 缓存策略（在安全边界修复后）、L95 版本仅影响 Cache API 层、L99 仅缓存 GET/成功响应与 32 MB 条件、L101–L102 的 GitHub 官方额度、L103 的限流与匿名 API 策略、L107 的大文件缓存。
- **需实测后再定**：L24 私有附件路径是否能在浏览器 UI 正常下载、L100 上游是否实际发送 Cache-Control、workers.dev 与 Cache API/原生 WAF 的具体组合。

### 3.5 可优化点

报告 §9 单列 O-01 至 O-05，均写明现状、优化做法、预期收益、成本/风险、是否现在做：

- O-01：V-02 修复后再为公开仓库保留 Release 列表缓存；当前不建议先做，避免重新引入私有数据共享。
- O-02：API 缓存统一到单层，去掉 API 目标的正回源 TTL；仅 API 目标现在做，与 V-07 同步，不重复计数为独立修复。
- O-03：启用 Workers Logs 观察已有 warn/error；建议公开部署时开启，不要求先增加大量日志代码。
- O-04：为缓存命中增加 `If-Modified-Since`；P2 可选，现代浏览器通常同时支持 ETag，收益需日志证明。
- O-05：公开/团队部署使用 Access 或自有域 WAF 做入口防护；条件性建议，会改变访问定位，不能替代 V-01/V-02 修复。

这些项目有代码行或官方文档依据，没有被写成已确认缺陷，也没有被塞入纯风格重构或改变项目定位的大改造。

### 3.6 官方引用核验

- 报告引用的 Cloudflare 页面覆盖 Pricing、Workers Limits、Cache API、Workers Caching、Cache-Control、Default Cache Behavior、WAF Rate Limiting、Workers Logs/Observability、Cache Purge；每条均标注访问日期 2026-12-19。
- 免费版与付费版分开：Free 100k 请求/日、CPU 10 ms、128 MB、50 子请求、50 Cache API 操作；Paid 20 美元/月、10,000 子请求、1,000 Cache API 操作、30 秒 CPU 默认等；报告未把 Paid 的新 Workers Caching 命中免 CPU 套到 Cache API。
- 未把推理写成官方原文：对 workers.dev 限制移除、Cache API 命中计费、`cf.cacheTtlByStatus` 组合行为、浏览器刷新、原生 WAF 与 Worker 时间关系，报告分别使用了“官方原则 + 推断/需实测”的限定语。
- 官方 URL 均带访问日期；第三方 raw CSP 证据明确标为未直连线索，未作为官方事实。

## 4. 剩余风险与交付判断

本复核未执行部署、线上请求、真实 Token 调用或压力测试；因此 V-03 的浏览器实际可利用性、V-07 的跨身份缓存命中、V-16 的私有附件实际流程仍需在隔离测试环境验证。报告已把这些列为验证项而非已确认事实，交付边界正确。

**最终判断：通过。** 报告已修正唯一的额度表事实错误，结构、证据、优先级、可优化点与限制声明均达到任务要求，可作为最终审计报告交付。
