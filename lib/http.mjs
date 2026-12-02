/** 极小的 HTTP 封装：超时、JSON 解析、网络错误归一化、响应头小写化。 */

// uTools 兼容垫片：老 preload 运行时（Node <18）没有全局 fetch / AbortSignal.timeout。
// 有原生 fetch 时这段完全不生效；没有就用 node:https 补一个最小实现。
import { request as httpsRequest } from 'node:https'
if (typeof globalThis.AbortSignal?.timeout !== 'function' && typeof globalThis.AbortController === 'function') {
  globalThis.AbortSignal.timeout = (ms) => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(new DOMException('The operation was aborted.', 'TimeoutError')), ms)
    return controller.signal
  }
}
if (typeof globalThis.fetch !== 'function') {
  globalThis.fetch = (url, options = {}) =>
    new Promise((resolve, reject) => {
      const target = new URL(url)
      const req = httpsRequest(
        target,
        { method: options.method ?? 'GET', headers: options.headers ?? {} },
        (res) => {
          const chunks = []
          res.on('data', (chunk) => chunks.push(chunk))
          res.on('end', () =>
            resolve({
              status: res.statusCode,
              ok: res.statusCode >= 200 && res.statusCode < 300,
              headers: new Map(
                Object.entries(res.headers).map(([key, value]) => [
                  key,
                  Array.isArray(value) ? value.join(', ') : String(value),
                ]),
              ),
              text: async () => Buffer.concat(chunks).toString('utf8'),
            }),
          )
        },
      )
      req.on('error', reject)
      if (options.signal) {
        if (options.signal.aborted) req.destroy(new DOMException('The operation was aborted.', 'TimeoutError'))
        else options.signal.addEventListener('abort', () => req.destroy(new DOMException('The operation was aborted.', 'TimeoutError')))
      }
      if (options.body !== undefined) req.write(options.body)
      req.end()
    })
}

export class HttpError extends Error {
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
  for (const [key, value] of headers) out[String(key).toLowerCase()] = value
  return out
}

/**
 * @returns {Promise<{status:number, ok:boolean, headers:Record<string,string>, text:string, json:any, latencyMs:number}>}
 */
export async function fetchJson(url, { method = 'GET', headers = {}, body, timeoutMs = 15000 } = {}) {
  const started = Date.now()
  const signal = AbortSignal.timeout(Math.max(1000, timeoutMs))
  let response
  try {
    response = await fetch(url, { method, headers, body, signal })
  } catch (error) {
    const name = error?.name ?? ''
    if (name === 'TimeoutError' || name === 'AbortError') {
      throw new HttpError(`请求超时（${timeoutMs}ms）：${url}`, { code: 'timeout', cause: error })
    }
    throw new HttpError(`网络错误：${error?.message ?? String(error)}`, { code: 'network-error', cause: error })
  }

  const text = await response.text()
  let json
  try {
    json = text === '' ? undefined : JSON.parse(text)
  } catch {
    json = undefined
  }
  return {
    status: response.status,
    ok: response.ok,
    headers: lowerCaseHeaders(response.headers),
    text,
    json,
    latencyMs: Date.now() - started,
  }
}
