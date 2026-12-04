/**
 * 极小的 Node HTTP 封装：超时、重定向、压缩解压、JSON 解析、网络错误归一化、响应头小写化。
 *
 * 在 Electron/uTools 的 preload 中直接走 Node 原生 http/https 模块，
 * 不走渲染进程的 window.fetch（避免 CORS 预检与 Forbidden Header 限制）。
 */
const http = require('http')
const https = require('https')
const zlib = require('zlib')

class HttpError extends Error {
  constructor(message, { code = 'network-error', status, cause } = {}) {
    super(message)
    this.name = 'HttpError'
    this.code = code
    this.status = status
    if (cause !== undefined) this.cause = cause
  }
}

function lowerCaseHeaders(headers) {
  const out = {}
  if (headers === undefined || headers === null) return out
  for (const [key, value] of Object.entries(headers)) {
    out[String(key).toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value)
  }
  return out
}

function decompress(buffer, encoding) {
  const enc = String(encoding || '').toLowerCase().trim()
  if (enc === '' || enc === 'identity') return buffer
  try {
    if (enc === 'gzip' || enc === 'x-gzip') return zlib.gunzipSync(buffer)
    if (enc === 'deflate') return zlib.inflateSync(buffer)
    if (enc === 'br' && typeof zlib.brotliDecompressSync === 'function') return zlib.brotliDecompressSync(buffer)
  } catch {
    /* 响应头标了压缩但实际未压缩时，按原始字节返回 */
  }
  return buffer
}

function matchesNoProxy(hostname, noProxy) {
  if (!noProxy) return false
  const host = hostname.toLowerCase()
  for (const raw of String(noProxy).split(',')) {
    const entry = raw.trim().toLowerCase()
    if (!entry) continue
    if (entry === '*') return true
    const clean = entry.replace(/^\./, '')
    if (host === clean || host.endsWith('.' + clean)) return true
  }
  return false
}

function pickProxyUrl(target) {
  const noProxy = process.env.NO_PROXY || process.env.no_proxy
  if (matchesNoProxy(target.hostname, noProxy)) return null
  const raw = target.protocol === 'https:'
    ? (process.env.HTTPS_PROXY || process.env.https_proxy || process.env.ALL_PROXY || process.env.all_proxy)
    : (process.env.HTTP_PROXY || process.env.http_proxy || process.env.ALL_PROXY || process.env.all_proxy)
  if (!raw || !/^https?:\/\//i.test(raw)) return null
  try {
    return new URL(raw)
  } catch {
    return null
  }
}

function openProxyTunnel(proxyUrl, target, remainingMs) {
  return new Promise((resolve, reject) => {
    const transport = proxyUrl.protocol === 'https:' ? https : http
    const port = target.port || (target.protocol === 'https:' ? 443 : 80)
    const connectHeaders = { host: `${target.hostname}:${port}` }
    if (proxyUrl.username || proxyUrl.password) {
      const auth = Buffer.from(`${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`).toString('base64')
      connectHeaders['proxy-authorization'] = `Basic ${auth}`
    }
    let settled = false
    const finish = (fn, arg) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn(arg)
    }
    const req = transport.request({
      host: proxyUrl.hostname,
      port: proxyUrl.port || (proxyUrl.protocol === 'https:' ? 443 : 80),
      method: 'CONNECT',
      path: `${target.hostname}:${port}`,
      headers: connectHeaders,
    })
    const timer = setTimeout(() => {
      if (typeof req.destroy === 'function') req.destroy()
      const err = new Error('proxy tunnel timeout')
      err.name = 'TimeoutError'
      finish(reject, err)
    }, Math.max(500, remainingMs))
    req.on('connect', (res, socket) => {
      if (res.statusCode >= 200 && res.statusCode < 300) {
        finish(resolve, socket)
      } else {
        socket.destroy()
        finish(reject, new Error(`代理 CONNECT 返回 HTTP ${res.statusCode}`))
      }
    })
    req.on('error', (err) => finish(reject, err))
    req.end()
  })
}

async function sendOnce(url, { method, headers, body, deadline }) {
  const target = new URL(url)
  const isHttps = target.protocol === 'https:'
  if (!isHttps && target.protocol !== 'http:') {
    throw new HttpError(`不支持的协议：${target.protocol}`, { code: 'network-error' })
  }
  const remaining = Math.max(200, deadline - Date.now())
  const proxyUrl = pickProxyUrl(target)
  let tunnelSocket
  if (proxyUrl !== null && isHttps) {
    tunnelSocket = await openProxyTunnel(proxyUrl, target, remaining)
  }

  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (fn, arg) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn(arg)
    }

    const reqHeaders = Object.assign({}, headers)
    if (body !== undefined && body !== null) {
      const hasLength = Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-length')
      if (!hasLength) reqHeaders['content-length'] = Buffer.byteLength(typeof body === 'string' ? body : Buffer.from(body))
    }

    let req
    if (proxyUrl !== null && !isHttps) {
      const proxyTransport = proxyUrl.protocol === 'https:' ? https : http
      if (proxyUrl.username || proxyUrl.password) {
        const auth = Buffer.from(`${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`).toString('base64')
        reqHeaders['proxy-authorization'] = `Basic ${auth}`
      }
      reqHeaders.host = target.host
      req = proxyTransport.request({
        host: proxyUrl.hostname,
        port: proxyUrl.port || (proxyUrl.protocol === 'https:' ? 443 : 80),
        method,
        path: target.toString(),
        headers: reqHeaders,
      }, onResponse)
    } else if (tunnelSocket !== undefined) {
      req = https.request({
        host: target.hostname,
        port: target.port || 443,
        servername: target.hostname,
        method,
        path: target.pathname + target.search,
        headers: reqHeaders,
        socket: tunnelSocket,
        agent: false,
      }, onResponse)
    } else {
      // 经典两参数形式 (options, callback)：uTools 渲染进程里的 https.request
      // 是封装过的实现，不支持 (URL, options, callback) 三参数形式
      //（callback 会错位成 listener，报 ERR_INVALID_ARG_TYPE）。
      const transport = isHttps ? https : http
      req = transport.request({
        protocol: target.protocol,
        hostname: target.hostname,
        host: target.host,
        port: target.port || (isHttps ? 443 : 80),
        servername: isHttps ? target.hostname : undefined,
        method,
        path: target.pathname + target.search,
        headers: reqHeaders,
        agent: false,
      }, onResponse)
    }

    const timer = setTimeout(() => {
      const err = new Error('request timeout')
      err.name = 'TimeoutError'
      if (typeof req.destroy === 'function') req.destroy(err)
      finish(reject, err)
    }, Math.max(200, deadline - Date.now()))

    function onResponse(res) {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('error', (err) => finish(reject, err))
      res.on('end', () => {
        const raw = Buffer.concat(chunks)
        const decoded = decompress(raw, res.headers['content-encoding'])
        finish(resolve, {
          status: res.statusCode || 0,
          ok: (res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300,
          headers: lowerCaseHeaders(res.headers),
          text: decoded.toString('utf8'),
        })
      })
    }

    req.on('error', (err) => finish(reject, err))
    if (body !== undefined && body !== null) req.write(body)
    req.end()
  })
}

/**
 * @returns {Promise<{status:number, ok:boolean, headers:Record<string,string>, text:string, json:any, latencyMs:number}>}
 */
async function fetchJson(url, { method = 'GET', headers = {}, body, timeoutMs = 15000 } = {}) {
  const started = Date.now()
  const timeout = Math.max(1000, timeoutMs)
  const deadline = started + timeout

  let currentUrl = url
  let currentMethod = method
  let currentHeaders = Object.assign({}, headers)
  let currentBody = body
  let response

  try {
    for (let redirects = 0; redirects <= 5; redirects++) {
      response = await sendOnce(currentUrl, {
        method: currentMethod,
        headers: currentHeaders,
        body: currentBody,
        deadline,
      })
      const isRedirect = response.status === 301 || response.status === 302 || response.status === 303 || response.status === 307 || response.status === 308
      const location = response.headers.location
      if (!isRedirect || !location || redirects === 5) break
      const prevOrigin = new URL(currentUrl).origin
      const nextUrl = new URL(location, currentUrl)
      if (nextUrl.origin !== prevOrigin) {
        const cleaned = {}
        for (const [k, v] of Object.entries(currentHeaders)) {
          const low = k.toLowerCase()
          if (low === 'authorization' || low === 'x-api-key' || low === 'cookie') continue
          cleaned[k] = v
        }
        currentHeaders = cleaned
      }
      if (response.status === 303 || ((response.status === 301 || response.status === 302) && currentMethod === 'POST')) {
        currentMethod = 'GET'
        currentBody = undefined
      }
      currentUrl = nextUrl.toString()
    }
  } catch (error) {
    if (error instanceof HttpError) throw error
    const name = error && error.name ? error.name : ''
    if (name === 'TimeoutError' || name === 'AbortError') {
      throw new HttpError(`请求超时（${timeoutMs}ms）：${url}`, { code: 'timeout', cause: error })
    }
    // 附带第一帧堆栈：uTools 渲染进程内排障时卡片上能直接看到出错位置
    const frame = error && typeof error.stack === 'string'
      ? error.stack.split('\n').find((line) => /at /.test(line))
      : undefined
    throw new HttpError(`网络错误：${error && error.message ? error.message : String(error)}${frame ? `（${frame.trim()}）` : ''}`, { code: 'network-error', cause: error })
  }

  let json
  try {
    json = response.text === '' ? undefined : JSON.parse(response.text)
  } catch {
    json = undefined
  }
  return {
    status: response.status,
    ok: response.ok,
    headers: response.headers,
    text: response.text,
    json,
    latencyMs: Date.now() - started,
  }
}

module.exports = {
  HttpError,
  fetchJson,
}
