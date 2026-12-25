import {ApiError} from './errors.js'
import {createHash} from 'node:crypto'
import {chmod, mkdir, readFile, rename, unlink, writeFile} from 'node:fs/promises'
import {dirname} from 'node:path'

const DEFAULT_TIMEOUT = 60000
const DEFAULT_MIN_INTERVAL = 200
const DEFAULT_SID_TTL = 12 * 60 * 60 * 1000
const SID_EXPIRY_SKEW = 60 * 1000
const MAX_RETRY_AFTER_MS = 30 * 1000

// 全局串行队列状态
let queueTail = Promise.resolve()
let lastRequestStartedAt = 0

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function enqueueGlobal(task, minIntervalMs) {
  const run = async () => {
    const wait = lastRequestStartedAt + minIntervalMs - Date.now()
    if (wait > 0) {
      await sleep(wait)
    }
    lastRequestStartedAt = Date.now()
    return task()
  }
  const result = queueTail.then(run, run)
  queueTail = result.then(() => undefined, () => undefined)
  return result
}

async function cancelResponseBody(response) {
  try {
    if (response?.body && typeof response.body.cancel === 'function') {
      await response.body.cancel()
    }
  } catch {
    // 忽略取消响应体失败
  }
}

function getRetryAfterMs(headers) {
  const raw = headers?.get?.('retry-after')
  if (raw !== null && raw !== undefined && raw !== '') {
    const seconds = Number(raw)
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS)
    }
    const time = Date.parse(raw)
    if (!Number.isNaN(time)) {
      return Math.min(Math.max(0, time - Date.now()), MAX_RETRY_AFTER_MS)
    }
  }
  return 2000
}

function getSetCookieHeaders(headers) {
  if (!headers) {
    return []
  }
  if (typeof headers.getSetCookie === 'function') {
    const list = headers.getSetCookie()
    if (Array.isArray(list) && list.length > 0) {
      return list
    }
  }
  if (typeof headers.raw === 'function') {
    const raw = headers.raw()
    const list = raw?.['set-cookie']
    if (Array.isArray(list)) {
      return list
    }
    if (typeof list === 'string') {
      return [list]
    }
  }
  if (typeof headers.get === 'function') {
    const single = headers.get('set-cookie')
    if (single) {
      // 只按“逗号后紧跟新 cookie 名=”拆分，避免拆坏 Expires 中的逗号
      return String(single).split(/,(?=\s*[^;,\s]+=)/)
    }
  }
  return []
}

function unquote(value) {
  const text = String(value)
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    return text.slice(1, -1)
  }
  return text
}

function parseCookieHeader(line) {
  if (!line || typeof line !== 'string') {
    return null
  }
  const parts = line.split(';')
  const first = parts.shift()?.trim()
  if (!first) {
    return null
  }
  const eq = first.indexOf('=')
  if (eq < 0) {
    return null
  }
  const name = first.slice(0, eq).trim()
  const value = first.slice(eq + 1).trim()

  let maxAge
  let expires
  for (const part of parts) {
    const idx = part.indexOf('=')
    if (idx < 0) {
      continue
    }
    const key = part.slice(0, idx).trim().toLowerCase()
    const val = part.slice(idx + 1).trim()
    if (key === 'max-age' && val !== '') {
      const number = Number(unquote(val))
      if (Number.isFinite(number)) {
        maxAge = number
      }
    } else if (key === 'expires') {
      const time = Date.parse(val)
      if (!Number.isNaN(time)) {
        expires = time
      }
    }
  }

  let expiresAt
  if (maxAge !== undefined) {
    expiresAt = Date.now() + maxAge * 1000
  } else if (expires !== undefined) {
    expiresAt = expires
  }

  return {name, value, expiresAt, maxAge, expires}
}

export class ParatranzClient {
  #baseUrl
  #origin
  #token
  #tokenFingerprint
  #timeoutMs
  #fetch
  #allowWrite
  #sessionPath
  #minIntervalMs

  #sid = null
  #sidExpiresAt = 0
  #sidEpoch = 0
  #sessionLoaded = false
  #sessionLoadPromise = null
  #sidRefreshPromise = null

  constructor({
    baseUrl,
    token,
    timeoutMs = DEFAULT_TIMEOUT,
    fetchImpl = globalThis.fetch,
    allowWrite = false,
    sessionPath,
    minIntervalMs = DEFAULT_MIN_INTERVAL
  }) {
    this.#baseUrl = String(baseUrl).replace(/\/+$/, '')
    this.#origin = new URL(this.#baseUrl).origin
    this.#token = token
    const tokenText = token === undefined || token === null ? '' : String(token)
    this.#tokenFingerprint = createHash('sha256').update(tokenText).digest('hex')
    this.#timeoutMs = timeoutMs
    this.#fetch = fetchImpl
    this.#allowWrite = Boolean(allowWrite)
    this.#sessionPath = sessionPath || null

    const interval = Number(minIntervalMs)
    this.#minIntervalMs = Number.isFinite(interval) && interval >= 0
      ? interval
      : DEFAULT_MIN_INTERVAL
  }

  #buildUrl(path, query) {
    const url = new URL(this.#baseUrl + path)
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value === undefined || value === null) {
          continue
        }
        for (const item of Array.isArray(value) ? value : [value]) {
          if (item === false) {
            continue
          }
          url.searchParams.append(key, String(item))
        }
      }
    }
    return url
  }

  async #fetchWithRateRetry(url, init) {
    return enqueueGlobal(async () => {
      let response = await this.#fetch(url, {
        ...init,
        signal: AbortSignal.timeout(this.#timeoutMs)
      })

      if (response.status === 429) {
        const delay = getRetryAfterMs(response.headers)
        await cancelResponseBody(response)
        await sleep(delay)

        const wait = lastRequestStartedAt + this.#minIntervalMs - Date.now()
        if (wait > 0) {
          await sleep(wait)
        }
        lastRequestStartedAt = Date.now()

        response = await this.#fetch(url, {
          ...init,
          signal: AbortSignal.timeout(this.#timeoutMs)
        })
      }

      return response
    }, this.#minIntervalMs)
  }

  async #handleResponse(response, redirect, context) {
    if (redirect === 'manual' && response.status >= 300 && response.status < 400) {
      return {status: response.status, location: response.headers.get('location')}
    }

    if (!response.ok) {
      throw await this.#parseError(response, context)
    }

    if (response.status === 204) {
      return null
    }

    const contentType = response.headers.get('content-type') || ''
    if (contentType.includes('application/json')) {
      return response.json()
    }
    return response.text()
  }

  async #parseError(response, context) {
    let payload = null
    try {
      payload = await response.json()
    } catch {
      // 非 JSON 错误体，使用状态码文案
    }
    const message = payload?.message || response.statusText || 'Request failed'
    return new ApiError(message, {
      status: response.status,
      code: payload?.code,
      requestId: payload?.id,
      method: context?.method,
      path: context?.path
    })
  }

  #wrapSidError(err) {
    if (err && err.code === 'PARATRANZ_SID_ERROR') {
      return err
    }
    const detail = err?.message || String(err)
    const wrapped = new Error(
      `获取 ParaTranz 写操作会话(sid)失败，已取消写操作且不会回退为 token：${detail}`,
      {cause: err}
    )
    wrapped.code = 'PARATRANZ_SID_ERROR'
    return wrapped
  }

  #loadSession() {
    if (this.#sessionLoaded) {
      return Promise.resolve()
    }
    if (this.#sessionLoadPromise) {
      return this.#sessionLoadPromise
    }

    const load = (async () => {
      try {
        if (this.#sessionPath) {
          const text = await readFile(this.#sessionPath, 'utf8')
          const data = JSON.parse(text)
          const expiresAt = Number(data?.expiresAt)
          if (
            data &&
            typeof data.sid === 'string' &&
            data.sid.length > 0 &&
            Number.isFinite(expiresAt) &&
            data.origin === this.#origin &&
            data.tokenFingerprint === this.#tokenFingerprint &&
            Date.now() < expiresAt - SID_EXPIRY_SKEW
          ) {
            this.#sid = data.sid
            this.#sidExpiresAt = expiresAt
            this.#sidEpoch += 1
          }
        }
      } catch {
        // 忽略不存在、损坏或无效的会话文件
      } finally {
        this.#sessionLoaded = true
      }
    })()

    const p = load.finally(() => {
      this.#sessionLoadPromise = null
    })
    this.#sessionLoadPromise = p
    return p
  }

  // 多进程并发时，别的进程可能已刷新 sid 并落盘；401 时先重读，
  // 避免本进程再刷新一遍把对方的 sid 顶掉、互相 401。
  async #reloadPersistedSession() {
    if (!this.#sessionPath) {
      return false
    }
    try {
      const data = JSON.parse(await readFile(this.#sessionPath, 'utf8'))
      const expiresAt = Number(data?.expiresAt)
      if (
        typeof data?.sid === 'string' &&
        data.sid.length > 0 &&
        data.sid !== this.#sid &&
        Number.isFinite(expiresAt) &&
        data.origin === this.#origin &&
        data.tokenFingerprint === this.#tokenFingerprint &&
        Date.now() < expiresAt - SID_EXPIRY_SKEW
      ) {
        this.#sid = data.sid
        this.#sidExpiresAt = expiresAt
        this.#sidEpoch += 1
        return true
      }
    } catch {
      // 文件不存在/损坏/正被写入时按未重载处理
    }
    return false
  }

  #isSidUsable() {
    return Boolean(this.#sid) &&
      Number.isFinite(this.#sidExpiresAt) &&
      Date.now() < this.#sidExpiresAt - SID_EXPIRY_SKEW
  }

  async #getSid(forceRefresh) {
    await this.#loadSession()

    if (this.#sidRefreshPromise) {
      return this.#sidRefreshPromise
    }

    if (!forceRefresh && this.#isSidUsable()) {
      return this.#sid
    }

    return this.#refreshSid()
  }

  #refreshSid() {
    if (this.#sidRefreshPromise) {
      return this.#sidRefreshPromise
    }

    const p = this.#doRefreshSid()
      .catch(async err => {
        await this.#invalidateSid()
        throw err
      })
      .finally(() => {
        if (this.#sidRefreshPromise === p) {
          this.#sidRefreshPromise = null
        }
      })

    this.#sidRefreshPromise = p
    return p
  }

  async #doRefreshSid() {
    if (!this.#token) {
      throw new Error('缺少 token，无法换取 sid')
    }

    const url = new URL('/oauth/token', this.#origin)
    const response = await this.#fetchWithRateRetry(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${this.#token}`
      },
      redirect: 'manual'
    })

    const isRedirect = response.status >= 300 && response.status < 400
    if (!response.ok && !isRedirect) {
      throw await this.#parseError(response, {method: 'GET', path: '/oauth/token'})
    }

    const cookieLines = getSetCookieHeaders(response.headers)
    let sid = null
    let cookieExpiresAt
    const now = Date.now()

    for (const line of cookieLines) {
      const cookie = parseCookieHeader(line)
      if (!cookie) {
        continue
      }

      if (cookie.name === 'sid' && cookie.value) {
        const sidValue = unquote(cookie.value)
        if (!sidValue) {
          continue
        }
        const expiredByMaxAge = cookie.maxAge !== undefined && cookie.maxAge <= 0
        const expiredByExpires =
          cookie.expires !== undefined &&
          cookie.expires <= now + SID_EXPIRY_SKEW
        if (expiredByMaxAge || expiredByExpires) {
          continue
        }
        sid = sidValue
        cookieExpiresAt = cookie.expiresAt
      } else if (cookie.name === 'user') {
        try {
          // user cookie 为 URL 编码的 JSON
          const decoded = decodeURIComponent(unquote(cookie.value))
          JSON.parse(decoded)
        } catch {
          // user Cookie 解析失败不影响 sid
        }
      }
    }

    await cancelResponseBody(response)

    if (!sid) {
      throw new Error('换 sid 失败：/oauth/token 响应未包含有效的 sid Cookie')
    }

    this.#sid = sid
    this.#sidExpiresAt = cookieExpiresAt !== undefined
      ? cookieExpiresAt
      : now + DEFAULT_SID_TTL
    this.#sidEpoch += 1

    await this.#persistSession()
    return sid
  }

  async #deletePersistedSession(expectedSid) {
    if (!this.#sessionPath) {
      return
    }
    try {
      if (expectedSid) {
        // 别的进程已写入更新的 sid 时不要删它的会话文件
        const data = JSON.parse(await readFile(this.#sessionPath, 'utf8'))
        if (data?.sid && data.sid !== expectedSid) {
          return
        }
      }
      await unlink(this.#sessionPath)
    } catch {
      // 忽略不存在、损坏或删除失败
    }
  }

  async #invalidateSid() {
    const oldSid = this.#sid
    this.#sid = null
    this.#sidExpiresAt = 0
    this.#sidEpoch += 1
    await this.#deletePersistedSession(oldSid)
  }

  async #persistSession() {
    if (!this.#sessionPath) {
      return
    }

    const data = JSON.stringify({
      sid: this.#sid,
      expiresAt: this.#sidExpiresAt,
      origin: this.#origin,
      tokenFingerprint: this.#tokenFingerprint
    })

    try {
      const dir = dirname(this.#sessionPath)
      if (dir) {
        await mkdir(dir, {recursive: true})
      }
      // 原子落盘：先写临时文件再 rename，避免并发进程读到半截 JSON
      const tmpPath = `${this.#sessionPath}.tmp-${process.pid}-${Date.now()}`
      await writeFile(tmpPath, data, {mode: 0o600})
      await chmod(tmpPath, 0o600).catch(() => {})
      await rename(tmpPath, this.#sessionPath)
    } catch {
      // 落盘失败不影响请求
    }
  }

  async request(method, path, {
    query,
    body,
    formData,
    redirect = 'follow',
    dryRun = false
  } = {}) {
    const upperMethod = String(method).toUpperCase()
    const isWrite = upperMethod !== 'GET' && upperMethod !== 'HEAD'

    // dryRun 不发请求，也不触发写安全门
    if (dryRun) {
      return {dryRun: true, method: upperMethod, path, body}
    }

    if (isWrite && !this.#allowWrite) {
      throw new Error('写操作被禁用：请设置 PARATRANZ_ALLOW_WRITE=1 以启用 POST/PUT/DELETE')
    }

    const url = this.#buildUrl(path, query)
    const baseHeaders = {}
    let payload

    if (formData !== undefined && formData !== null) {
      payload = formData
    } else if (body !== undefined) {
      baseHeaders['Content-Type'] = 'application/json'
      payload = JSON.stringify(body)
    }

    let sid
    let sidEpoch = 0
    if (isWrite) {
      try {
        sid = await this.#getSid(false)
        sidEpoch = this.#sidEpoch
      } catch (err) {
        throw this.#wrapSidError(err)
      }
    }

    let authRetried = false

    while (true) {
      const headers = {...baseHeaders}
      if (isWrite) {
        // 写操作绝不能带 Authorization
        headers.Cookie = `sid=${sid}`
      } else {
        headers.Authorization = `Bearer ${this.#token}`
      }

      const response = await this.#fetchWithRateRetry(url, {
        method: upperMethod,
        headers,
        body: payload,
        redirect
      })

      if (isWrite && response.status === 401) {
        if (!authRetried) {
          await cancelResponseBody(response)
          authRetried = true

          try {
            if (this.#sidEpoch === sidEpoch) {
              if (await this.#reloadPersistedSession()) {
                sid = this.#sid
              } else {
                await this.#invalidateSid()
                sid = await this.#getSid(true)
              }
            } else {
              sid = await this.#getSid(false)
            }
            sidEpoch = this.#sidEpoch
          } catch (err) {
            throw this.#wrapSidError(err)
          }

          continue
        }

        if (this.#sidEpoch === sidEpoch) {
          await this.#invalidateSid()
        }
        return await this.#handleResponse(response, redirect, {method: upperMethod, path})
      }

      return await this.#handleResponse(response, redirect, {method: upperMethod, path})
    }
  }

  get(path, query) {
    return this.request('GET', path, {query})
  }

  post(path, body, query, options = {}) {
    return this.request('POST', path, {
      body,
      query,
      dryRun: options?.dryRun
    })
  }

  put(path, body, query, options = {}) {
    return this.request('PUT', path, {
      body,
      query,
      dryRun: options?.dryRun
    })
  }

  delete(path, query, options = {}) {
    return this.request('DELETE', path, {
      query,
      dryRun: options?.dryRun
    })
  }

  getRedirect(path, query, options = {}) {
    return this.request('GET', path, {
      query,
      redirect: 'manual',
      dryRun: options?.dryRun
    })
  }

  postForm(path, formData, query, options = {}) {
    if (options?.dryRun) {
      return Promise.resolve({dryRun: true, method: 'POST', path})
    }
    return this.request('POST', path, {formData, query})
  }
}
