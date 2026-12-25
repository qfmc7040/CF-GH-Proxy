// @ts-nocheck
// 单文件 Cloudflare Worker：caches.default、FetchEvent、GITHUB_TOKEN 等运行时全局
// 没有随包类型声明，开 checkJs 会产生大量与运行行为无关的报错，故整文件跳过类型检查。
'use strict'

const CONFIG = {
    PREFIX: '/',
    CACHE_TTL: 604800,
    // 可变 ref（分支名、HEAD、短 sha 等）的 raw 路径只做短缓存：分支头随时会前进，
    // 7 天的边缘缓存会把旧文件锁死在 CDN 上。不可变 ref（40 位 sha、v1.2.3 形式的
    // tag）与大文件/archive 仍按 CACHE_TTL。
    MUTABLE_REF_TTL: 300,
    // 超过此大小不写边缘缓存。响应体 tee 的两支共享背压，写缓存那一支慢会
    // 拖住发给客户端的那一支，大文件下载会因此被限速（实测尤以 Release 资产明显）。
    CACHE_MAX_SIZE: 8 * 1024 * 1024,
    RATE_LIMIT_WINDOW: 30,
    // 只统计回源请求（缓存命中不计数），约 10 req/s/IP。
    RATE_LIMIT_MAX: 300,
    IS_PRODUCTION: true,
    // 置为 false 即回源处理 Range 请求。
    RANGE_CACHE_ENABLED: true,
    // 起点过靠后要丢弃的前缀太多，超过此值改走回源。
    RANGE_CACHE_MAX_SKIP: 32 * 1024 * 1024,
    // 单次切片上限，避免把超大对象读进内存。
    RANGE_CACHE_MAX_BYTES: 64 * 1024 * 1024,
    // 首页 HTML 允许浏览器强缓存：命中时请求不再发到 Worker，也不占用每日请求额度。
    // 改了首页样式后，老访客最长要等这么久才能看到新版本，改版期间可临时调成 0。
    INDEX_TTL: 3600,
    // api.github.com 只对 Release 列表做短缓存，量级取 GitHub 自己响应头里的 60 秒。
    API_CACHE_TTL: 60,
    // 超过 CACHE_MAX_SIZE 的大文件不写边缘缓存，但让浏览器自己存一份。
    LARGE_CACHE_TTL: 86400,
    // Actions Artifacts 下载总开关：设为 false 时 artifact zip 请求直接 403，不转发上游。
    // 保持 true（默认）时本代理不做仓库可见性判断：能下载哪些仓库完全由部署方
    // GITHUB_TOKEN 的仓库访问范围与 Actions 读权限决定，权限不足由上游返回 403/404。
    ARTIFACT_DOWNLOAD_ENABLED: true,
}

// 缓存语义版本号：改缓存语义时 +1，可让旧条目立即失效。
// buildCacheKey 把它拼进缓存键最前面，升级后旧键不再命中，旧条目靠 TTL 自然过期。
const CACHE_VERSION = 2

// 构建标识占位符：仓库默认 xxxxxxxx，不是有效提交号；部署前替换为线上代码对应 Git 提交的完整 40 位 SHA。
// 未替换时 /__version 会原样返回 xxxxxxxx；替换后返回填写的值。
const BUILD_COMMIT = 'xxxxxxxx'

const GITHUB_PATTERNS = [
    /^(?:https?:\/\/)?github\.com\/.+?\/.+?\/(?:releases|archive|tags|info|git-)\/.*$/i,
    /^(?:https?:\/\/)?github\.com\/.+?\/.+?\/(?:blob|raw)\/.*$/i,
    // 仓库文件树页面与裸仓库页面：原样反代 HTML，不加跳转、不改写页面里的绝对链接。
    /^(?:https?:\/\/)?github\.com\/.+?\/.+?\/tree(?:\/.*)?$/i,
    /^(?:https?:\/\/)?github\.com\/[^/?#]+\/[^/?#]+\/?(?:\?.*)?$/i,
    /^(?:https?:\/\/)?raw\.(?:githubusercontent|github)\.com\/.+?\/.+?\/.+?\/.+$/i,
    /^(?:https?:\/\/)?gist\.(?:githubusercontent|github)\.com\/.+?\/.+?\/.+$/i,
    /^(?:https?:\/\/)?api\.github\.com\/.*$/i,
    /^(?:https?:\/\/)?codeload\.github\.com\/.+?\/.+?\/(?:tar\.gz|zip|legacy\.[^/?#]+)(?:\/.*)?$/i,
    /^(?:https?:\/\/)?objects\.githubusercontent\.com\/.*$/i,
    /^(?:https?:\/\/)?github\.githubassets\.com\/.*$/i,
    /^(?:https?:\/\/)?(?:copilot|actions)\.githubusercontent\.com\/.*$/i,
    /^(?:https?:\/\/)?release-assets\.githubusercontent\.com\/.*$/i,
    /^(?:https?:\/\/)?github-releases\.githubusercontent\.com\/.*$/i,
]

const SAFE_REDIRECT_HOSTS = new Set([
    'objects.githubusercontent.com', 'github-releases.githubusercontent.com',
    'release-assets.githubusercontent.com', 'raw.githubusercontent.com',
    'gist.githubusercontent.com', 'codeload.github.com',
    'github.githubassets.com', 'copilot.githubusercontent.com',
    'actions.githubusercontent.com',
])

const AZURE_BLOB_SUFFIXES = ['.blob.core.windows.net', '.azureedge.net']

const ALLOWED_HOSTNAMES = [
    'github.com', 'raw.githubusercontent.com', 'raw.github.com',
    'gist.githubusercontent.com', 'gist.github.com', 'api.github.com',
    'codeload.github.com', 'objects.githubusercontent.com',
    'github.githubassets.com', 'copilot.githubusercontent.com',
    'actions.githubusercontent.com',
    'release-assets.githubusercontent.com', 'github-releases.githubusercontent.com',
]

const SECURITY_HEADERS = {
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'strict-origin-when-cross-origin',
    'x-frame-options': 'DENY',
}

const CORS_HEADERS = {
    'access-control-allow-origin': '*',
    'access-control-expose-headers': '*',
}

const PREFLIGHT_RESP = new Response(null, {
    status: 204,
    headers: { 
        ...CORS_HEADERS, 
        ...SECURITY_HEADERS,
        'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS',
        'access-control-allow-headers': 'Content-Type, Authorization, Accept, X-Requested-With, Range',
        'access-control-max-age': '1728000',
    },
})

const IGNORED_QUERY_PARAMS = new Set([
    'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content',
    'ga_source', 'ga_medium', 'ga_campaign',
    'ref',
])

function applyCommonHeaders(headersObj) {
    for (const [k, v] of Object.entries(CORS_HEADERS)) headersObj.set(k, v)
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) headersObj.set(k, v)
    return headersObj
}

function makeRes(body, status = 200, headers = {}) {
    const resHeaders = new Headers(headers)
    applyCommonHeaders(resHeaders)
    return new Response(body, { status, headers: resHeaders })
}

// 构建信息接口：只返回本文件注入的提交号，不读写缓存，避免旧值残留。
function serveVersion(req) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
        return makeRes(JSON.stringify({ error: 'Method Not Allowed' }), 405, {
            'content-type': 'application/json; charset=utf-8',
            'allow': 'GET, HEAD',
            'cache-control': 'no-store',
        })
    }
    return makeRes(req.method === 'HEAD' ? null : JSON.stringify({ commit: BUILD_COMMIT }), 200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
    })
}

function makeErrorRes(err) {
    console.error('[Worker Error]', err)
    return makeRes(CONFIG.IS_PRODUCTION ? 'Internal Server Error' : (err.stack || err.message), CONFIG.IS_PRODUCTION ? 500 : 502)
}

function newUrl(urlStr) {
    try {
        if (!urlStr.startsWith('http')) urlStr = 'https://' + urlStr
        return new URL(urlStr)
    } catch { return null }
}

// 部署方可在 Worker 里配置 GITHUB_TOKEN 变量/Secret，用它替代匿名额度。
// Service Worker 格式下绑定挂在全局作用域；typeof 对未声明的标识符不会抛错。
function serverGithubToken() {
    try {
        if (typeof GITHUB_TOKEN === 'string' && GITHUB_TOKEN.trim()) return GITHUB_TOKEN.trim()
    } catch (e) { /* 未配置 */ }
    try {
        if (typeof env === 'object' && env && typeof env.GITHUB_TOKEN === 'string' && env.GITHUB_TOKEN.trim()) {
            return env.GITHUB_TOKEN.trim()
        }
    } catch (e) { /* 未配置 */ }
    return ''
}

// 只解析单段 Range；多段或语法错误返回 null 由调用方回源，起点越界返回 unsatisfiable。
function parseRangeHeader(header, total) {
    if (!header || !Number.isFinite(total) || total <= 0) return null

    const match = /^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/i.exec(header)
    if (!match) return null

    const rawStart = match[1]
    const rawEnd = match[2]
    if (!rawStart && !rawEnd) return null

    if (!rawStart) {
        const suffix = parseInt(rawEnd, 10)
        if (!Number.isFinite(suffix) || suffix <= 0) return null
        const start = Math.max(total - suffix, 0)
        return { start, end: total - 1, length: total - start }
    }

    const start = parseInt(rawStart, 10)
    if (!Number.isFinite(start) || start < 0) return null
    if (start >= total) return { unsatisfiable: true }

    let end = rawEnd ? parseInt(rawEnd, 10) : total - 1
    if (!Number.isFinite(end)) return null
    if (end >= total) end = total - 1
    if (end < start) return null

    return { start, end, length: end - start + 1 }
}

// 边读边丢弃前缀切出 [start, end]，峰值内存只与单个 chunk 相关。
function sliceCachedResponse(cached, range) {
    const reader = cached.body.getReader()
    let offset = 0
    let sent = 0

    return new ReadableStream({
        async pull(controller) {
            try {
                while (sent < range.length) {
                    const { done, value } = await reader.read()
                    if (done) {
                        controller.close()
                        return
                    }

                    const chunkStart = offset
                    offset += value.byteLength

                    if (offset <= range.start) continue

                    const from = Math.max(range.start - chunkStart, 0)
                    const to = Math.min(range.end + 1 - chunkStart, value.byteLength)
                    if (to <= from) continue

                    const piece = value.subarray(from, to)
                    sent += piece.byteLength
                    controller.enqueue(piece)

                    if (sent >= range.length) {
                        controller.close()
                        reader.cancel().catch(() => {})
                        return
                    }
                }
                controller.close()
            } catch (err) {
                controller.error(err)
            }
        },
        cancel(reason) {
            return reader.cancel(reason)
        },
    })
}

// 缓存命中且是完整对象时直接切出 206；返回 null 表示应回源。
function serveRangeFromCache(req, cached, dynamicCors, cacheTtl) {
    // 301/302 也会被写进缓存，它们的 body 是空的，不能切片。
    if (cached.status !== 200 || !cached.body) return null
    // 压缩过的字节偏移和客户端语义不一致，宁可回源。
    if (cached.headers.get('content-encoding')) return null

    const totalRaw = cached.headers.get('content-length')
    if (!totalRaw || !/^\d+$/.test(totalRaw)) return null
    const total = parseInt(totalRaw, 10)
    if (!Number.isFinite(total) || total <= 0) return null

    const buildHitHeaders = () => {
        const headers = new Headers(cached.headers)
        // 可变 ref 的短 TTL 在切片命中时同样生效。
        if (cacheTtl > 0) headers.set('cache-control', `public, max-age=${cacheTtl}`)
        headers.set('x-cache-status', 'HIT')
        applyCommonHeaders(headers)
        for (const [k, v] of Object.entries(dynamicCors)) headers.set(k, v)
        return headers
    }

    // If-Range 不匹配说明缓存版本已不是客户端要的，按 RFC 返回完整 200。
    const ifRange = req.headers.get('if-range')
    if (ifRange) {
        const cachedEtag = cached.headers.get('etag')
        const cachedLastModified = cached.headers.get('last-modified')
        const matched = (cachedEtag && ifRange === cachedEtag) ||
                        (cachedLastModified && ifRange === cachedLastModified)
        if (!matched) {
            const headers = buildHitHeaders()
            headers.set('x-cache-status', 'HIT-IF-RANGE-MISS')
            return new Response(cached.body, { status: 200, headers })
        }
    }

    const range = parseRangeHeader(req.headers.get('range'), total)
    if (!range) return null

    if (range.unsatisfiable) {
        const headers = buildHitHeaders()
        headers.set('x-cache-status', 'HIT-RANGE-416')
        headers.set('content-range', `bytes */${total}`)
        headers.delete('content-length')
        return new Response(null, { status: 416, headers })
    }

    // 起点太靠后（要丢弃大量前缀）或切片太长时回源，不占请求生命周期的 I/O。
    if (range.start > CONFIG.RANGE_CACHE_MAX_SKIP || range.length > CONFIG.RANGE_CACHE_MAX_BYTES) {
        return null
    }

    const headers = buildHitHeaders()
    headers.set('x-cache-status', 'HIT-RANGE')
    headers.set('accept-ranges', 'bytes')
    headers.set('content-range', `bytes ${range.start}-${range.end}/${total}`)
    headers.set('content-length', String(range.length))

    return new Response(sliceCachedResponse(cached, range), { status: 206, headers })
}

function isSafeAzureRedirect(hostname) {
    return AZURE_BLOB_SUFFIXES.some(suffix => hostname.endsWith(suffix))
}

async function checkRateLimit(req, event) {
    try {
        const ip = req.headers.get('cf-connecting-ip') || 'unknown'
        const now = Math.floor(Date.now() / 1000)
        const windowKey = `rl:${ip}:${Math.floor(now / CONFIG.RATE_LIMIT_WINDOW)}`
        const cacheKey = `https://cache.internal/rate-limit/${windowKey}`
        const cache = caches.default
        
        const cacheReq = new Request(cacheKey, { method: 'GET' })
        const cached = await cache.match(cacheReq)
        
        let currentCount = 0
        if (cached) {
            currentCount = parseInt(await cached.text(), 10) || 0
        }

        if (currentCount >= CONFIG.RATE_LIMIT_MAX) {
            const retryAfter = (Math.floor(now / CONFIG.RATE_LIMIT_WINDOW) + 1) * CONFIG.RATE_LIMIT_WINDOW - now
            return makeRes(JSON.stringify({ error: 'Rate limit exceeded', retry_after: retryAfter }), 429, {
                'content-type': 'application/json; charset=utf-8', 
                'retry-after': String(retryAfter),
            })
        }

        event.waitUntil(cache.put(cacheReq, new Response(String(currentCount + 1), {
            headers: { 'cache-control': `public, max-age=${CONFIG.RATE_LIMIT_WINDOW}` }
        })).catch(e => console.warn('Rate limit cache update failed:', e)))
        
        return null
    } catch (e) { 
        console.warn('Rate limit bypass due to error:', e)
        return null 
    }
}

addEventListener('fetch', e => {
    e.respondWith(fetchHandler(e).catch(makeErrorRes))
})

async function fetchHandler(e) {
    const req = e.request
    const urlObj = new URL(req.url)
    
    if (req.method === 'OPTIONS') return PREFLIGHT_RESP

    let path = urlObj.searchParams.get('q')
    
    if (path) {
        const normalizedPath = path.replace(/^\//, '').replace(/^https?:\/+/, 'https://')
        const patternMatch = GITHUB_PATTERNS.some(p => p.test(normalizedPath))
        let hostnameMatch = false
        try { 
            hostnameMatch = ALLOWED_HOSTNAMES.includes(new URL(normalizedPath).hostname.toLowerCase()) 
        } catch {}
        
        // 网页版 artifact 地址不能直接下载，先换成 API zip 再做正常代理跳转。
        const artifactZip = artifactPageDownloadUrl(normalizedPath)
        if (artifactZip) {
            return Response.redirect('https://' + urlObj.host + CONFIG.PREFIX + artifactZip, 302)
        }

        if (patternMatch && hostnameMatch) {
            return Response.redirect('https://' + urlObj.host + CONFIG.PREFIX + normalizedPath, 301)
        }
        return makeRes('Blocked: Invalid redirect target.', 403)
    }

    let rawPath = urlObj.pathname
    if (CONFIG.PREFIX !== '/' && rawPath.startsWith(CONFIG.PREFIX)) {
        rawPath = rawPath.slice(CONFIG.PREFIX.length)
    }
    path = rawPath.replace(/^\//, '').replace(/^https?:\/+/, 'https://')

    // 构建标识必须在其他路由之前判断，避免被当作代理目标或首页。
    if (path === '__version') return serveVersion(req)

    if (!path) return serveIndex()

    // 网页版 artifact 地址（GITHUB_PATTERNS 不认这种形状），302 到对应的 API zip。
    const artifactZipTarget = artifactPageDownloadUrl(path)
    if (artifactZipTarget) {
        return Response.redirect('https://' + urlObj.host + CONFIG.PREFIX + artifactZipTarget, 302)
    }

    if (GITHUB_PATTERNS.some(p => p.test(path))) {
        return proxyRequest(e, req, path)
    }

    return makeRes(JSON.stringify({ error: 'Not Found', message: 'Only GitHub URLs are supported.' }), 404, {
        'content-type': 'application/json; charset=utf-8'
    })
}

const RAW_HOSTNAMES = new Set(['raw.githubusercontent.com', 'raw.github.com'])

// 40 位十六进制 sha 与形如 v1.2.3 的 tag 指向固定内容，视为不可变 ref；
// 分支名、HEAD、短 sha 等都会随仓库推进而变化，视为可变 ref。
function isMutableRef(ref) {
    if (!ref) return false
    if (/^[0-9a-f]{40}$/i.test(ref)) return false
    if (/^v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/i.test(ref)) return false
    return true
}

// raw.githubusercontent.com/{owner}/{repo}/{ref}/{path} 的 ref 段（第三段）；
// 不是 raw 路径或段数不足（没有 ref）时返回 null。
// 注意：带斜杠的分支名会被解析成多段，此时第三段本身也是可变值，判定方向仍然正确。
function rawRefOf(urlObj) {
    if (!urlObj || !RAW_HOSTNAMES.has(urlObj.hostname.toLowerCase())) return null
    const segments = urlObj.pathname.split('/').filter(Boolean)
    if (segments.length < 3) return null
    return segments[2]
}

function isMutableRawUrl(urlObj) {
    const ref = rawRefOf(urlObj)
    if (ref === null) return false
    return isMutableRef(ref)
}

// 调用方要求强刷：浏览器 Ctrl+R 带 no-cache，部分客户端用 no-store 或 Pragma。
function requestsStrongRefresh(req) {
    const cacheControl = (req.headers.get('cache-control') || '').toLowerCase()
    const pragma = (req.headers.get('pragma') || '').toLowerCase()
    return cacheControl.includes('no-cache') || cacheControl.includes('no-store') ||
        pragma.includes('no-cache')
}

async function proxyRequest(e, req, pathname) {
    try {
        // 用完整 href 还原目标 URL：避免 pathname 解码签名参数中的斜杠，query 原样转发。
        const requestUrl = new URL(req.url)
        const targetPath = requestUrl.href.slice(requestUrl.origin.length + CONFIG.PREFIX.length)
        const targetUrl = targetPath.startsWith('http') ? targetPath : `https://${targetPath}`
        const urlObj = newUrl(targetUrl)
        if (!urlObj) return makeRes('Invalid target URL', 400)
        // 显式 http:// 不进入回源、不读取或注入 Token；所有目标统一要求 HTTPS。
        if (urlObj.protocol !== 'https:') return makeRes('Only HTTPS targets are allowed', 400)

        const isApiTarget = urlObj.hostname.toLowerCase() === 'api.github.com'
        const readOnlyMethod = req.method === 'GET' || req.method === 'HEAD'
        const artifactTarget = artifactDownloadTarget(urlObj)
        const artifactReadOnly = !!artifactTarget && readOnlyMethod
        const releaseListReadOnly = isApiTarget && readOnlyMethod && isCacheableApiPath(urlObj)
        const serverToken = isApiTarget ? serverGithubToken() : ''
        const readOnlyTokenTarget = artifactReadOnly || releaseListReadOnly
        const cacheable = !isApiTarget
        // 可变 ref 的 raw 路径（分支名/HEAD/短 sha）单独一套缓存策略：短 TTL，且
        // 调用方要求强刷时直接回源。不可变 ref 与大文件/archive 仍用 CACHE_TTL。
        const mutableRawTarget = cacheable && isMutableRawUrl(urlObj)
        const cacheTtl = mutableRawTarget ? CONFIG.MUTABLE_REF_TTL : CONFIG.CACHE_TTL
        // 回源 fetch 的 cacheTtlByStatus 只给非 API 目标：api.github.com 不传正 TTL，
        // 避免在显式 Cache API 之外再形成一层不受 60 秒 TTL/Authorization 约束的缓存。
        const upstreamCacheOptions = isApiTarget
            ? { cacheEverything: false }
            : { cacheEverything: false, cacheTtlByStatus: { "200-299": cacheTtl } }
        // 只有可变 ref 的 raw 路径允许 no-cache 穿透：其他静态路径即使带 no-cache
        // 也继续命中缓存，避免被当成无限消耗回源额度的手段。
        const bypassCache = mutableRawTarget && requestsStrongRefresh(req)
        // 调用方自带 Authorization 时不读也不写 API 缓存：同一个 URL 对不同身份
        // 可能返回不同数据；部署方 Token 会用于匿名 Release 列表，也不能把它返回的
        // 结果写进共享缓存（V-02）。只有两端都没有 Token 的匿名公开列表才缓存。
        const apiCacheable = isApiTarget && req.method === 'GET' &&
            !req.headers.get('authorization') && !serverToken && isCacheableApiPath(urlObj)

        const cache = caches.default
        // 必须用完整目标 URL（含 query）：buildCacheKey 收到的若只是 pathname，
        // api.github.com/repos/o/r/releases?per_page=10 与 ?per_page=100 会撞成同一个键，
        // 后到的请求直接拿到别人的分页结果。静态资产的 search 由 buildCacheKey 内部清空，
        // 签名参数不会因此产生垃圾条目。
        const cacheKey = buildCacheKey(urlObj.href)
        // 同理，getDynamicCorsHeaders 靠 query 里的 token 判断私有资源，也要完整 URL。
        const dynamicCors = getDynamicCorsHeaders(req, urlObj.href)

        const isRangeRequest = !!req.headers.get('range')
        const rangeCacheEnabled = CONFIG.RANGE_CACHE_ENABLED !== false

        if ((cacheable || apiCacheable) && req.method === 'GET' && (!isRangeRequest || rangeCacheEnabled) && !bypassCache) {
            const cached = await cache.match(cacheKey)
            if (cached) {
                if (isRangeRequest) {
                    const rangeHit = serveRangeFromCache(req, cached, dynamicCors, mutableRawTarget ? CONFIG.MUTABLE_REF_TTL : 0)
                    if (rangeHit) return rangeHit
                } else {
                    const clientEtag = req.headers.get('if-none-match')
                    const cachedEtag = cached.headers.get('etag')

                    if (clientEtag && clientEtag === cachedEtag) {
                        const headers = new Headers({ ...dynamicCors, ...SECURITY_HEADERS, 'etag': cachedEtag, 'x-cache-status': 'HIT-304' })
                        return new Response(null, { status: 304, headers })
                    }

                    const hitHeaders = new Headers(cached.headers)
                    // API 命中时用当前配置重写缓存时长，不信任条目里存的 Cache-Control：
                    // 旧版本部署（或误判分支）写进去的长 max-age 会把这个键锁死很久，
                    // 与 API_CACHE_TTL 的 60 秒语义冲突。
                    if (isApiTarget) hitHeaders.set('cache-control', `public, max-age=${CONFIG.API_CACHE_TTL}`)
                    // 可变 ref 命中时也按当前配置重写：条目里可能存着旧版本写下的长 max-age。
                    else if (mutableRawTarget) hitHeaders.set('cache-control', `public, max-age=${CONFIG.MUTABLE_REF_TTL}`)
                    hitHeaders.set('x-cache-status', 'HIT')
                    applyCommonHeaders(hitHeaders)
                    for (const [k, v] of Object.entries(dynamicCors)) hitHeaders.set(k, v)

                    return new Response(cached.body, { status: cached.status, headers: hitHeaders })
                }
            }
        }

        // 限流放在缓存查询之后：命中缓存不计额度，也省掉两次 Cache API 往返。
        const rateLimited = await checkRateLimit(req, e)
        if (rateLimited) return rateLimited

        const reqHdrNew = new Headers(req.headers)
        reqHdrNew.delete('cookie')
        reqHdrNew.delete('host')

        // 调用方自带的 Authorization 始终优先，也不借用部署方 Token。
        const callerToken = reqHdrNew.get('authorization')

        // Actions Artifacts 下载总开关：关掉时直接拒绝，不转发上游、不写缓存。
        // 打开时不做仓库可见性判断——私有仓库能否下载只取决于所用 Token 的权限。
        if (artifactTarget && CONFIG.ARTIFACT_DOWNLOAD_ENABLED === false) {
            return makeRes(JSON.stringify({
                error: 'Forbidden',
                message: 'Artifact downloads are disabled on this proxy. Set CONFIG.ARTIFACT_DOWNLOAD_ENABLED to true to enable them.',
            }), 403, {
                'content-type': 'application/json; charset=utf-8',
                'cache-control': 'no-store',
            })
        }

        if (isApiTarget) {
            // 部署方 Token 只用于匿名调用方的 Release 列表和 artifact zip 只读请求
            //（GET/HEAD），避免 Cloudflare 共享出口 IP 把匿名额度用光；其他 API 路径、
            // 非白名单端点和写方法不注入，否则部署方凭据会变成公开的通用 GitHub API 代理能力。
            if (!callerToken && serverToken && readOnlyTokenTarget) {
                reqHdrNew.set('authorization', 'Bearer ' + serverToken)
            }
        } else {
            reqHdrNew.delete('authorization')
        }
        const rangeHeader = req.headers.get('range')
        if (rangeHeader) {
            reqHdrNew.set('range', rangeHeader)
        }

        // trail 用来拿最后一跳的 URL：只有 api.github.com 自己给出的 403/404 才可能是
        // Token 权限问题，Azure 下载域的错误属于签名失效之类，不能套这段文案。
        const trail = {}
        const response = await handleProxyFetch(urlObj, {
            method: req.method, 
            headers: reqHdrNew, 
            redirect: 'manual',
            body: req.body,
            cf: upstreamCacheOptions
        }, 0, trail)
        const finalUrl = trail.finalUrl

        // handleProxyFetch 内部已递归跟随安全重定向（见 handleProxyFetch），
        // 只有非安全目标才会以 3xx 返回，因此这里不再重复处理重定向。
        if (isApiTarget) {
            const apiHeaders = new Headers(response.headers)
            apiHeaders.delete('set-cookie')

            if (apiCacheable && response.ok && response.body) {
                // 只缓存调用方和部署方都没有 Token 的匿名 Release 列表结果；
                // 命中分支会用当前请求的 Origin 重写 CORS 头，所以存进去的副本去掉 allow-origin 与 vary。
                const cacheHeaders = new Headers(apiHeaders)
                cacheHeaders.delete('access-control-allow-origin')
                cacheHeaders.delete('vary')
                cacheHeaders.set('cache-control', `public, max-age=${CONFIG.API_CACHE_TTL}`)

                applyCommonHeaders(apiHeaders)
                for (const [k, v] of Object.entries(dynamicCors)) apiHeaders.set(k, v)
                apiHeaders.set('cache-control', `public, max-age=${CONFIG.API_CACHE_TTL}`)
                apiHeaders.set('x-cache-status', 'MISS-API')

                try {
                    const [forClient, forCache] = response.body.tee()
                    e.waitUntil(cache.put(cacheKey, new Response(forCache, {
                        status: response.status,
                        headers: cacheHeaders
                    })).catch(err => console.warn('Cache API response failed', err)))
                    return new Response(forClient, { status: response.status, headers: apiHeaders })
                } catch (teeErr) {
                    console.warn('API tee failed:', teeErr)
                }
            }

            // artifact 下载的 403/404 多半是 Token 权限不足（GitHub 对无权访问的私有仓库
            // 返回 404，避免泄漏存在性）。状态码原样透传，只在响应体里补一句可读提示；
            // 三个前提缺一不可：
            //   1. 最终响应确实来自 api.github.com —— 下载产物会 302 到 Azure Blob，
            //      那里的 403（签名过期等）不是权限问题，不能套这段文案；
            //   2. 不是限流 —— 一级限流带 x-ratelimit-remaining: 0，二级限流带 retry-after，
            //      两种情况都保持上游原样；
            //   3. 调用方没自带 Token —— 否则判定用的是调用方自己的凭据，轮不到我们解释。
            const rateLimited = response.headers.get('retry-after') !== null ||
                response.headers.get('x-ratelimit-remaining') === '0'
            const fromGithubApi = !!finalUrl && finalUrl.hostname === 'api.github.com'
            if (artifactReadOnly && !callerToken && fromGithubApi && !rateLimited &&
                (response.status === 403 || response.status === 404)) {
                let upstream = ''
                let upstreamType = ''
                try {
                    upstreamType = response.headers.get('content-type') || ''
                    upstream = await response.text()
                } catch (e) { /* 读不到就只给提示 */ }
                const deniedHeaders = new Headers(response.headers)
                deniedHeaders.delete('content-encoding')
                deniedHeaders.delete('content-length')
                deniedHeaders.set('content-type', 'application/json; charset=utf-8')
                deniedHeaders.set('x-cache-status', 'BYPASS-API')
                deniedHeaders.set('cache-control', 'no-store')
                applyCommonHeaders(deniedHeaders)
                for (const [k, v] of Object.entries(dynamicCors)) deniedHeaders.set(k, v)
                // 本代理可能压根没配 Token（匿名访问），所以文案要按 serverGithubToken()
                // 的实际情况分两种，不能一口咬定是「部署方 Token 权限不足」。
                const tokenHint = serverToken
                    ? 'The GITHUB_TOKEN configured on this proxy has no access to this repository. ' +
                      "Check that token's Repository access and Actions: Read-only permission (see README)."
                    : 'This proxy has no GITHUB_TOKEN configured, so the request reached GitHub anonymously. ' +
                      'Anonymous access only covers public repositories. Configure a token with the needed ' +
                      'Repository access and Actions: Read-only permission (see README).'
                const deniedBody = {
                    error: response.status === 404 ? 'Not Found' : 'Forbidden',
                    message: 'GitHub rejected this artifact download, or the artifact no longer exists. ' + tokenHint,
                }
                // 只回显上游 JSON 片段：XML/HTML（例如 Azure 的错误页）塞进 JSON 对调用方
                // 没有价值，还容易把下载域的问题误读成权限问题。
                if (upstreamType.includes('json')) deniedBody.upstream = upstream.slice(0, 300)
                return new Response(JSON.stringify(deniedBody), { status: response.status, headers: deniedHeaders })
            }

            apiHeaders.set('x-cache-status', 'BYPASS-API')
            apiHeaders.set('cache-control', 'no-store')
            applyCommonHeaders(apiHeaders)
            for (const [k, v] of Object.entries(dynamicCors)) apiHeaders.set(k, v)
            return new Response(response.body, { status: response.status, headers: apiHeaders })
        }

        if (!response.ok && response.status !== 304 && response.status !== 206) {
            const errHeaders = new Headers(response.headers)
            applyCommonHeaders(errHeaders)
            for (const [k, v] of Object.entries(dynamicCors)) errHeaders.set(k, v)
            return new Response(response.body, { status: response.status, headers: errHeaders })
        }

        if (req.method === 'GET' && (response.status === 200 || response.status === 206)) {
            const contentLength = parseInt(response.headers.get('content-length') || '0', 10)
            
            const finalHeaders = new Headers(response.headers)
            finalHeaders.delete('set-cookie')
            applyCommonHeaders(finalHeaders)
            for (const [k, v] of Object.entries(dynamicCors)) finalHeaders.set(k, v)

            if (response.status === 206) {
                finalHeaders.set('x-cache-status', 'RANGE-BYPASS')
                return new Response(response.body, { status: 206, headers: finalHeaders })
            }

            const shouldCache = contentLength > 0 && contentLength <= CONFIG.CACHE_MAX_SIZE
            if (shouldCache && response.body) {
                finalHeaders.set('Cache-Control', `public, max-age=${cacheTtl}`)
                finalHeaders.set('x-cache-status', bypassCache ? 'MISS-REFRESH' : 'MISS')
                
                try {
                    const [forClient, forCache] = response.body.tee()
                    
                    e.waitUntil(cache.put(cacheKey, new Response(forCache, {
                        status: response.status,
                        headers: finalHeaders
                    })).catch(err => console.warn('Cache API static response failed', err)))
                    
                    return new Response(forClient, { status: response.status, headers: finalHeaders })
                } catch (teeErr) {
                    console.error('Tee failed:', teeErr)
                    finalHeaders.set('x-cache-status', 'BYPASS-TEE-ERROR')
                    return new Response(response.body, { status: response.status, headers: finalHeaders })
                }
            } else if (contentLength > CONFIG.CACHE_MAX_SIZE) {
                // 大文件不写边缘缓存（tee 会拖慢下载），但让浏览器自己存一份：
                // 重复下载直接命中本地缓存，不再经过 Worker。GitHub 的下载源本身
                // 不发 Cache-Control，没有这一行浏览器每次都会重新拉。
                finalHeaders.set('cache-control', `public, max-age=${CONFIG.LARGE_CACHE_TTL}`)
                finalHeaders.set('x-cache-status', 'STREAM-LARGE')
                return new Response(response.body, { status: response.status, headers: finalHeaders })
            } else {
                finalHeaders.set('x-cache-status', 'STREAM')
                return new Response(response.body, { status: response.status, headers: finalHeaders })
            }
        }

        const missHeaders = new Headers(response.headers)
        missHeaders.set('x-cache-status', 'BYPASS')
        applyCommonHeaders(missHeaders)
        for (const [k, v] of Object.entries(dynamicCors)) missHeaders.set(k, v)
        
        return new Response(response.body, { status: response.status, headers: missHeaders })

    } catch (err) {
        console.error('Proxy Error:', err)
        return makeErrorRes(err)
    }
}

// 缓存键统一带上 CACHE_VERSION：版本号放在键的最前面，改缓存语义时 +1 即可让
// 全部旧键立即失效。原始 host 与 path/query 原样保留，不做二次编码。
function cacheKeyRequest(url) {
    const rest = url.href.slice(url.origin.length)
    return new Request(`https://cache.key.v${CACHE_VERSION}/${url.host}${rest}`, { method: 'GET' })
}

function buildCacheKey(pathname) {
    try {
        const url = newUrl(pathname)
        if (!url) throw new Error('Invalid URL')
        
        const STATIC_HOSTS = [
            'raw.githubusercontent.com',
            'raw.github.com',
            'codeload.github.com',
            'objects.githubusercontent.com',
            'github-releases.githubusercontent.com',
            'release-assets.githubusercontent.com',
            'github.githubassets.com'
        ]
        
        const isStaticAsset = STATIC_HOSTS.includes(url.hostname) || 
                              /\/releases\/download\//.test(url.pathname) ||
                              /\/archive\//.test(url.pathname) ||
                              /\/blobs\//.test(url.pathname)

        if (isStaticAsset) {
            const cleanUrl = new URL(url.href)
            cleanUrl.search = '' 
            cleanUrl.hash = ''
            cleanUrl.hostname = cleanUrl.hostname.toLowerCase()
            return cacheKeyRequest(cleanUrl)
        }

        const NO_SIMPLIFY = [
            /^api\.github\.com$/, 
            /^gist\.(?:githubusercontent|github)\.com$/, 
        ]
        
        const isNoSimplify = NO_SIMPLIFY.some(p => p.test(url.hostname) || p.test(url.pathname))
        
        if (isNoSimplify) {
            const cleanUrl = new URL(url.href)
            cleanUrl.hostname = cleanUrl.hostname.toLowerCase()
            return cacheKeyRequest(cleanUrl)
        }

        const cleanUrl = new URL(url.href)
        cleanUrl.hash = ''
        cleanUrl.hostname = cleanUrl.hostname.toLowerCase()
        
        const params = new URLSearchParams(cleanUrl.search)
        const newParams = new URLSearchParams()
        
        const keys = Array.from(params.keys()).sort()
        
        for (const key of keys) {
            if (IGNORED_QUERY_PARAMS.has(key)) continue
            
            const values = params.getAll(key)
            for (const val of values) {
                newParams.append(key, val)
            }
        }
        
        cleanUrl.search = newParams.toString()
        
        return cacheKeyRequest(cleanUrl)
    } catch { 
        return new Request(`https://fallback.v${CACHE_VERSION}.invalid/${pathname}`, { method: 'GET' }) 
    }
}

// 只给 API 里"列表型、可容忍几十秒延迟"的路径开短缓存。
// Release 列表每次打开页面都会打一次 api.github.com，匿名额度只有 60 次/小时。
function isCacheableApiPath(urlObj) {
    try {
        return /^\/repos\/[^/]+\/[^/]+\/releases\/?$/i.test(urlObj.pathname)
    } catch { return false }
}

// Actions Runs 页面里的 artifact 链接：
// github.com/{owner}/{repo}/actions/runs/{run_id}/artifacts/{artifact_id}
// 网页上的下载按钮是 JS 调 API，地址本身不能直接下载。这里换成对应的 API zip
// 路径并 302 过去，粘贴网页地址也能直接下载。
function artifactPageDownloadUrl(path) {
    try {
        const m = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([^/]+)\/([^/]+)\/actions\/runs\/\d+\/artifacts\/(\d+)\/?$/i.exec(path)
        if (!m) return null
        const owner = encodeURIComponent(decodeURIComponent(m[1]))
        const repo = encodeURIComponent(decodeURIComponent(m[2]))
        return `https://api.github.com/repos/${owner}/${repo}/actions/artifacts/${m[3]}/zip`
    } catch {
        return null
    }
}

// Actions Artifacts 下载路径：/repos/{owner}/{repo}/actions/artifacts/{id}/zip
// 纯路径识别，不做任何可见性判定：只用来挂 ARTIFACT_DOWNLOAD_ENABLED 总开关、
// 以及给权限不足的拒绝响应补可读提示。能否下载由上游按 Token 权限决定。
function artifactDownloadTarget(urlObj) {
    try {
        if (urlObj.hostname.toLowerCase() !== 'api.github.com') return null
        const m = /^\/repos\/([^/]+)\/([^/]+)\/actions\/artifacts\/[^/]+\/zip\/?$/i.exec(urlObj.pathname)
        if (!m) return null
        return { owner: decodeURIComponent(m[1]), repo: decodeURIComponent(m[2]) }
    } catch {
        return null
    }
}

function getDynamicCorsHeaders(req, targetUrl) {
    try {
        const url = newUrl(targetUrl)
        if (url && (url.hostname === 'api.github.com' || url.searchParams.has('token'))) {
            const origin = req.headers.get('origin')
            if (origin) {
                return { 
                    'access-control-allow-origin': origin, 
                    'access-control-expose-headers': '*', 
                    'vary': 'Origin' 
                }
            }
            return { 'access-control-expose-headers': '*' }
        }
    } catch {}
    return { ...CORS_HEADERS }
}

// Authorization 只允许发给 api.github.com：跟随 302 到 Azure Blob 等下载域时
// 必须重新算一次，否则部署方 PAT 会被一起发出去，也会和 SAS 鉴权打架。
function headersForTarget(urlObj, init) {
    const headers = new Headers(init.headers || {})
    if (urlObj.hostname.toLowerCase() !== 'api.github.com') headers.delete('authorization')
    return { ...init, headers }
}

// trail 是可选的回传容器（调用方传 {} 进来）：每次真正发请求前把当前跳的 URL 写进
// trail.finalUrl，跟随重定向时原样透传。调用方据此判断「这个响应是不是 GitHub API
// 自己给的」，避免把 Azure Blob 下载域的 403/404 误读成 Token 权限问题。
// 老调用点不传 trail 也照常工作，只是拿不到 finalUrl。
async function handleProxyFetch(urlObj, init, redirectCount, trail) {
    if (redirectCount > 5) return makeRes('Too many redirects', 508)
    // 重定向同样只能落到 HTTPS，避免安全域名的 http 跳转把 Authorization 明文带出。
    if (urlObj.protocol !== 'https:') return makeRes('Only HTTPS targets are allowed', 400)
    
    try {
        if (trail) trail.finalUrl = urlObj
        const res = await fetch(urlObj.href, headersForTarget(urlObj, init))
        
        if ([301, 302, 303, 307, 308].includes(res.status)) {
            const location = res.headers.get('location')
            if (!location) return res
            
            const nextUrl = new URL(location, urlObj.href)
            
            const isSafe = SAFE_REDIRECT_HOSTS.has(nextUrl.hostname) || 
                           GITHUB_PATTERNS.some(p => p.test(nextUrl.href)) || 
                           isSafeAzureRedirect(nextUrl.hostname)
            
            if (isSafe) {
                return handleProxyFetch(nextUrl, init, redirectCount + 1, trail)
            }
            
            const safeHeaders = new Headers(res.headers)
            safeHeaders.delete('set-cookie')
            applyCommonHeaders(safeHeaders)
            return new Response(null, { status: res.status, headers: safeHeaders })
        }
        
        const resHdrNew = new Headers(res.headers)
        resHdrNew.delete('content-security-policy')
        resHdrNew.delete('clear-site-data')
        resHdrNew.delete('x-frame-options')
        resHdrNew.delete('set-cookie')
        
        return new Response(res.body, { status: res.status, headers: resHdrNew })
    } catch (err) { 
        return makeRes('Proxy Error: ' + err.message, 502) 
    }
}

const ICON_SUN = `<svg class="icon-sun" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32l1.41 1.41M2 12h2m16 0h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" stroke-linecap="round"/></svg>`
const ICON_MOON = `<svg class="icon-moon" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12.79A9 9 0 1111.21 3 7 7 0 0021 12.79z" stroke-linecap="round" stroke-linejoin="round"/></svg>`
const ICON_GITHUB = `<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82a7.4 7.4 0 012-.27c.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0016 8c0-4.42-3.58-8-8-8z"/></svg>`
const ICON_GLOBE = `<svg fill="none" stroke="currentColor" stroke-width="1.8" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.5 3.8 5.6 3.8 9S14.5 18.5 12 21c-2.5-2.5-3.8-5.6-3.8-9S9.5 5.5 12 3z"/></svg>`
const ICON_CLOCK = `<svg fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" stroke-linecap="round" stroke-linejoin="round"/></svg>`
const ICON_ARROW = `<svg fill="none" stroke="currentColor" stroke-width="2.5" viewBox="0 0 24 24" aria-hidden="true"><path d="M13 5l7 7-7 7M5 5l7 7-7 7" stroke-linecap="round" stroke-linejoin="round"/></svg>`

// Release 列表模式的前端脚本。以源码形式注入页面（toString），避免在模板字符串里转义正则。
function releaseModeClient() {
    var LS_KEY = 'gh_proxy_release_mode';
    var PER_PAGE = 20;
    var ASSET_ICONS = {
        package: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 1.5l5.8 3.2v6.6L8 14.5l-5.8-3.2V4.7z"/><path d="M2.2 4.7L8 7.9l5.8-3.2M8 7.9v6.6"/></svg>',
        archive: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.25 5.25h11.5v8.25H2.25z"/><path d="M1.5 2.5h13v2.75h-13zM6.25 8h3.5"/></svg>',
        android: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.25 7h7.5v5.25h-7.5zM5.5 7a2.5 2.5 0 015 0M6.25 11.5v2M9.75 11.5v2M4.25 8.25H2.75v2.75h1.5M11.75 8.25h1.5v2.75h-1.5"/><path d="M5.1 4.1L4.4 3.3M10.9 4.1l.7-.8"/></svg>',
        verify: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 1.75l5 1.9v4.1c0 3-2 5.1-5 6.5-3-1.4-5-3.5-5-6.5V3.65z"/><path d="M5.5 7.9l1.8 1.8 3.3-3.5"/></svg>',
        source: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5.5 4.5L2 8l3.5 3.5M10.5 4.5L14 8l-3.5 3.5M9.2 2.75L6.8 13.25"/></svg>',
        doc: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 1.75h5l3 3v9.5H4z"/><path d="M9 1.75v3h3M5.75 8h4.5M5.75 10.5h4.5"/></svg>',
        config: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.25 3.25h11.5v9.5H2.25z"/><path d="M4.5 6h7M4.5 8.5h4.5M4.5 11h2.5"/></svg>',
        script: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5.5 4.75L2.25 8l3.25 3.25M10.5 4.75L13.75 8l-3.25 3.25M9 3.25L7 12.75"/></svg>',
        other: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 1.75h5l3 3v9.5H4z"/><path d="M9 1.75v3h3"/></svg>'
    };
    var ASSET_CATEGORY_ICONS = {
        'Windows 安装包': 'package',
        'macOS 安装包': 'package',
        'Linux 安装包': 'package',
        'Android 安装包': 'android',
        'iOS 安装包': 'android',
        '压缩包': 'archive',
        '校验与签名': 'verify',
        '源码': 'source',
        '文档': 'doc',
        '配置与数据': 'config',
        '脚本': 'script',
        '其他文件': 'other'
    };
    var SOURCE_ASSET_RE = /(?:^|[-_.])(?:source|src)(?:[-_.]|$)/i;
    var ASSET_RULES = [
        { cat: 'Windows 安装包', exts: ['exe', 'msi', 'msix', 'msixbundle', 'appx', 'appxbundle'] },
        { cat: 'macOS 安装包', exts: ['dmg', 'pkg', 'mpkg'] },
        { cat: 'Linux 安装包', exts: ['deb', 'rpm', 'appimage', 'snap', 'flatpak', 'nupkg'] },
        { cat: 'Android 安装包', exts: ['apk', 'aab'] },
        { cat: 'iOS 安装包', exts: ['ipa'] },
        { cat: '源码', exts: ['src'] },
        { cat: '校验与签名', exts: ['sha256', 'sha512', 'sha1', 'md5', 'sig', 'asc', 'pem', 'crt', 'cer', 'sbom', 'intoto.jsonl', 'blockmap'] },
        { cat: '压缩包', exts: ['zip', 'tar', 'gz', 'tgz', 'bz2', 'xz', 'zst', '7z', 'rar', 'lz', 'lzma', 'lz4', 'cab'] },
        { cat: '文档', exts: ['md', 'markdown', 'txt', 'pdf', 'doc', 'docx', 'rtf', 'html', 'htm', 'epub'] },
        { cat: '配置与数据', exts: ['json', 'jsonl', 'yaml', 'yml', 'toml', 'xml', 'csv', 'tsv', 'ini', 'cfg', 'conf', 'properties'] },
        { cat: '脚本', exts: ['sh', 'bash', 'zsh', 'ps1', 'bat', 'cmd', 'py', 'rb', 'pl', 'js', 'mjs', 'cjs'] },
        { cat: '其他文件', exts: [] }
    ];
    var ASSET_EXT_CATEGORY = {};
    ASSET_RULES.forEach(function (rule) {
        rule.exts.forEach(function (ext) { ASSET_EXT_CATEGORY[ext] = rule.cat; });
    });

    // 按后缀归类附件。复合后缀（.tar.gz、.tar.xz 等）整体识别；没有后缀或后缀未知的文件归入「其他文件」。
    function assetExtension(name) {
        var base = String(name || '');
        var lower = base.toLowerCase();
        if (lower.length > 13 && lower.slice(-13) === '.intoto.jsonl') return 'intoto.jsonl';
        var dot = base.lastIndexOf('.');
        if (dot <= 0 || dot === base.length - 1) return '';
        var ext = base.slice(dot + 1).toLowerCase();
        if (ext === 'gz' || ext === 'xz' || ext === 'bz2' || ext === 'zst' || ext === 'lz' || ext === 'lzma' || ext === 'lz4') {
            var head = base.slice(0, dot);
            var prev = head.lastIndexOf('.');
            var prevExt = prev > 0 ? head.slice(prev + 1).toLowerCase() : '';
            if (prevExt === 'tar') return 'tar.' + ext;
        }
        // 版本号里的点（如 app-1.2.3）和后缀里不允许的字符都不算扩展名，避免把 "1.2.3-LICENSE" 误判成后缀。
        if (!/^[a-z0-9]{1,12}$/.test(ext) || /^[0-9]+$/.test(ext)) return '';
        return ext;
    }

    function assetCategoryOf(name, ext) {
        var lower = String(name || '').toLowerCase();
        if ((ext === 'zip' || ext === 'tar.gz' || ext === 'tgz' || ext === 'tar.xz' || ext === 'tar.bz2') && SOURCE_ASSET_RE.test(lower)) {
            return '源码';
        }
        if (ext === 'tar.gz' || ext === 'tgz' || ext === 'tar.xz' || ext === 'tar.bz2' || ext === 'tar.zst') return '压缩包';
        if (ASSET_EXT_CATEGORY[ext]) return ASSET_EXT_CATEGORY[ext];
        return '其他文件';
    }

    // 同一分类内按后缀聚合，再按原文件名排序；分组和行序保持稳定，翻页追加时不会跳位。
    function groupAssets(assets) {
        var groups = [];
        ASSET_RULES.forEach(function (rule) {
            groups.push({ cat: rule.cat, items: [], exts: [] });
        });
        var byCat = {};
        groups.forEach(function (group) { byCat[group.cat] = group; });
        assets.forEach(function (asset) {
            var ext = assetExtension(asset.name);
            var cat = assetCategoryOf(asset.name, ext);
            var group = byCat[cat] || byCat['其他文件'];
            if (group.exts.indexOf(ext) === -1) group.exts.push(ext);
            group.items.push({ asset: asset, ext: ext });
        });
        groups.forEach(function (group) {
            group.items.sort(function (a, b) {
                var ai = group.exts.indexOf(a.ext);
                var bi = group.exts.indexOf(b.ext);
                if (ai !== bi) return ai - bi;
                var an = String(a.asset.name || '').toLowerCase();
                var bn = String(b.asset.name || '').toLowerCase();
                if (an < bn) return -1;
                if (an > bn) return 1;
                return 0;
            });
            group.counts = group.exts.map(function (ext) {
                var count = 0;
                group.items.forEach(function (entry) { if (entry.ext === ext) count++; });
                return { ext: ext, count: count };
            });
        });
        return groups.filter(function (group) { return group.items.length > 0; });
    }

    function renderAssetRow(asset, ext, iconKey) {
        var row = el('a', 'asset-row');
        row.href = proxyUrl(asset.browser_download_url || '');
        row.title = asset.name;
        if (ext) row.setAttribute('data-ext', 'ext-' + ext.replace(/[^a-z0-9]+/g, '-'));

        var icon = el('span', 'asset-icon');
        icon.innerHTML = ASSET_ICONS[iconKey] || ASSET_ICONS.other;
        row.appendChild(icon);

        var info = el('span', 'asset-info');
        var rawName = String(asset.name);
        var cut = ext ? rawName.length - ext.length - 1 : rawName.length;
        var base = cut > 0 ? rawName.slice(0, cut) : rawName;
        var suffix = cut > 0 && ext ? rawName.slice(cut) : '';
        var name = el('span', 'asset-name');
        name.appendChild(el('span', 'asset-base', base));
        if (suffix) name.appendChild(el('span', 'asset-ext', suffix));
        info.appendChild(name);
        var size = formatSize(asset.size);
        if (size) info.appendChild(el('span', 'asset-size', size));
        row.appendChild(info);

        if (ext) row.appendChild(el('span', 'asset-type', '.' + ext));
        var download = el('span', 'asset-download');
        download.innerHTML = ASSET_DOWNLOAD_ICON;
        row.appendChild(download);
        return row;
    }
    var ASSET_DOWNLOAD_ICON = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2.5v8m0 0L5 7.5M8 10.5l3-3M3.5 13.5h9"/></svg>';

    var toggle = document.getElementById('releaseModeToggle');
    var submitLabel = document.getElementById('submitLabel');
    var input = document.getElementById('searchInput');
    var hint = document.getElementById('formHint');
    var modal = document.getElementById('releaseModal');
    var modalBody = document.getElementById('releaseBody');
    var modalTitle = document.getElementById('releaseTitle');
    var modalSub = document.getElementById('releaseSub');
    var closeBtn = document.getElementById('releaseClose');

    var state = { enabled: false, repo: null, page: 1, loading: false, items: [], lastFocus: null };

    function readEnabled() {
        try { return localStorage.getItem(LS_KEY) === '1'; } catch (e) { return false; }
    }
    function saveEnabled(on) {
        try { localStorage.setItem(LS_KEY, on ? '1' : '0'); } catch (e) {}
    }
    function setEnabled(on) {
        state.enabled = !!on;
        if (toggle) toggle.checked = state.enabled;
        if (submitLabel) submitLabel.textContent = state.enabled ? '获取列表' : 'Go';
        if (input) input.placeholder = state.enabled ? '粘贴 GitHub 仓库链接' : '粘贴 GitHub 链接';
        if (!state.enabled) clearHint();
    }
    function showHint(msg, isError) {
        if (!hint) return;
        hint.textContent = msg;
        hint.hidden = !msg;
        hint.classList.toggle('is-error', !!isError && !!msg);
    }
    function clearHint() { showHint(''); }

    function stripHost(value) {
        var s = String(value == null ? '' : value).trim();
        if (!s) return '';
        s = s.replace(/^https?:\/\//i, '');
        var host = location.host;
        if (host && s.toLowerCase().indexOf(host.toLowerCase() + '/') === 0) {
            s = s.slice(host.length + 1);
        }
        return s.replace(/^https?:\/\//i, '');
    }

    // 明确指向具体文件/下载的链接不改走列表，直接按原逻辑下载或预览。
    function isDirectFile(value) {
        var s = stripHost(value).toLowerCase();
        if (!s) return false;
        return /^(?:raw|gist|codeload)\.githubusercontent\.com\//.test(s) ||
            /^codeload\.github\.com\//.test(s) ||
            /^raw\.github\.com\//.test(s) ||
            /\/(?:releases\/download|archive|blob|raw|tags|info|git-)\//.test(s) ||
            /\.(?:zip|tar\.gz|tgz|exe|msi|dmg|apk|deb|rpm|jar|whl)$/.test(s);
    }

    function parseRepo(value) {
        var s = stripHost(value);
        if (!s) return null;
        var m = /^(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/i.exec(s);
        if (m) return { owner: m[1], repo: m[2].replace(/\.git$/i, '') };
        var short = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(s);
        if (short) return { owner: short[1], repo: short[2] };
        return null;
    }

    function proxyUrl(u) {
        if (!u) return '#';
        return location.origin + '/' + String(u).replace(/^https?:\/\//i, '');
    }

    function pad(n) { return n < 10 ? '0' + n : String(n); }

    function formatSize(bytes) {
        var n = Number(bytes);
        if (!isFinite(n) || n <= 0) return '';
        var units = ['B', 'KB', 'MB', 'GB'];
        var i = 0;
        while (n >= 1024 && i < units.length - 1) { n = n / 1024; i++; }
        return (i === 0 ? String(n) : n.toFixed(1)) + ' ' + units[i];
    }

    function formatDate(iso) {
        if (!iso) return '';
        var d = new Date(iso);
        if (isNaN(d.getTime())) return '';
        var diff = Math.floor((Date.now() - d.getTime()) / 1000);
        var abs = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
        if (diff < 60) return '刚刚';
        if (diff < 3600) return Math.floor(diff / 60) + ' 分钟前';
        if (diff < 86400) return Math.floor(diff / 3600) + ' 小时前';
        if (diff < 86400 * 30) return Math.floor(diff / 86400) + ' 天前';
        return abs;
    }

    function el(tag, cls, text) {
        var node = document.createElement(tag);
        if (cls) node.className = cls;
        if (text != null) node.textContent = text;
        return node;
    }

    function openModal() {
        if (!modal) return;
        state.lastFocus = document.activeElement;
        modal.hidden = false;
        document.body.classList.add('modal-open');
        if (closeBtn) closeBtn.focus();
    }
    function closeModal() {
        if (!modal || modal.hidden) return;
        modal.hidden = true;
        document.body.classList.remove('modal-open');
        if (state.lastFocus && state.lastFocus.focus) state.lastFocus.focus();
        state.lastFocus = null;
    }
    function isOpen() { return !!modal && !modal.hidden; }

    function setState(text, isError) {
        if (!modalBody) return null;
        modalBody.textContent = '';
        var box = el('div', 'modal-state' + (isError ? ' error' : ''), text);
        modalBody.appendChild(box);
        return box;
    }

    function renderItem(item, isLatest) {
        var wrap = el('div', 'release-item');

        var top = el('div', 'release-top');
        var tag = el('a', 'release-tag', item.tag_name || '(未命名)');
        tag.href = proxyUrl(item.html_url || '');
        tag.target = '_blank';
        tag.rel = 'noopener';
        top.appendChild(tag);

        if (item.name && item.name !== item.tag_name) {
            top.appendChild(el('span', 'release-name', item.name));
        }
        if (isLatest) top.appendChild(el('span', 'badge badge-latest', '最新'));
        if (item.prerelease) top.appendChild(el('span', 'badge badge-pre', '预发布'));
        wrap.appendChild(top);

        var metaParts = [];
        var when = item.published_at || item.created_at;
        if (when) metaParts.push(formatDate(when));
        var author = item.author && item.author.login;
        if (author) metaParts.push('@' + author);
        if (metaParts.length) wrap.appendChild(el('div', 'release-meta', metaParts.join(' · ')));

        var bodyText = String(item.body || '').trim();
        if (bodyText) {
            var body = el('div', 'release-body', bodyText);
            body.tabIndex = 0;
            body.setAttribute('role', 'region');
            body.setAttribute('aria-label', 'Release 简介');
            wrap.appendChild(body);
        }

        var assets = (Array.isArray(item.assets) ? item.assets : []).filter(function (asset) {
            return asset && asset.name;
        });
        if (assets.length) {
            var section = el('div', 'release-assets');
            var head = el('div', 'release-assets-head');
            head.appendChild(el('span', 'release-assets-title', '附件文件'));
            var totalBytes = 0;
            assets.forEach(function (asset) {
                var bytes = Number(asset.size);
                if (isFinite(bytes) && bytes > 0) totalBytes += bytes;
            });
            var summary = assets.length + ' 个文件';
            var totalSize = formatSize(totalBytes);
            if (totalSize) summary += ' · 共 ' + totalSize;
            head.appendChild(el('span', 'release-assets-summary', summary));
            section.appendChild(head);

            var groups = groupAssets(assets);
            if (groups.length > 1) {
                var tabs = el('div', 'asset-tabs');
                tabs.setAttribute('role', 'group');
                tabs.setAttribute('aria-label', '按文件类型筛选');
                var current = 'all';
                var entries = [{ key: 'all', label: '全部', count: assets.length, title: '显示全部文件' }];
                groups.forEach(function (group) {
                    entries.push({
                        key: group.cat,
                        label: group.cat,
                        count: group.items.length,
                        title: group.counts.map(function (item) { return (item.ext ? '.' + item.ext : '无后缀') + ' × ' + item.count; }).join('，')
                    });
                });
                var buttons = [];
                var groupNodes = [];
                var applyFilter = function (key) {
                    current = key;
                    buttons.forEach(function (button) {
                        var pressed = button.getAttribute('data-cat') === key;
                        button.classList.toggle('is-active', pressed);
                        button.setAttribute('aria-pressed', pressed ? 'true' : 'false');
                    });
                    groupNodes.forEach(function (node) {
                        node.hidden = key !== 'all' && node.getAttribute('data-cat') !== key;
                    });
                };
                entries.forEach(function (entry) {
                    var tab = el('button', 'asset-tab');
                    tab.type = 'button';
                    tab.title = entry.title;
                    tab.setAttribute('data-cat', entry.key);
                    tab.appendChild(el('span', 'asset-tab-label', entry.label));
                    tab.appendChild(el('span', 'asset-tab-count', String(entry.count)));
                    tab.addEventListener('click', function () { applyFilter(entry.key); });
                    buttons.push(tab);
                    tabs.appendChild(tab);
                });
                section.appendChild(tabs);
                groups.forEach(function (group) {
                    var groupNode = el('div', 'asset-group');
                    groupNode.setAttribute('data-cat', group.cat);
                    groupNode.appendChild(el('div', 'asset-group-title', group.cat));
                    var list = el('div', 'asset-list');
                    group.items.forEach(function (entry) {
                        list.appendChild(renderAssetRow(entry.asset, entry.ext, ASSET_CATEGORY_ICONS[group.cat]));
                    });
                    groupNode.appendChild(list);
                    groupNodes.push(groupNode);
                    section.appendChild(groupNode);
                });
                applyFilter(current);
            } else {
                var plainList = el('div', 'asset-list');
                var plainIcon = ASSET_CATEGORY_ICONS[groups[0].cat];
                groups[0].items.forEach(function (entry) {
                    plainList.appendChild(renderAssetRow(entry.asset, entry.ext, plainIcon));
                });
                section.appendChild(plainList);
            }
            wrap.appendChild(section);
        }
        return wrap;
    }

    function renderItems(items, append) {
        if (!modalBody) return;
        if (!append) modalBody.textContent = '';
        var existingMore = modalBody.querySelector('.modal-foot');
        if (existingMore) existingMore.parentNode.removeChild(existingMore);

        var latestIndex = -1;
        if (state.page === 1 && !append) {
            for (var i = 0; i < items.length; i++) {
                if (!items[i].prerelease && !items[i].draft) { latestIndex = i; break; }
            }
        }
        items.forEach(function (item, i) {
            modalBody.appendChild(renderItem(item, i === latestIndex));
        });

        if (items.length >= PER_PAGE) {
            var foot = el('div', 'modal-foot');
            var more = el('button', 'btn', '加载更多');
            more.type = 'button';
            more.addEventListener('click', function () {
                more.disabled = true;
                more.textContent = '加载中…';
                loadPage(state.page + 1, true);
            });
            foot.appendChild(more);
            modalBody.appendChild(foot);
        }
    }

    function headerOf(res, name) {
        try { return res && res.headers ? res.headers.get(name) : null; } catch (e) { return null; }
    }

    function clockOf(seconds) {
        var d = new Date(seconds * 1000);
        return pad(d.getHours()) + ':' + pad(d.getMinutes());
    }

    // 只有 x-ratelimit-remaining 归零才是额度用尽；其余 403 另有原因。
    // 非限流的 403 通常不带 x-ratelimit-* 头，因此不能用 "有 reset 头" 当作判断依据。
    function isQuotaExhausted(res) {
        return headerOf(res, 'x-ratelimit-remaining') === '0';
    }

    function quotaText(res) {
        var tail = '';
        var ts = parseInt(headerOf(res, 'x-ratelimit-reset'), 10);
        if (isFinite(ts) && ts > 0) tail = '，约 ' + clockOf(ts) + ' 后恢复';
        return 'GitHub API 额度已用尽' + tail + '。' +
            '未配置 Token 时每个出口 IP 每小时只能请求 60 次；' +
            '在 Worker 里配置 GITHUB_TOKEN 变量可提升到每小时 5000 次。';
    }

    function throttledText(res) {
        var tail = '';
        var retry = parseInt(headerOf(res, 'retry-after'), 10);
        if (isFinite(retry) && retry > 0) tail = '，约 ' + retry + ' 秒后再试';
        return '本站代理请求过于频繁' + tail + '。';
    }

    function deniedText() {
        return 'GitHub 拒绝了这次请求（HTTP 403）。' +
            '常见原因：触发了二级限流、仓库已被禁用、该仓库不允许匿名访问，' +
            '或部署方 GITHUB_TOKEN 没有这个仓库的读取权限（见 README 的 Token 配置）。';
    }

    function errorTextFor(status, res, bodyText) {
        if (status === 404) return '仓库不存在，或该仓库没有 Release。';
        if (status === 429) {
            // 本站代理自己的限流返回 JSON {error:"Rate limit exceeded"}。
            if (bodyText && bodyText.indexOf('Rate limit exceeded') !== -1) return throttledText(res);
            return isQuotaExhausted(res) ? quotaText(res) : 'GitHub API 限流（HTTP 429）。请稍后再试。';
        }
        if (status === 403) return isQuotaExhausted(res) ? quotaText(res) : deniedText();
        return '获取 Release 失败（HTTP ' + status + '）。';
    }

    // 翻页失败时只在页脚提示，保留已经渲染出的列表。
    function showFootError(foot, msg, retryPage) {
        if (!foot) return;
        foot.textContent = '';
        foot.appendChild(el('div', 'modal-state error', msg));
        var retry = el('button', 'btn', '重试');
        retry.type = 'button';
        retry.addEventListener('click', function () {
            retry.disabled = true;
            retry.textContent = '加载中…';
            loadPage(retryPage, true);
        });
        foot.appendChild(retry);
    }

    function loadPage(page, append) {
        if (!state.repo || state.loading) return;
        state.loading = true;
        var placeholder = null;
        var foot = modalBody ? modalBody.querySelector('.modal-foot') : null;
        if (!append) placeholder = setState('加载中…', false);
        else if (foot) foot.textContent = '加载中…';

        var api = location.origin + '/api.github.com/repos/' +
            encodeURIComponent(state.repo.owner) + '/' + encodeURIComponent(state.repo.repo) +
            '/releases?per_page=' + PER_PAGE + '&page=' + page;

        fetch(api, { headers: { 'Accept': 'application/vnd.github+json' } })
            .then(function (res) {
                if (res.ok) return res.json().then(function (data) { return { ok: true, data: data }; });
                return res.text().then(function (t) { return { ok: false, status: res.status, res: res, body: t }; });
            })
            .then(function (r) {
                state.loading = false;
                if (!r.ok) {
                    var msg = errorTextFor(r.status, r.res, r.body);
                    if (append) showFootError(foot, msg, state.page + 1);
                    else setState(msg, true);
                    return;
                }
                var list = Array.isArray(r.data) ? r.data : [];
                if (!append && !list.length) {
                    setState('该仓库还没有发布 Release', false);
                    return;
                }
                if (append && !list.length) {
                    if (foot) foot.textContent = '没有更多了';
                    return;
                }
                if (placeholder && placeholder.parentNode) placeholder.parentNode.removeChild(placeholder);
                state.page = page;
                state.items = append ? state.items.concat(list) : list;
                renderItems(list, append);
            })
            .catch(function (err) {
                state.loading = false;
                var msg = '网络请求失败：' + (err && err.message ? err.message : '未知错误');
                if (append) showFootError(foot, msg, state.page + 1);
                else setState(msg, true);
            });
    }

    // 返回值：true = 已接管（打开浮窗或给出提示），false = 交回原有下载逻辑。
    function openReleaseList(raw) {
        if (isDirectFile(raw)) {
            clearHint();
            return false;
        }
        var repo = parseRepo(raw);
        if (!repo) {
            clearHint();
            return false;
        }
        clearHint();
        state.repo = repo;
        state.page = 1;
        state.items = [];
        state.loading = false;
        if (modalTitle) modalTitle.textContent = repo.owner + '/' + repo.repo;
        if (modalSub) modalSub.textContent = 'Releases · 数据来自 GitHub API';
        openModal();
        loadPage(1, false);
        return true;
    }

    setEnabled(readEnabled());
    if (toggle) {
        toggle.addEventListener('change', function () {
            setEnabled(toggle.checked);
            saveEnabled(state.enabled);
            if (!state.enabled) { clearHint(); closeModal(); }
        });
    }

    if (modal) {
        modal.addEventListener('click', function (e) {
            var t = e.target;
            if (t && t.getAttribute && t.getAttribute('data-close-modal') !== null) closeModal();
        });
        document.addEventListener('keydown', function (e) {
            if (e.key === 'Escape' && isOpen()) closeModal();
        });
    }

    window.GHReleaseMode = {
        enabled: function () { return state.enabled; },
        open: function (value) { return openReleaseList(value); },
        close: closeModal
    };
}

const THEME_BOOT_JS = `
(function () {
    var k = 'gh_proxy_theme';
    var root = document.documentElement;
    var p = null;
    var t = 'dark';
    try { p = localStorage.getItem(k); } catch (e) {}
    if (p === 'light' || p === 'dark') {
        t = p;
    } else {
        var h = new Date(Date.now() + 8 * 3600 * 1000).getUTCHours();
        t = (h >= 7 && h < 18) ? 'light' : 'dark';
    }
    root.setAttribute('data-theme', t);
    var meta = document.getElementById('themeColorMeta');
    if (meta) meta.setAttribute('content', t === 'light' ? '#eef2f7' : '#0d1117');
})();
`;

const THEME_TOGGLE_JS = `
(function () {
    var k = 'gh_proxy_theme';
    var root = document.documentElement;
    var btn = document.getElementById('themeToggle');
    var autoBtn = document.getElementById('themeAuto');
    var meta = document.getElementById('themeColorMeta');
    var fallbackPref;
    var pendingToggles = [];
    var CLICK_DELAY = 300;

    function cur() {
        return root.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
    }
    function auto() {
        var h = new Date(Date.now() + 8 * 3600 * 1000).getUTCHours();
        return (h >= 7 && h < 18) ? 'light' : 'dark';
    }
    function readPref() {
        if (fallbackPref !== undefined) return fallbackPref;
        try {
            var p = localStorage.getItem(k);
            return (p === 'light' || p === 'dark') ? p : null;
        } catch (e) {
            fallbackPref = null;
            return null;
        }
    }
    function writePref(value) {
        try {
            if (value === null) localStorage.removeItem(k);
            else localStorage.setItem(k, value);
            var saved = localStorage.getItem(k);
            var ok = value === null ? (saved !== 'light' && saved !== 'dark') : saved === value;
            if (ok) {
                fallbackPref = undefined;
                return;
            }
        } catch (e) {}
        fallbackPref = value;
    }
    function apply(theme) {
        if (root.getAttribute('data-theme') !== theme) root.setAttribute('data-theme', theme);
        if (meta) meta.setAttribute('content', theme === 'light' ? '#eef2f7' : '#0d1117');
    }
    function syncAutoBtn() {
        if (!autoBtn) return;
        var on = readPref() === null;
        autoBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
        autoBtn.title = on ? '当前为自动模式（按北京时间切换深浅色）' : '切换为自动模式（按北京时间切换深浅色）';
    }
    function refresh() {
        var pref = readPref();
        apply(pref === null ? auto() : pref);
        syncAutoBtn();
    }
    function cancelPending() {
        for (var i = 0; i < pendingToggles.length; i++) clearTimeout(pendingToggles[i]);
        pendingToggles = [];
    }
    function toggleManual() {
        var n = cur() === 'light' ? 'dark' : 'light';
        apply(n);
        writePref(n);
        syncAutoBtn();
    }
    function useAuto() {
        cancelPending();
        writePref(null);
        apply(auto());
        syncAutoBtn();
    }

    if (btn) {
        btn.addEventListener('click', function (ev) {
            if (ev.detail > 1) {
                cancelPending();
                return;
            }
            if (ev.detail === 0) {
                cancelPending();
                toggleManual();
                return;
            }
            pendingToggles.push(setTimeout(function () {
                pendingToggles.shift();
                toggleManual();
            }, CLICK_DELAY));
        });
        btn.addEventListener('dblclick', function () {
            cancelPending();
            useAuto();
        });
    }
    if (autoBtn) autoBtn.addEventListener('click', useAuto);

    window.addEventListener('storage', function (ev) {
        if (ev.key === null || ev.key === k) refresh();
    });
    document.addEventListener('visibilitychange', function () {
        if (document.visibilityState === 'visible') refresh();
    });
    window.addEventListener('pageshow', refresh);

    refresh();
    setInterval(refresh, 60000);
})();
`

const PAGE_BASE_CSS = `
:root {
    --radius-lg: 18px;
    --radius-md: 12px;
    --radius-sm: 8px;
    --font-sans: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Noto Sans SC", "Source Han Sans SC", "Microsoft YaHei", sans-serif;
    --font-mono: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace;
    --bg: #0d1117;
    --surface: rgba(22, 27, 34, 0.72);
    --surface-2: rgba(255, 255, 255, 0.04);
    --surface-3: rgba(255, 255, 255, 0.08);
    --border: rgba(48, 54, 61, 0.75);
    --border-strong: rgba(88, 166, 255, 0.45);
    --text: #c9d1d9;
    --text-dim: #8b949e;
    --text-faint: rgba(139, 148, 158, 0.75);
    --accent: #58a6ff;
    --accent-soft: rgba(88, 166, 255, 0.14);
    --accent-glow: rgba(88, 166, 255, 0.32);
    --danger: #f85149;
    --danger-soft: rgba(248, 81, 73, 0.12);
    --ok: #3fb950;
    --input-bg: rgba(13, 17, 23, 0.65);
    --shadow-card: 0 18px 40px rgba(0, 0, 0, 0.35);
    --scrollbar-track: transparent;
    --scrollbar-thumb: rgba(48, 54, 61, 0.9);
    --scrollbar-thumb-hover: rgba(88, 166, 255, 0.55);
    --title-grad-start: #ffffff;
    --title-grad-end: #a5d6ff;
    --bg-image:
        radial-gradient(900px 520px at 8% -12%, rgba(88, 166, 255, 0.20), transparent 62%),
        radial-gradient(760px 460px at 92% -8%, rgba(130, 80, 223, 0.20), transparent 64%),
        radial-gradient(900px 620px at 50% 108%, rgba(63, 185, 80, 0.06), transparent 66%);
    --grid-line: rgba(255, 255, 255, 0.045);
    --hero-glow: rgba(88, 166, 255, 0.22);
    color-scheme: dark;
}

html[data-theme="light"] {
    --bg: #eef2f7;
    --surface: rgba(255, 255, 255, 0.78);
    --surface-2: rgba(31, 35, 40, 0.04);
    --surface-3: rgba(31, 35, 40, 0.08);
    --border: rgba(208, 215, 222, 0.9);
    --border-strong: rgba(9, 105, 218, 0.4);
    --text: #1f2328;
    --text-dim: #57606a;
    --text-faint: rgba(87, 96, 106, 0.8);
    --accent: #0969da;
    --accent-soft: rgba(9, 105, 218, 0.1);
    --accent-glow: rgba(9, 105, 218, 0.22);
    --danger: #cf222e;
    --danger-soft: rgba(207, 34, 46, 0.1);
    --ok: #1a7f37;
    --input-bg: rgba(255, 255, 255, 0.82);
    --shadow-card: 0 18px 40px rgba(140, 152, 175, 0.22);
    --scrollbar-track: transparent;
    --scrollbar-thumb: rgba(175, 184, 193, 0.9);
    --scrollbar-thumb-hover: rgba(9, 105, 218, 0.5);
    --title-grad-start: #1f2328;
    --title-grad-end: #0969da;
    --bg-image:
        radial-gradient(900px 520px at 8% -12%, rgba(9, 105, 218, 0.14), transparent 62%),
        radial-gradient(760px 460px at 92% -8%, rgba(130, 80, 223, 0.13), transparent 64%),
        radial-gradient(900px 620px at 50% 108%, rgba(26, 127, 55, 0.08), transparent 66%);
    --grid-line: rgba(31, 35, 40, 0.055);
    --hero-glow: rgba(9, 105, 218, 0.18);
    color-scheme: light;
}

*, *::before, *::after { box-sizing: border-box; }
html {
    -webkit-text-size-adjust: 100%;
    text-size-adjust: 100%;
    scrollbar-gutter: stable;
}
body {
    margin: 0;
    display: flex;
    isolation: isolate;
    min-height: 100vh;
    min-height: 100svh;
    padding-bottom: env(safe-area-inset-bottom, 0px);
    padding-left: env(safe-area-inset-left, 0px);
    padding-right: env(safe-area-inset-right, 0px);
    overflow-x: clip;
    font-family: var(--font-sans);
    font-size: 16px;
    line-height: 1.6;
    color: var(--text);
    background-color: var(--bg);
    -webkit-font-smoothing: antialiased;
    -moz-osx-font-smoothing: grayscale;
}
@supports not (overflow: clip) {
    body { overflow-x: hidden; }
}
body::before,
body::after {
    content: "";
    position: fixed;
    inset: 0;
    z-index: 0;
    pointer-events: none;
}
body::before {
    background-image: var(--bg-image);
    background-repeat: no-repeat;
    background-size: auto;
}
body::after {
    background-image:
        linear-gradient(to right, var(--grid-line) 1px, transparent 1px),
        linear-gradient(to bottom, var(--grid-line) 1px, transparent 1px);
    background-size: 52px 52px;
    opacity: 0.75;
    -webkit-mask-image: linear-gradient(to bottom, #000 0%, rgba(0, 0, 0, 0.55) 24%, transparent 70%);
    mask-image: linear-gradient(to bottom, #000 0%, rgba(0, 0, 0, 0.55) 24%, transparent 70%);
}
@supports not ((-webkit-mask-image: none) or (mask-image: none)) {
    body::after { opacity: 0.55; }
}
h1, h2, h3, p, dl, dd, ul { margin: 0; }
ul { padding: 0; list-style: none; }
a { color: var(--accent); text-decoration: none; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
::selection { background: var(--accent-soft); }

.card {
    position: relative;
    background: var(--surface);
    backdrop-filter: blur(16px) saturate(1.25);
    -webkit-backdrop-filter: blur(16px) saturate(1.25);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    box-shadow: var(--shadow-card), inset 0 1px 0 rgba(255, 255, 255, 0.06);
    transition: background 0.3s ease, border-color 0.3s ease;
}
html[data-theme="light"] .card { box-shadow: var(--shadow-card), inset 0 1px 0 rgba(255, 255, 255, 0.9); }

.btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    height: 40px;
    padding: 0 16px;
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    background: var(--surface-2);
    color: var(--text);
    font: inherit;
    font-size: 0.88rem;
    font-weight: 600;
    line-height: 1;
    cursor: pointer;
    transition: background 0.18s ease, border-color 0.18s ease, color 0.18s ease, filter 0.18s ease;
}
.btn:hover { background: var(--surface-3); border-color: var(--border-strong); }
.btn:active { transform: translateY(1px); }
.btn:disabled { opacity: 0.55; cursor: not-allowed; }
.btn-primary {
    background: linear-gradient(135deg, var(--accent), #8250df);
    border-color: transparent;
    color: #fff;
    box-shadow: 0 6px 16px var(--accent-glow);
}
.btn-primary:hover {
    background: linear-gradient(135deg, var(--accent), #8250df);
    border-color: transparent;
    filter: brightness(1.08);
    box-shadow: 0 10px 22px var(--accent-glow);
}
.btn-primary:active { transform: translateY(1px); box-shadow: 0 4px 12px var(--accent-glow); }

.field {
    width: 100%;
    height: 44px;
    padding: 0 14px;
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    background: var(--input-bg);
    color: var(--text);
    font: inherit;
    font-size: 0.92rem;
    transition: border-color 0.18s ease, box-shadow 0.18s ease, background 0.18s ease;
}
.field::placeholder { color: var(--text-faint); }
.field:hover { border-color: var(--border-strong); }
.field:focus {
    border-color: var(--accent);
    background: var(--surface);
    box-shadow: 0 0 0 3px var(--accent-soft), 0 6px 18px rgba(0, 0, 0, 0.12);
}

.code-inline {
    padding: 2px 6px;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--surface-2);
    color: var(--accent);
    font-family: var(--font-mono);
    font-size: 0.85em;
    word-break: break-all;
}
.code-block {
    margin: 0;
    padding: 12px 14px;
    border: 1px solid var(--border);
    border-left: 3px solid var(--accent);
    border-radius: var(--radius-md);
    background: rgba(0, 0, 0, 0.22);
    color: var(--text);
    font-family: var(--font-mono);
    font-size: 0.82rem;
    line-height: 1.6;
    white-space: pre-wrap;
    word-break: break-all;
    overflow-x: auto;
}
html[data-theme="light"] .code-block { background: rgba(31, 35, 40, 0.05); }

.theme-controls {
    position: fixed;
    top: max(16px, env(safe-area-inset-top, 0px));
    right: max(16px, env(safe-area-inset-right, 0px));
    z-index: 50;
    display: flex;
    flex-direction: column;
    gap: 10px;
}
.theme-toggle {
    position: relative;
    width: 42px;
    height: 42px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border: 1px solid var(--border);
    border-radius: 50%;
    background: var(--surface);
    backdrop-filter: blur(12px);
    -webkit-backdrop-filter: blur(12px);
    color: var(--text);
    cursor: pointer;
    box-shadow: 0 6px 18px rgba(0, 0, 0, 0.12);
    transition: transform 0.18s ease, border-color 0.18s ease, color 0.18s ease;
}
.theme-toggle:hover { transform: scale(1.06) rotate(8deg); border-color: var(--border-strong); color: var(--accent); }
.theme-toggle.theme-auto:hover { transform: scale(1.06); }
.theme-auto {
    padding: 0;
    font-family: var(--font-sans);
    font-size: 0.95rem;
    font-weight: 700;
    line-height: 1;
    user-select: none;
    -webkit-user-select: none;
}
.theme-auto[aria-pressed="true"] {
    border-color: var(--accent);
    background: var(--accent-soft);
    color: var(--accent);
    box-shadow: 0 0 0 3px var(--accent-soft), 0 6px 18px rgba(0, 0, 0, 0.12);
}
.theme-toggle svg { position: absolute; width: 18px; height: 18px; transition: opacity 0.22s ease, transform 0.22s ease; }
.theme-toggle .icon-sun { opacity: 1; transform: rotate(0deg) scale(1); }
.theme-toggle .icon-moon { opacity: 0; transform: rotate(-90deg) scale(0.5); }
html[data-theme="light"] .theme-toggle .icon-sun { opacity: 0; transform: rotate(90deg) scale(0.5); }
html[data-theme="light"] .theme-toggle .icon-moon { opacity: 1; transform: rotate(0deg) scale(1); }
`

const HOME_CSS = `
.shell {
    position: relative;
    z-index: 1;
    display: grid;
    grid-template-columns: minmax(0, 1fr) 336px;
    gap: 22px;
    align-items: start;
    width: 100%;
    max-width: 1040px;
    margin: auto;
    padding: 84px 20px 44px;
}
.hero {
    padding: 40px 36px 34px;
    overflow: hidden;
    isolation: isolate;
}
.hero::before {
    content: "";
    position: absolute;
    z-index: -1;
    top: -140px;
    left: 50%;
    width: 460px;
    height: 320px;
    transform: translateX(-50%);
    background: radial-gradient(closest-side, var(--hero-glow), transparent 78%);
    pointer-events: none;
}
.hero::after {
    content: "";
    position: absolute;
    z-index: -1;
    inset: 0;
    border-radius: inherit;
    pointer-events: none;
}
html[data-theme="light"] .hero::after { background: linear-gradient(180deg, rgba(255, 255, 255, 0.6), transparent 46%); }
.brand {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: center;
    width: 66px;
    height: 66px;
    margin: 0 auto 20px;
    border-radius: 20px;
    background: linear-gradient(140deg, #6cb6ff, var(--accent) 42%, #8250df);
    box-shadow: 0 14px 30px var(--accent-glow), inset 0 1px 0 rgba(255, 255, 255, 0.45);
    animation: brandFloat 6s ease-in-out infinite;
}
.brand::after {
    content: "";
    position: absolute;
    inset: 1px;
    border-radius: inherit;
    background: linear-gradient(180deg, rgba(255, 255, 255, 0.28), transparent 55%);
    pointer-events: none;
}
.brand svg { position: relative; width: 32px; height: 32px; fill: #fff; }
@keyframes brandFloat {
    0%, 100% { transform: translateY(0); }
    50% { transform: translateY(-4px); }
}
.title {
    margin: 0;
    text-align: center;
    font-size: 2.05rem;
    font-weight: 700;
    letter-spacing: -0.025em;
    background: linear-gradient(120deg, var(--title-grad-start), var(--title-grad-end));
    -webkit-background-clip: text;
    background-clip: text;
    color: transparent;
}
@supports not ((-webkit-background-clip: text) or (background-clip: text)) {
    .title { color: var(--text); background: none; }
}
.subtitle {
    max-width: 42rem;
    margin: 12px auto 0;
    text-align: center;
    color: var(--text-dim);
    font-size: 0.9rem;
    line-height: 1.7;
    text-wrap: pretty;
}
.search-form {
    display: flex;
    gap: 8px;
    margin-top: 28px;
    padding: 6px;
    border: 1px solid var(--border);
    border-radius: 16px;
    background: var(--surface-2);
    transition: border-color 0.18s ease, box-shadow 0.18s ease, background 0.18s ease;
}
.search-form:focus-within {
    border-color: var(--border-strong);
    background: var(--surface);
    box-shadow: 0 0 0 4px var(--accent-soft);
}
.search-form .field {
    flex: 1 1 auto;
    height: 46px;
    border-color: transparent;
    background: transparent;
    box-shadow: none;
}
.search-form .field:hover { border-color: transparent; }
.search-form .field:focus { border-color: transparent; background: transparent; box-shadow: none; }
.search-field {
    position: relative;
    display: flex;
    flex: 1 1 auto;
    align-items: center;
    min-width: 0;
}
.search-field .field { width: 100%; padding-right: 44px; }
.field-clear {
    position: absolute;
    top: 50%;
    right: 9px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 26px;
    height: 26px;
    padding: 0;
    border: 0;
    border-radius: 50%;
    background: transparent;
    color: var(--text-dim);
    font: inherit;
    font-size: 18px;
    line-height: 1;
    cursor: pointer;
    transform: translateY(-50%);
    transition: background 0.16s ease, color 0.16s ease;
}
.field-clear:hover { background: var(--surface-3); color: var(--text); }
.field-clear:active { background: var(--accent-soft); }
.field-clear:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.field-clear[hidden] { display: none; }
.search-form .btn { flex: none; height: 46px; padding: 0 20px; border-radius: 11px; white-space: nowrap; }
.search-form .btn svg { width: 15px; height: 15px; }
.links {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 10px;
    margin-top: 22px;
}
.link-chip {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    height: 38px;
    padding: 0 15px;
    border: 1px solid var(--border);
    border-radius: 999px;
    background: var(--surface-2);
    color: var(--text-dim);
    font-size: 0.84rem;
    font-weight: 500;
    transition: background 0.18s ease, border-color 0.18s ease, color 0.18s ease, transform 0.18s ease, box-shadow 0.18s ease;
}
.link-chip:hover {
    background: var(--surface-3);
    border-color: var(--border-strong);
    color: var(--text);
    transform: translateY(-1px);
    box-shadow: 0 6px 16px rgba(0, 0, 0, 0.16);
}
.link-chip svg { width: 15px; height: 15px; flex: none; }
.foot {
    margin-top: 30px;
    padding-top: 16px;
    border-top: 1px solid var(--border);
    text-align: center;
    color: var(--text-dim);
    font-size: 0.77rem;
    letter-spacing: 0.01em;
    line-height: 1.6;
}
.foot b { color: var(--text-dim); font-weight: 600; }
.history-card { display: flex; flex-direction: column; padding: 20px 18px; }
.panel-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 0 2px 12px;
    border-bottom: 1px solid var(--border);
}
.panel-title { display: flex; align-items: center; gap: 8px; color: var(--text); font-size: 0.92rem; font-weight: 600; letter-spacing: 0.01em; }
.panel-title svg { width: 17px; height: 17px; flex: none; color: var(--accent); }
.count-badge {
    margin-left: 2px;
    padding: 1px 7px;
    border-radius: 999px;
    background: var(--accent-soft);
    color: var(--accent);
    font-size: 0.7rem;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
}
.count-badge:empty { display: none; }
.clear-btn {
    padding: 4px 10px;
    border: 1px solid transparent;
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--text-dim);
    font: inherit;
    font-size: 0.8rem;
    cursor: pointer;
    transition: color 0.18s ease, background 0.18s ease;
}
.clear-btn:hover { color: var(--danger); background: var(--danger-soft); }
.history-list {
    display: flex;
    flex-direction: column;
    gap: 4px;
    max-height: min(58vh, 520px);
    margin: 8px -8px 0;
    padding: 0 8px;
    overflow-y: auto;
    overscroll-behavior: contain;
    scrollbar-width: thin;
    scrollbar-color: var(--scrollbar-thumb) var(--scrollbar-track);
}
.history-list::-webkit-scrollbar { width: 8px; }
.history-list::-webkit-scrollbar-track { background: var(--scrollbar-track); }
.history-list::-webkit-scrollbar-thumb { background: var(--scrollbar-thumb); border-radius: 999px; }
.history-list::-webkit-scrollbar-thumb:hover { background: var(--scrollbar-thumb-hover); }
.history-item {
    padding: 10px 12px;
    border: 1px solid transparent;
    border-radius: 10px;
    cursor: pointer;
    transition: background 0.18s ease, border-color 0.18s ease, transform 0.18s ease;
}
.history-item:hover, .history-item:focus-visible {
    background: var(--surface-2);
    border-color: var(--border);
    transform: translateX(2px);
}
.history-item:hover .history-arrow { color: var(--accent); transform: translate(2px, -2px); }
.history-item-top { display: flex; align-items: center; gap: 8px; }
.history-name {
    flex: 1 1 auto;
    min-width: 0;
    color: var(--text);
    font-size: 0.85rem;
    font-weight: 600;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}
.history-arrow {
    flex: none;
    color: var(--text-faint);
    font-size: 0.85rem;
    line-height: 1;
    transition: color 0.18s ease, transform 0.18s ease;
}
.history-url {
    margin-top: 4px;
    color: var(--text-faint);
    font-family: var(--font-mono);
    font-size: 0.72rem;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}
.history-time { margin-top: 5px; color: var(--text-dim); font-size: 0.72rem; }
.history-empty {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 6px;
    padding: 30px 12px;
    border: 1px dashed var(--border);
    border-radius: var(--radius-md);
    background: var(--surface-2);
    text-align: center;
    color: var(--text-faint);
    font-size: 0.82rem;
}
.history-empty::before {
    content: "📭";
    font-size: 20px;
    opacity: 0.85;
}
.history-empty small { display: block; color: var(--text-faint); font-size: 0.74rem; }

.form-hint {
    margin: 10px 2px 0;
    color: var(--text-dim);
    font-size: 0.78rem;
    line-height: 1.55;
    text-align: center;
}
.form-hint.is-error { color: var(--danger); }
.switch-row {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 9px;
    margin-top: 14px;
    color: var(--text-dim);
    font-size: 0.82rem;
    cursor: pointer;
    user-select: none;
    -webkit-user-select: none;
}
.switch-row input {
    position: absolute;
    width: 1px;
    height: 1px;
    opacity: 0;
    pointer-events: none;
}
.switch {
    position: relative;
    flex: none;
    width: 38px;
    height: 22px;
    border: 1px solid var(--border);
    border-radius: 999px;
    background: var(--surface-2);
    transition: background 0.2s ease, border-color 0.2s ease;
}
.switch::after {
    content: "";
    position: absolute;
    top: 2px;
    left: 2px;
    width: 16px;
    height: 16px;
    border-radius: 50%;
    background: var(--text-faint);
    transition: transform 0.2s ease, background 0.2s ease;
}
.switch-row:hover .switch { border-color: var(--border-strong); }
.switch-row input:checked + .switch { background: var(--accent-soft); border-color: var(--accent); }
.switch-row input:checked + .switch::after { transform: translateX(16px); background: var(--accent); }
.switch-row input:focus-visible + .switch { outline: 2px solid var(--accent); outline-offset: 2px; }

.modal {
    position: fixed;
    inset: 0;
    z-index: 80;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px 16px;
}
.modal[hidden] { display: none; }
.modal-backdrop {
    position: absolute;
    inset: 0;
    background: rgba(1, 4, 9, 0.62);
    backdrop-filter: blur(3px);
    -webkit-backdrop-filter: blur(3px);
}
html[data-theme="light"] .modal-backdrop { background: rgba(31, 35, 40, 0.38); }
.modal-panel {
    position: relative;
    display: flex;
    flex-direction: column;
    width: min(720px, 100%);
    max-height: min(82vh, 760px);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    background: var(--bg);
    box-shadow: 0 28px 70px rgba(0, 0, 0, 0.5);
    overflow: hidden;
    animation: modalIn 0.18s ease;
}
html[data-theme="light"] .modal-panel { background: #fff; }
@keyframes modalIn {
    from { opacity: 0; transform: translateY(10px) scale(0.99); }
    to { opacity: 1; transform: none; }
}
.modal-head {
    display: flex;
    align-items: flex-start;
    gap: 12px;
    padding: 16px 18px;
    border-bottom: 1px solid var(--border);
}
.modal-title-wrap { flex: 1 1 auto; min-width: 0; }
.modal-title {
    color: var(--text);
    font-size: 0.98rem;
    font-weight: 700;
    line-height: 1.45;
    word-break: break-all;
}
.modal-sub {
    margin-top: 3px;
    color: var(--text-faint);
    font-family: var(--font-mono);
    font-size: 0.74rem;
    word-break: break-all;
}
.modal-close {
    flex: none;
    width: 32px;
    height: 32px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border: 1px solid var(--border);
    border-radius: 50%;
    background: var(--surface-2);
    color: var(--text-dim);
    font-size: 18px;
    line-height: 1;
    cursor: pointer;
    transition: color 0.15s ease, border-color 0.15s ease, background 0.15s ease;
}
.modal-close:hover { color: var(--text); border-color: var(--border-strong); background: var(--surface-3); }
.modal-body {
    padding: 4px 18px 18px;
    overflow-y: auto;
    overscroll-behavior: contain;
    scrollbar-width: thin;
    scrollbar-color: var(--scrollbar-thumb) var(--scrollbar-track);
}
.modal-body::-webkit-scrollbar { width: 8px; }
.modal-body::-webkit-scrollbar-track { background: var(--scrollbar-track); }
.modal-body::-webkit-scrollbar-thumb { background: var(--scrollbar-thumb); border-radius: 999px; }
.modal-state { padding: 36px 12px; text-align: center; color: var(--text-dim); font-size: 0.85rem; }
.modal-state.error { color: var(--danger); }
.release-item { padding: 14px 0; border-bottom: 1px solid var(--border); }
.release-item:last-of-type { border-bottom: none; }
.release-top { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.release-tag {
    color: var(--accent);
    font-family: var(--font-mono);
    font-size: 0.84rem;
    font-weight: 700;
}
.release-name { color: var(--text); font-size: 0.88rem; font-weight: 600; }
.badge {
    padding: 1px 8px;
    border-radius: 999px;
    font-size: 0.68rem;
    font-weight: 700;
    line-height: 1.7;
}
.badge-latest { background: var(--accent-soft); color: var(--accent); }
.badge-pre { background: rgba(210, 153, 34, 0.16); color: #d29922; }
html[data-theme="light"] .badge-pre { color: #9a6700; }
.release-meta { margin-top: 5px; color: var(--text-faint); font-size: 0.74rem; }
.release-body {
    height: 128px;
    margin-top: 8px;
    padding: 10px 10px 10px 12px;
    overflow-y: auto;
    overscroll-behavior: contain;
    scrollbar-gutter: stable both-edges;
    scrollbar-width: thin;
    scrollbar-color: var(--scrollbar-thumb) var(--scrollbar-track);
    border: 1px solid var(--border);
    border-radius: 10px;
    background: var(--surface-2);
    color: var(--text-dim);
    font-size: 0.8rem;
    line-height: 1.7;
    white-space: pre-wrap;
    word-break: break-word;
    overflow-wrap: anywhere;
}
.release-body::-webkit-scrollbar { width: 8px; }
.release-body::-webkit-scrollbar-track { background: var(--scrollbar-track); }
.release-body::-webkit-scrollbar-thumb { background: var(--scrollbar-thumb); border-radius: 999px; }
.release-body::-webkit-scrollbar-thumb:hover { background: var(--scrollbar-thumb-hover); }
.release-assets { margin-top: 12px; }
.release-assets-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 12px;
    margin-bottom: 7px;
}
.release-assets-title { color: var(--text-dim); font-size: 0.76rem; font-weight: 600; }
.release-assets-summary {
    color: var(--text-faint);
    font-size: 0.72rem;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}
.asset-tabs {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-bottom: 10px;
}
.asset-tab {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 3px 8px 3px 10px;
    border: 1px solid var(--border);
    border-radius: 999px;
    background: var(--surface-2);
    color: var(--text-dim);
    font: inherit;
    font-size: 0.72rem;
    line-height: 1.5;
    cursor: pointer;
    transition: color 0.15s ease, border-color 0.15s ease, background 0.15s ease;
}
.asset-tab:hover { border-color: var(--border-strong); color: var(--text); }
.asset-tab:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.asset-tab.is-active { border-color: var(--accent); background: var(--accent-soft); color: var(--accent); }
.asset-tab-count {
    padding: 0 5px;
    border-radius: 999px;
    background: var(--surface-3);
    color: var(--text-faint);
    font-size: 0.66rem;
    font-variant-numeric: tabular-nums;
}
.asset-tab.is-active .asset-tab-count { background: var(--accent); color: var(--bg); }
.asset-group + .asset-group { margin-top: 12px; }
.asset-group[hidden] { display: none; }
.asset-group-title {
    display: flex;
    align-items: center;
    gap: 7px;
    margin-bottom: 5px;
    color: var(--text-dim);
    font-size: 0.7rem;
    font-weight: 600;
    letter-spacing: 0.02em;
}
.asset-group-title::after {
    content: '';
    flex: 1 1 auto;
    height: 1px;
    background: var(--border);
}
.asset-list {
    display: flex;
    flex-direction: column;
    gap: 4px;
}
.asset-row {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    min-width: 0;
    min-height: 42px;
    padding: 6px 9px;
    border: 1px solid var(--border);
    border-radius: 9px;
    background: var(--surface-2);
    color: var(--text);
    transition: border-color 0.15s ease, background 0.15s ease;
}
.asset-row:hover { border-color: var(--border-strong); background: var(--surface-3); color: var(--text); }
.asset-row:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.asset-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: none;
    width: 27px;
    height: 27px;
    border-radius: 7px;
    background: var(--surface-3);
    color: var(--text-dim);
    transition: background 0.15s ease, color 0.15s ease;
}
.asset-icon svg { width: 15px; height: 15px; }
.asset-row:hover .asset-icon { background: var(--accent-soft); color: var(--accent); }
.asset-info {
    display: flex;
    flex-direction: column;
    flex: 1 1 auto;
    min-width: 0;
    line-height: 1.4;
}
.asset-name {
    color: var(--text);
    font-family: var(--font-mono);
    font-size: 0.77rem;
    font-weight: 500;
    white-space: normal;
    overflow-wrap: anywhere;
    word-break: break-word;
}
.asset-base { color: var(--text); }
.asset-ext { color: var(--accent); font-weight: 600; }
.asset-size {
    margin-top: 1px;
    color: var(--text-faint);
    font-size: 0.69rem;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}
.asset-type {
    flex: none;
    align-self: center;
    max-width: 110px;
    padding: 1px 7px;
    overflow: hidden;
    border: 1px solid var(--border);
    border-radius: 999px;
    background: var(--surface-3);
    color: var(--text-dim);
    font-family: var(--font-mono);
    font-size: 0.64rem;
    line-height: 1.7;
    text-overflow: ellipsis;
    white-space: nowrap;
}
.asset-row[data-ext~="ext-exe"] .asset-type,
.asset-row[data-ext~="ext-msi"] .asset-type,
.asset-row[data-ext~="ext-msix"] .asset-type,
.asset-row[data-ext~="ext-msixbundle"] .asset-type,
.asset-row[data-ext~="ext-appx"] .asset-type,
.asset-row[data-ext~="ext-appxbundle"] .asset-type { color: #58a6ff; border-color: rgba(88, 166, 255, 0.4); }
.asset-row[data-ext~="ext-dmg"] .asset-type,
.asset-row[data-ext~="ext-pkg"] .asset-type,
.asset-row[data-ext~="ext-mpkg"] .asset-type { color: #bc8cff; border-color: rgba(188, 140, 255, 0.4); }
.asset-row[data-ext~="ext-deb"] .asset-type,
.asset-row[data-ext~="ext-rpm"] .asset-type,
.asset-row[data-ext~="ext-appimage"] .asset-type,
.asset-row[data-ext~="ext-snap"] .asset-type,
.asset-row[data-ext~="ext-flatpak"] .asset-type,
.asset-row[data-ext~="ext-nupkg"] .asset-type,
.asset-row[data-ext~="ext-apk"] .asset-type,
.asset-row[data-ext~="ext-aab"] .asset-type,
.asset-row[data-ext~="ext-ipa"] .asset-type { color: #3fb950; border-color: rgba(63, 185, 80, 0.4); }
.asset-row[data-ext~="ext-zip"] .asset-type,
.asset-row[data-ext~="ext-tar-gz"] .asset-type,
.asset-row[data-ext~="ext-tgz"] .asset-type,
.asset-row[data-ext~="ext-tar-xz"] .asset-type,
.asset-row[data-ext~="ext-tar-bz2"] .asset-type,
.asset-row[data-ext~="ext-tar-zst"] .asset-type,
.asset-row[data-ext~="ext-tar"] .asset-type,
.asset-row[data-ext~="ext-gz"] .asset-type,
.asset-row[data-ext~="ext-bz2"] .asset-type,
.asset-row[data-ext~="ext-xz"] .asset-type,
.asset-row[data-ext~="ext-zst"] .asset-type,
.asset-row[data-ext~="ext-lz"] .asset-type,
.asset-row[data-ext~="ext-lzma"] .asset-type,
.asset-row[data-ext~="ext-lz4"] .asset-type,
.asset-row[data-ext~="ext-cab"] .asset-type,
.asset-row[data-ext~="ext-7z"] .asset-type,
.asset-row[data-ext~="ext-rar"] .asset-type { color: #d29922; border-color: rgba(210, 153, 34, 0.4); }
.asset-row[data-ext~="ext-sha256"] .asset-type,
.asset-row[data-ext~="ext-sha512"] .asset-type,
.asset-row[data-ext~="ext-sha1"] .asset-type,
.asset-row[data-ext~="ext-md5"] .asset-type,
.asset-row[data-ext~="ext-sig"] .asset-type,
.asset-row[data-ext~="ext-asc"] .asset-type,
.asset-row[data-ext~="ext-pem"] .asset-type,
.asset-row[data-ext~="ext-crt"] .asset-type,
.asset-row[data-ext~="ext-cer"] .asset-type,
.asset-row[data-ext~="ext-sbom"] .asset-type,
.asset-row[data-ext~="ext-intoto-jsonl"] .asset-type,
.asset-row[data-ext~="ext-blockmap"] .asset-type { color: #39c5cf; border-color: rgba(57, 197, 207, 0.4); }
html[data-theme="light"] .asset-row[data-ext~="ext-exe"] .asset-type,
html[data-theme="light"] .asset-row[data-ext~="ext-msi"] .asset-type,
html[data-theme="light"] .asset-row[data-ext~="ext-msix"] .asset-type,
html[data-theme="light"] .asset-row[data-ext~="ext-msixbundle"] .asset-type,
html[data-theme="light"] .asset-row[data-ext~="ext-appx"] .asset-type,
html[data-theme="light"] .asset-row[data-ext~="ext-appxbundle"] .asset-type { color: #0969da; border-color: rgba(9, 105, 218, 0.35); }
html[data-theme="light"] .asset-row[data-ext~="ext-dmg"] .asset-type,
html[data-theme="light"] .asset-row[data-ext~="ext-pkg"] .asset-type,
html[data-theme="light"] .asset-row[data-ext~="ext-mpkg"] .asset-type { color: #8250df; border-color: rgba(130, 80, 223, 0.35); }
html[data-theme="light"] .asset-row[data-ext~="ext-deb"] .asset-type,
html[data-theme="light"] .asset-row[data-ext~="ext-rpm"] .asset-type,
html[data-theme="light"] .asset-row[data-ext~="ext-appimage"] .asset-type,
html[data-theme="light"] .asset-row[data-ext~="ext-snap"] .asset-type,
html[data-theme="light"] .asset-row[data-ext~="ext-flatpak"] .asset-type,
html[data-theme="light"] .asset-row[data-ext~="ext-nupkg"] .asset-type,
html[data-theme="light"] .asset-row[data-ext~="ext-apk"] .asset-type,
html[data-theme="light"] .asset-row[data-ext~="ext-aab"] .asset-type,
html[data-theme="light"] .asset-row[data-ext~="ext-ipa"] .asset-type { color: #1a7f37; border-color: rgba(26, 127, 55, 0.35); }
html[data-theme="light"] .asset-row[data-ext~="ext-zip"] .asset-type,
html[data-theme="light"] .asset-row[data-ext~="ext-tar-gz"] .asset-type,
html[data-theme="light"] .asset-row[data-ext~="ext-tgz"] .asset-type,
html[data-theme="light"] .asset-row[data-ext~="ext-tar-xz"] .asset-type,
html[data-theme="light"] .asset-row[data-ext~="ext-tar-bz2"] .asset-type,
html[data-theme="light"] .asset-row[data-ext~="ext-tar-zst"] .asset-type,
html[data-theme="light"] .asset-row[data-ext~="ext-tar"] .asset-type,
html[data-theme="light"] .asset-row[data-ext~="ext-gz"] .asset-type,
html[data-theme="light"] .asset-row[data-ext~="ext-bz2"] .asset-type,
html[data-theme="light"] .asset-row[data-ext~="ext-xz"] .asset-type,
html[data-theme="light"] .asset-row[data-ext~="ext-zst"] .asset-type,
html[data-theme="light"] .asset-row[data-ext~="ext-lz"] .asset-type,
html[data-theme="light"] .asset-row[data-ext~="ext-lzma"] .asset-type,
html[data-theme="light"] .asset-row[data-ext~="ext-lz4"] .asset-type,
html[data-theme="light"] .asset-row[data-ext~="ext-cab"] .asset-type,
html[data-theme="light"] .asset-row[data-ext~="ext-7z"] .asset-type,
html[data-theme="light"] .asset-row[data-ext~="ext-rar"] .asset-type { color: #9a6700; border-color: rgba(154, 103, 0, 0.35); }
html[data-theme="light"] .asset-row[data-ext~="ext-sha256"] .asset-type,
html[data-theme="light"] .asset-row[data-ext~="ext-sha512"] .asset-type,
html[data-theme="light"] .asset-row[data-ext~="ext-sha1"] .asset-type,
html[data-theme="light"] .asset-row[data-ext~="ext-md5"] .asset-type,
html[data-theme="light"] .asset-row[data-ext~="ext-sig"] .asset-type,
html[data-theme="light"] .asset-row[data-ext~="ext-asc"] .asset-type,
html[data-theme="light"] .asset-row[data-ext~="ext-pem"] .asset-type,
html[data-theme="light"] .asset-row[data-ext~="ext-crt"] .asset-type,
html[data-theme="light"] .asset-row[data-ext~="ext-cer"] .asset-type,
html[data-theme="light"] .asset-row[data-ext~="ext-sbom"] .asset-type,
html[data-theme="light"] .asset-row[data-ext~="ext-intoto-jsonl"] .asset-type,
html[data-theme="light"] .asset-row[data-ext~="ext-blockmap"] .asset-type { color: #1b7c83; border-color: rgba(27, 124, 131, 0.35); }
.asset-download {
    display: inline-flex;
    flex: none;
    color: var(--text-faint);
    transition: color 0.15s ease, transform 0.15s ease;
}
.asset-download svg { width: 14px; height: 14px; }
.asset-row:hover .asset-download { color: var(--accent); transform: translateY(1px); }
.modal-foot {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: center;
    gap: 10px;
    padding: 16px 0 4px;
}
.modal-foot .modal-state { padding: 0; }
body.modal-open { overflow: hidden; }
@media (max-width: 520px) {
    .search-form .btn { padding: 0 14px; font-size: 0.84rem; }
    .modal { padding: 10px 8px; }
    .modal-panel { max-height: 90vh; }
    .modal-head { padding: 14px; }
    .modal-body { padding: 2px 14px 14px; }
}
@media (max-width: 520px), (prefers-reduced-transparency: reduce) {
    .card,
    .theme-toggle {
        -webkit-backdrop-filter: none;
        backdrop-filter: none;
    }
    .card { background: var(--bg); }
    html[data-theme="light"] .card { background: #fff; }
    .theme-toggle { background: var(--bg); }
}

@media (max-width: 900px) {
    .shell {
        grid-template-columns: minmax(0, 1fr);
        max-width: 620px;
        padding: 76px 16px 32px;
    }
    .hero { padding: 32px 24px 28px; }
    .title { font-size: 1.7rem; }
    .hero::before { top: -120px; width: 380px; height: 260px; }
}
@media (max-width: 520px) {
    .shell { padding: 68px 14px 28px; gap: 16px; }
    .hero { padding: 26px 18px 22px; }
    .title { font-size: 1.5rem; }
    .brand { width: 58px; height: 58px; border-radius: 17px; }
    .brand svg { width: 28px; height: 28px; }
    .search-form { flex-direction: column; padding: 8px; }
    .search-form .btn { width: 100%; }
    .history-card { padding: 16px 14px; }
    .field { height: 48px; font-size: 16px; }
}
@media (prefers-reduced-motion: reduce) {
    .brand { animation: none; }
    .modal-panel { animation: none; }
    .theme-toggle,
    .btn,
    .history-item,
    .link-chip {
        transition: none;
    }
    .theme-toggle:hover,
    .theme-toggle.theme-auto:hover,
    .btn:active,
    .btn-primary:active,
    .history-item:hover,
    .history-item:focus-visible {
        transform: none;
    }
}
@media (max-width: 1240px) and (min-width: 901px), (max-width: 800px) {
    .shell { padding-top: calc(max(16px, env(safe-area-inset-top, 0px)) + 110px); }
}
`

function serveIndex() {
    const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="dark light">
<meta name="theme-color" id="themeColorMeta" content="#0d1117">
<title>GitHub 加速代理</title>
<script>${THEME_BOOT_JS}</script>
<style>${PAGE_BASE_CSS}${HOME_CSS}</style>
</head>
<body>
<div class="theme-controls">
    <button id="themeToggle" class="theme-toggle" type="button" title="切换白天/夜间模式（双击恢复自动切换）" aria-label="切换白天/夜间模式">${ICON_SUN}${ICON_MOON}</button>
    <button id="themeAuto" class="theme-toggle theme-auto" type="button" title="切换为自动模式（按北京时间切换深浅色）" aria-label="自动模式" aria-pressed="false">A</button>
</div>

<main class="shell">
    <section class="card hero">
        <div class="brand" aria-hidden="true">${ICON_GITHUB}</div>
        <h1 class="title">GitHub 加速代理</h1>
        <p class="subtitle">支持 API、Git Clone、Releases、Archive、Gist、Raw、Artifacts 等资源加速下载</p>

        <form id="searchForm" class="search-form" autocomplete="off">
            <div class="search-field">
                <input id="searchInput" class="field" type="text" name="q" placeholder="粘贴 GitHub 链接" required spellcheck="false" aria-label="GitHub 链接">
                <button id="clearInput" class="field-clear" type="button" hidden aria-label="清空输入内容" title="清空">×</button>
            </div>
            <button id="submitBtn" class="btn btn-primary" type="submit"><span id="submitLabel">Go</span>${ICON_ARROW}</button>
        </form>
        <p id="formHint" class="form-hint" role="status" aria-live="polite" hidden></p>

        <label class="switch-row" for="releaseModeToggle" title="开启后，粘贴 GitHub 仓库链接点「获取列表」会列出 Release；Release 文件直链仍直接下载">
            <input id="releaseModeToggle" type="checkbox" role="switch" aria-label="Release 列表模式">
            <span class="switch" aria-hidden="true"></span>
            <span>Release 列表模式</span>
        </label>

        <div class="links">
            <a class="link-chip" href="https://github.com/qfmc7040/CF-GH-Proxy/" target="_blank" rel="noopener">${ICON_GITHUB}项目源码</a>
            <a class="link-chip" href="https://github.akams.cn/" target="_blank" rel="noopener">${ICON_GLOBE}代理聚合</a>
        </div>

        <div class="foot">Powered by <b>Cloudflare Workers</b> · © QFMC</div>
    </section>

    <aside class="card history-card">
        <div class="panel-head">
            <div class="panel-title">${ICON_CLOCK}最近访问<span id="historyCount" class="count-badge"></span></div>
            <button id="clearHistory" class="clear-btn" type="button">清空</button>
        </div>
        <ul id="historyList" class="history-list"></ul>
    </aside>
</main>

<div id="releaseModal" class="modal" hidden>
    <div class="modal-backdrop" data-close-modal></div>
    <div class="modal-panel" role="dialog" aria-modal="true" aria-labelledby="releaseTitle">
        <div class="modal-head">
            <div class="modal-title-wrap">
                <div id="releaseTitle" class="modal-title">Release 列表</div>
                <div id="releaseSub" class="modal-sub"></div>
            </div>
            <button id="releaseClose" class="modal-close" type="button" data-close-modal aria-label="关闭">×</button>
        </div>
        <div id="releaseBody" class="modal-body"></div>
    </div>
</div>

<script>
(function () {
    var STORAGE_KEY = 'gh_proxy_history_v2';
    var MAX_HISTORY = 50;
    var list = document.getElementById('historyList');
    var form = document.getElementById('searchForm');
    var input = document.getElementById('searchInput');
    // 注意：不要命名为 clearBtn，后面的历史记录「清空」按钮用的是同名变量。
    var clearInputBtn = document.getElementById('clearInput');

    // 输入框清空按钮：有内容时才显示「×」，点击后清空并保持焦点。
    function syncClearButton() {
        if (!clearInputBtn || !input) return;
        clearInputBtn.hidden = input.value === '';
    }
    if (input) input.addEventListener('input', syncClearButton);
    if (clearInputBtn && input) {
        // 用 mousedown 阻止默认行为，避免点击时输入框失焦、光标跳回开头。
        clearInputBtn.addEventListener('mousedown', function (e) { e.preventDefault(); });
        clearInputBtn.addEventListener('click', function () {
            input.value = '';
            syncClearButton();
            input.focus();
        });
    }
    syncClearButton();

    function loadHistory() {
        try {
            var raw = localStorage.getItem(STORAGE_KEY);
            var data = raw ? JSON.parse(raw) : [];
            return Array.isArray(data) ? data : [];
        } catch (e) { return []; }
    }

    function extractFilename(url) {
        try {
            var obj = new URL(url);
            var parts = obj.pathname.split('/').filter(Boolean);
            if (!parts.length) return obj.hostname;
            var last = parts[parts.length - 1];
            if (last.indexOf('.') !== -1) return last;
            if (parts.length > 1) return parts[parts.length - 2] + '/' + last;
            return obj.hostname;
        } catch (e) { return url; }
    }

    function timeAgo(ts) {
        var seconds = Math.floor((Date.now() - ts) / 1000);
        if (seconds < 60) return '刚刚';
        var minutes = Math.floor(seconds / 60);
        if (minutes < 60) return minutes + ' 分钟前';
        var hours = Math.floor(minutes / 60);
        if (hours < 24) return hours + ' 小时前';
        return Math.floor(hours / 24) + ' 天前';
    }

    function targetUrl(url) {
        return location.origin + '/' + String(url).replace(/^https?:\\/\\//, '');
    }

    function renderHistory() {
        if (!list) return;
        var history = loadHistory();
        list.textContent = '';
        var badge = document.getElementById('historyCount');
        if (badge) badge.textContent = history.length ? String(history.length) : '';
        if (!history.length) {
            var empty = document.createElement('li');
            empty.className = 'history-empty';
            empty.textContent = '暂无访问记录';
            var tip = document.createElement('small');
            tip.textContent = '转发一次 GitHub 链接后会出现在这里';
            empty.appendChild(tip);
            list.appendChild(empty);
            return;
        }
        history.forEach(function (item) {
            var li = document.createElement('li');
            li.className = 'history-item';
            li.tabIndex = 0;
            li.setAttribute('role', 'link');

            var top = document.createElement('div');
            top.className = 'history-item-top';
            var name = document.createElement('span');
            name.className = 'history-name';
            name.textContent = item.filename || extractFilename(item.url);
            name.title = name.textContent;
            var arrow = document.createElement('span');
            arrow.className = 'history-arrow';
            arrow.textContent = '↗';
            arrow.setAttribute('aria-hidden', 'true');
            top.appendChild(name);
            top.appendChild(arrow);

            var url = document.createElement('div');
            url.className = 'history-url';
            url.textContent = item.url;
            url.title = item.url;

            var time = document.createElement('div');
            time.className = 'history-time';
            time.textContent = timeAgo(item.time);

            li.appendChild(top);
            li.appendChild(url);
            li.appendChild(time);

            function open() { window.location.href = targetUrl(item.url); }
            li.addEventListener('click', open);
            li.addEventListener('keydown', function (e) {
                if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
            });

            list.appendChild(li);
        });
    }

    function saveHistory(url) {
        var history = loadHistory().filter(function (item) { return item.url !== url; });
        history.unshift({ url: url, filename: extractFilename(url), time: Date.now() });
        if (history.length > MAX_HISTORY) history = history.slice(0, MAX_HISTORY);
        try { localStorage.setItem(STORAGE_KEY, JSON.stringify(history)); } catch (e) {}
        renderHistory();
    }

    var clearBtn = document.getElementById('clearHistory');
    if (clearBtn) {
        clearBtn.addEventListener('click', function () {
            try { localStorage.removeItem(STORAGE_KEY); } catch (e) {}
            renderHistory();
        });
    }

    if (form && input) {
        form.addEventListener('submit', function (e) {
            e.preventDefault();
            var val = input.value.trim();
            if (!val) return;
            // Release 列表模式：能识别为仓库链接时打开浮窗，否则继续按原逻辑跳转。
            if (window.GHReleaseMode && window.GHReleaseMode.enabled() &&
                window.GHReleaseMode.open(val) === true) {
                return;
            }
            if (!/^https?:\\/\\//i.test(val)) val = 'https://' + val;
            saveHistory(val);
            window.location.href = targetUrl(val);
        });
    }

    renderHistory();
})();
</script>
<script>(${releaseModeClient})();</script>
<script>${THEME_TOGGLE_JS}</script>
</body>
</html>`
    return new Response(html, {
        status: 200,
        headers: {
            'content-type': 'text/html; charset=utf-8',
            // 首页是纯静态模板，浏览器强缓存后刷新不再产生 Worker 请求，直接省每日额度。
            'cache-control': `public, max-age=${CONFIG.INDEX_TTL}`,
            ...CORS_HEADERS,
            ...SECURITY_HEADERS
        }
    })
}
