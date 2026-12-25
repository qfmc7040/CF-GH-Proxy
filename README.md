# CF-GH-Proxy
本项目是一个基于 Cloudflare Workers 的 Github 镜像代理工具。它能够中转 Github 项目请求，解决一些访问限制和加速访问的问题。

## 参考图(开关夜间模式）

![白](image/白.png)

![黑](image/黑.png)

## Worker 部署方法

视频教程：[使用赛博大善人代理GitHub下载](https://www.bilibili.com/video/BV1K5UizJErA/)

### 部署 Cloudflare Worker：

   - 在 [Cloudflare Worker](https://dash.cloudflare.com/) 控制台中创建一个新的 Worker。
   - 将 [worker.js](./worker.js) 的内容粘贴到 Worker 编辑器中。

### 配置 GITHUB_TOKEN（推荐）

不配置也能用，但匿名额度按 GitHub 看到的来源 IP 计算（通常为 60 次/小时）；Cloudflare 的出口可能被多人共享，额度可能被其他人用光。

1. 在 GitHub 建一个 Token：Settings → Developer settings → [Personal access tokens](https://github.com/settings/personal-access-tokens)。
   - **Classic token**（`Generate new token (classic)`）：只读公开数据一个 scope 都不用勾；要下载私有仓库的 Actions Artifacts，勾 `repo`。`repo` 是范围较广的 scope，覆盖私有仓库代码、Issue、Pull Request 等读写，不只是 Actions；优先使用下方 Fine-grained token 做最小授权。
   - **Fine-grained token**：这个 Token 能访问哪些仓库，就等于本代理能代理哪些仓库——两个部分共同决定，缺一不可：
     - `Repository access`：`Public Repositories`（只有公开仓库）/ `All repositories`（含私有仓库）/ `Only select repositories`（只放行勾选的那些仓库，公开私有都可以）。
     - `Permissions` → `Repositories` → Add permissions → `Actions: Read-only`（下载 Actions Artifacts 必需）；`Contents: Read-only` 用于读取私有仓库内容和 Release 元数据，但当前版本不保证能通过列表 UI 下载私有 Release 附件（该路径不会附带部署方 Token）。
     ![Fine-grained personal access tokens](image/Fine-grained%20personal%20access%20tokens.png)
   - 举例：只想放行一个私有仓库的构建产物，就选 `Only select repositories` 并勾那个仓库，再给 `Actions: Read-only`。此时其他仓库的 artifact 下载会被上游拒绝（404/403），本代理不再做公开性判断，完全按这个 Token 的实际权限走。



2. 在 Cloudflare 控制台 → Workers & Pages → 选中这个 Worker → Settings → Variables and Secrets → Add。Type 选 **Secret**，Variable name 填 `GITHUB_TOKEN`，Value 填 Token。

![cloudflare](image/cloudflare配置.png)

3. **点 Deploy 才会生效**，代码不用改。生效后，匿名调用方对 Release 列表（`/repos/{owner}/{repo}/releases`）和 artifact zip（`/repos/{owner}/{repo}/actions/artifacts/{id}/zip`）的 `GET`/`HEAD` 请求会使用该 Token 回源，配额按该 Token 提升到每小时 5,000 次（这是 GitHub PAT 配额，不是 Cloudflare Workers 额度）；其他匿名 GitHub API 请求不会借用该 Token。

取用顺序：调用方自己带 `Authorization` 就用调用方的，本代理不注入；只有调用方未带 `Authorization`、且请求是 Release 列表或 artifact zip 的 `GET`/`HEAD` 时，才使用部署方 `GITHUB_TOKEN`。这个头只会发给 `api.github.com`，不会发给 CDN 或其他下载域。目标 URL 和重定向目标只接受 HTTPS；显式 `http://` 会在回源前返回 400，不会发出上游请求或携带 Token。

## 构建标识与 /__version 接口

`worker.js` 与 `worker-change.js` 顶部都有构建标识常量 `BUILD_COMMIT`，仓库中默认是占位符 `xxxxxxxx`，不是有效的 Git 提交号。该常量不会自动跟随仓库或部署更新：每次部署前要手动把它改成**即将部署的提交**的完整 40 位 SHA，再重新部署；否则接口会原样返回 `xxxxxxxx` 或之前填入的旧提交号。

部署后可访问 `GET /__version` 核对线上代码的构建标识（若设置了 `CONFIG.PREFIX`，请求路径要带对应前缀）：

- 成功返回 `200`，`Content-Type: application/json; charset=utf-8`，`Cache-Control: no-store`，响应体为 `{"commit":"xxxxxxxx"}`（仓库默认的占位符值；填入实际提交号后返回对应值）。
- 仅支持 `GET` 和 `HEAD`：`HEAD` 返回相同的状态码与响应头、响应体为空；其他方法返回 `405 Method Not Allowed`，响应头 `Allow: GET, HEAD`。
- 接口只返回本文件里的常量，不经过 GitHub 代理，也不读写 Cache API，避免旧缓存影响版本判断。

## Release 列表模式

首页输入框下方有「Release 列表模式」开关（状态存在浏览器 localStorage，键名 `gh_proxy_release_mode`）。

- 开启后，按钮文字由 `Go` 变为 `获取列表`；输入 `github.com/owner/repo` 或 `owner/repo` 后提交，不再跳转，而是在浮窗里列出该仓库的 Release。
- 浮窗里每个 Release 显示 tag、标题、发布时间、作者和固定高度的更新说明阅读框（内容超出时在框内独立滚动，不带动外层弹窗）；附件区一行只显示一个文件，并按后缀归类为「Windows 安装包」「macOS 安装包」「Linux 安装包」「Android 安装包」「iOS 安装包」「源码」「校验与签名」「压缩包」「文档」「配置与数据」「脚本」「其他文件」，同类文件内再按后缀聚合，多分类时会显示带数量的分类筛选标签；每行完整显示文件名（不截断，过长自动换行，扩展名高亮）并在右侧标出后缀和大小，顶部汇总文件数量与总大小；附件与 tag 链接都按本代理格式改写后再打开。每页 20 条，滚到底部可「加载更多」，翻页失败时保留已加载内容并给出「重试」。
- 数据来自本代理的 `/api.github.com/repos/<owner>/<repo>/releases`，因此同样受 `per_page`、`page` 限制；额度取决于实际使用的身份：调用方自带 Token 用调用方的，未带且部署方配置了 `GITHUB_TOKEN` 时用部署方的，否则按匿名额度。额度耗尽时浮窗内会提示 `x-ratelimit-reset` 对应的恢复时间。
- 关闭开关后按钮恢复 `Go`，行为与之前完全一致。
- 明确指向具体文件的链接不会被拦截，仍按原方式下载或预览：`releases/download/...`、`archive/...`、`blob/...`、`raw/...`、`tags/...`、`info/...`、`git-...` 以及 `raw.githubusercontent.com`、`codeload.github.com`、`gist.githubusercontent.com`、`raw.github.com` 的子路径，和以常见压缩包/安装包后缀结尾的链接。
- 无法识别为仓库的输入也不会进入浮窗，按原有逻辑跳转。

## Actions Artifacts 下载

可以直接走本代理下载 GitHub Actions 的构建产物（artifact）：

```
/<你的 Worker 域名>/api.github.com/repos/{owner}/{repo}/actions/artifacts/{artifact_id}/zip
```

也可以直接把 `https://api.github.com/repos/.../actions/artifacts/.../zip` 粘进首页输入框。

**网页地址也能直接用**：GitHub Actions 页面里的 artifact 链接是
`https://github.com/{owner}/{repo}/actions/runs/{run_id}/artifacts/{artifact_id}`，
在网页上点「下载」是前端 JS 另发请求，这个地址本身拿不到文件。本代理会把这种地址自动 302 到对应的 API zip 路径，所以下面两种写法等价：

```
/<你的 Worker 域名>/https://github.com/{owner}/{repo}/actions/runs/{run_id}/artifacts/{artifact_id}
/<你的 Worker 域名>/https://api.github.com/repos/{owner}/{repo}/actions/artifacts/{artifact_id}/zip
```

跳转只换地址，不放宽校验：落地的 API zip 请求仍要过下面的总开关。

**可下载范围由 Token 的权限决定**：本代理不再按仓库公开性做任何拦截，也不再请求 `/repos/{owner}/{repo}` 预检。

- **谁的身份**：调用方**自带 `Authorization`** 时优先用它，本代理不注入也不拦截，能下什么完全由调用方自己的 Token 决定；没有带时，仅当请求是 Release 列表或 artifact zip 的 `GET`/`HEAD` 才使用部署方配置的 `GITHUB_TOKEN`，其他 API 请求不会借用该 Token。
- **能下什么**：完全由该 Token 的「仓库访问范围 + `Actions: Read` 权限」决定，Worker 不做可见性判断。公开仓库照常能下，私有仓库只要有权限也照样能下，没有任何额外限制。
- **文件字节是否经过本代理，取决于上游把下载指向哪个域**：这一跳由本代理的跟随白名单（`SAFE_REDIRECT_HOSTS` 与 `*.blob.core.windows.net` 等 Azure 下载域）决定。跳转目标在白名单内时，本代理跟随过去并把文件流式转发给你；不在白名单内时，本代理把上游那个 `302` 原样交还浏览器，由浏览器直接向 GitHub 的下载域取文件——这种情况下文件字节不经过本代理，本代理只负责给出地址。
- **权限不足时**：上游通常返回 `404`（GitHub 对无权访问的私有仓库返回 404，避免泄漏仓库是否存在），个别情况返回 `403`，artifact 过期也是 404。本代理保留原始状态码，只把响应体换成一句可读提示，说明「需要 Token 具备该仓库的 Actions 读取权限」，并指向本节；不会改写成 200，也不写入本项目 Cache API。
- **风险**：配置部署方 Token 后，Token 能访问的私有仓库 Release 列表元数据和 artifact，对所有知道这个 Worker 域名的人都是开放的。当前实现只对 Release 列表和 artifact zip 的 `GET`/`HEAD` 注入部署方 Token，其他匿名 API 请求不会借用；但请把 Token 范围压到最小——只要公开仓库就选 `Public Repositories`，要放行私有仓库就选 `Only select repositories` 逐一勾选。若 Token 还带 `Contents: Read-only`，匿名访客就能读取其有权限仓库的 Release 元数据，因此不要给不需要的私有仓库授权。

其他说明：

- 想整体关掉这个能力，把 `CONFIG.ARTIFACT_DOWNLOAD_ENABLED` 设为 `false`：artifact zip 请求直接返回 `403`，不转发上游。
- artifact 下载响应标 `BYPASS-API` + `no-store`，不写入本项目 Cache API；回源 `fetch` 层是否另行缓存见下方“缓存与限流”的说明。
- 8 MB 大文件策略（`CONFIG.CACHE_MAX_SIZE` / `CONFIG.LARGE_CACHE_TTL`，超过阈值的响应标 `STREAM-LARGE`）**只作用于非 `api.github.com` 的静态下载路径**，例如 Releases 附件、Archive 包、raw 文件。artifact zip 的请求恒为 `api.github.com`，在 API 分支就已返回，标记是 `BYPASS-API`，**不会**出现 `STREAM-LARGE`，所以 8 MB 这个阈值不影响 artifact 的下载行为。
- 重定向到 `*.blob.core.windows.net` 的下载链接只在 query 里带 SAS 签名，**不带** `Authorization`。该头在跟随 302 时会重新按目标域名剥离，不会随重定向泄漏给 Azure 或其他下载域。

## 页面反代与 codeload 路由

- **`/tree/` 目录页与裸仓库地址（`github.com/{owner}/{repo}`）现在会原样反代上游 HTML**：以前这类地址不在允许列表里，直接返回 `404`；现在按 `/<你的 Worker 域名>/https://github.com/{owner}/{repo}/tree/{branch}` 的写法就能打开页面。代价是页面里的链接（文件、Raw、Blame、Issues 等）仍是 `github.com` 的绝对地址，点进去就离开了本代理，只有手动再套上 Worker 域名才能继续走代理。所以这是「能看，不完整」的半可用能力，不要当成完整镜像。另外这类 HTML 走的是普通静态路径、没有短 TTL 特判：一旦被写进本项目 Cache API，默认按 7 天计，仓库刚推了新提交时页面上仍可能是旧的目录内容。
- **codeload 的 `refs/heads` 形式现在能正确路由**：此前正则用 `$` 锚结尾，`codeload.github.com/{owner}/{repo}/zip/refs/heads/main` 会被判成非 GitHub 地址直接 404；现在 `zip`、`tar.gz`、`legacy.*` 三种形式都允许后面再跟子路径，`github.com/{owner}/{repo}/archive/HEAD.zip` 的行为不变。

## 缓存与限流

- `api.github.com` 的响应默认不写入本项目 Cache API，直接回源并带 `Cache-Control: no-store`，避免拿到过期的 Star 数等数据。回源 `fetch` 的 `cf.cacheTtlByStatus` 现在只对非 API 目标传入正 TTL；`api.github.com` 不再传入正 TTL，避免在显式 Cache API 之外再形成一层 7 天的 API 缓存。这个改动不等于关闭所有 Cloudflare 缓存层：Cloudflare 默认缓存规则或未来配置是否仍会缓存 API 响应，当前未实测；本句只说明本项目代码不再主动给 API 设置正 TTL。
- 在本项目 Cache API 层，唯一例外是匿名公开的 Release 列表（`/repos/{owner}/{repo}/releases`）：仅当调用方未带 `Authorization` 且部署方未配置 `GITHUB_TOKEN` 时，才对它做 60 秒短缓存（`CONFIG.API_CACHE_TTL`，与 GitHub 自己响应头里的 `max-age=60` 对齐），响应头带 `x-cache-status: MISS-API`。配置了部署方 Token 时，Release 列表会使用该 Token 回源，但不读不写本项目 Cache API，仍标 `BYPASS-API`；其余 API 路径也不写入本项目 Cache API。回源层另见上一条。
- 调用方**自带 `Authorization`** 时既读不到也写不进这层缓存。只有调用方和部署方都没有 Token 时，匿名 Release 列表结果才会被写入；配置了部署方 `GITHUB_TOKEN` 时，Release 列表会使用该 Token 回源，但不读不写共享 API 缓存，避免有权限的私有 Release 元数据被缓存后由匿名访客读取。若从旧版本升级，旧版本已写入的 API 缓存条目仍可能按 60 秒 TTL 自然过期。
- 缓存键带完整查询参数（此前只取 pathname，导致 `?per_page=6` 与 `?per_page=2` 撞成同一个键、翻页与每页条数全部失效）。静态下载链接的签名参数仍由 `buildCacheKey` 内部清空，不会制造垃圾条目。缓存键最前面还带一个明文版本号（`CACHE_VERSION`，当前为 2，键形如 `https://cache.key.v2/{host}/{path}?{query}`）：以后要改缓存语义（比如再调 TTL 策略），把它 +1 后新请求不再命中本项目 Cache API 的旧键；旧条目仍会在各机房按 TTL 过期，不会立即删除，也不影响浏览器缓存或回源 `fetch` 缓存（若存在）。
- 命中缓存时，返回头使用当前配置重写的 API `Cache-Control`，不信任条目里存的旧值；但这只影响返回给客户端的头，不会缩短已写入 Cache API 条目的剩余寿命。要提前失效需递增 `CACHE_VERSION` 或等待 TTL。
- **可变 ref 的 raw 路径只缓存 300 秒**（`CONFIG.MUTABLE_REF_TTL`）。`raw.githubusercontent.com/{owner}/{repo}/{ref}/...` 里的 ref 若是分支名、`HEAD` 或短 sha，内容随时会变；用默认 7 天会把旧文件锁死在 CDN 上——插件市场按 `HEAD` 取 manifest，7 天缓存会让用户发版后仍看到旧的版本号。所以这类请求回源时传入 300 秒的 `cacheTtlByStatus`，响应头 `Cache-Control` 也设为 300 秒，命中缓存时返回头按当前配置重写为 300 秒；这不改变旧 Cache API 条目的剩余寿命，回源层是否按该 TTL 缓存也需实测。40 位 sha 与 `v1.2.3` 这类 tag 指向固定内容，仍按 7 天（`CONFIG.CACHE_TTL`）；archive 包、codeload 下载与大文件策略同样不受影响。
- **带 `no-cache` / `no-store` / `Pragma: no-cache` 的请求只在可变 ref 的 raw 路径上穿透本项目 Cache API**：这类请求跳过缓存查询直接回源，重新取到的内容仍会写回本项目 Cache API；正常大小的文件回源时标 `x-cache-status: MISS-REFRESH`（超过 8 MB 的大文件仍是 `STREAM-LARGE`，本来就不进缓存）。其他静态路径（Release 附件、archive 包、固定 sha 的 raw 文件、`/tree/` 页面等）即使带强刷头也照常命中本项目 Cache API——否则任何人加一个请求头就能无限消耗回源额度。这些路径没有强制刷新本项目 Cache API 的手段，只能等各自的 TTL 过期（默认 7 天）。
- 其他 GitHub 静态资源仍按原策略缓存，但**只缓存 8 MB 以内的响应**（`CONFIG.CACHE_MAX_SIZE`）。更大的文件直接流式回源，不写入本项目 Cache API：响应体 `tee()` 的两支共享背压，写缓存那一支慢会拖住发给客户端的那一支，大文件下载会被限速。这类响应头带 `x-cache-status: STREAM-LARGE`，可据此确认走的是直通路径。
- 超过 8 MB 的响应虽不写入本项目 Cache API，但会补一个 `Cache-Control: public, max-age=86400`（`CONFIG.LARGE_CACHE_TTL`）交给浏览器；如果浏览器复用本地缓存且不发请求，同一个文件重复下载可不必再经过 Worker。GitHub 的下载源是否发送 `Cache-Control` 需以实际响应头为准；若上游未提供有效缓存头，浏览器可能每次都会重新拉。
- 未配置 Token 时，GitHub 匿名 API 额度按来源 IP 计算，通常为 60 次/小时；在 Worker 里配置 `GITHUB_TOKEN` 后，仅 Release 列表和 artifact zip 的 `GET`/`HEAD` 回源按该 Token 提升到 5,000 次/小时（GitHub PAT 配额，不是 Cloudflare Workers 额度），其他匿名 API 请求仍按匿名额度计算，见上一节。
- 额度耗尽时 GitHub 返回 `403` 或 `429`，并附带 `x-ratelimit-remaining: 0` 与 `x-ratelimit-reset`（本代理原样透传）。页面只在 `x-ratelimit-remaining` 确实为 `0` 时提示「额度已用尽 + 恢复时间」；403 但仍有额度时，提示的是「仓库被禁用 / 触发二级限流 / 不允许匿名访问」这类真实原因，不再一律归咎于额度。
- 代理请求中，`Authorization` 头只会转发给 `api.github.com`；其他目标（包括 GitHub 的 CDN、Azure 下载域）会移除该头。跟随 302 重定向时每一跳都会重新按目标域名判断一次，不会因为源站是 `api.github.com` 就把 Token 带到跳转后的域名。调用方未带该头且 Worker 配置了 `GITHUB_TOKEN` 时，只有 Release 列表和 artifact zip 的 `GET`/`HEAD` 由 Worker 补上，调用方自带的 Token 优先级更高；其他匿名 API 路径不会使用部署方 Token。目标 URL 和重定向目标只接受 HTTPS；显式 `http://` 会在回源前返回 400，不会发送 Token。
- 支持 `release-assets.githubusercontent.com`、`github-releases.githubusercontent.com` 等 GitHub Release 下载直链（它们此前不在允许列表里，粘贴直链会 404）。
- 首页 HTML 也带 `Cache-Control: public, max-age=3600`（`CONFIG.INDEX_TTL`）。首页是纯静态模板，但只有浏览器直接复用本地缓存且不发出网络请求时，这次访问才不触发 Worker；普通刷新可能重新验证并进入 Worker，即使命中本项目 Cache API 也仍会执行 Worker 并计入 Workers 请求额度，不能笼统地说“刷新不触发 Worker”或“直接省每日请求额度”。缓存后改了首页样式，老访客最长要等 1 小时才看到新版本，改版期间可临时把该项调成 0。
- 本站限流只统计需要回源、且未命中本项目 Cache API 的请求；命中本项目 Cache API 的请求不占用本站回源限流，但仍会执行 Worker，并照计 Cloudflare Workers 请求额度。限流键为 IP + 30 秒固定窗口，每 IP 每机房近似 300 次；它是非原子的近似值，异常时放行，不是全局硬限制。Cloudflare 原生 WAF Rate Limiting 是另一套机制：Free 仅 1 条规则，仅按 IP 计数，固定 10 秒计数 + 10 秒缓解，按机房独立（同一地理位置的机房组除外），不是全局共享；能否在 `workers.dev` 上配置需以账户实际能力为准，也不保证节省 Workers 请求额度。
- 带 `Range` 的请求也会先查本项目 Cache API：若缓存里已有完整对象，直接从缓存切片返回 `206`，不再回源（响应头 `x-cache-status: HIT-RANGE`）。起点偏移超过 32 MB、单次切片超过 64 MB、缓存对象经过 gzip 压缩、或请求是多段 Range 时，仍走回源。把 `CONFIG.RANGE_CACHE_ENABLED` 设为 `false` 即可整体关闭该行为。`If-Range` 与缓存版本不匹配时按 RFC 返回完整 `200`。

# 致谢
[gh-proxy](https://github.com/hunshcn/gh-proxy)、[jsproxy](https://github.com/EtherDream/jsproxy/)、[CF-Workers-GitHub](https://github.com/cmliu/CF-Workers-GitHub/)、[CF-GitHub-Proxy](https://github.com/hubporg/CF-GitHub-Proxy)
