// HTTP core: request building, EXO2-HMAC-SHA256 signing, response decoding.

import { hmac } from '@noble/hashes/hmac.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { APIError, type APIErrorConstructor, type APIErrorEntry } from './errors.js'

export interface ClientCoreOptions {
  apiKey?: string
  apiSecret?: string
  endpoint: string
  userAgent: string
  fetchImpl?: typeof fetch
  /**
   * When set, the value (or the getter's return) is used verbatim as the
   * Authorization header instead of EXO2-HMAC-SHA256 signing with
   * apiKey/apiSecret. A getter that returns undefined falls back to signing.
   */
  authHeader?: string | (() => string | undefined)
}

export interface RequestOptions {
  /** Wire-serialized request body (JSON-serializable object). */
  body?: unknown
  /** Query parameters, already stringified by the generated code. */
  query?: Record<string, string>
  /** Decodes the parsed JSON response into the returned type. */
  decode?: (w: any) => any
  /** The error class declared by the operation for each status code. */
  errors?: Record<string, APIErrorConstructor>
  /**
   * When true, the operation is also available without credentials (marked
   * with an empty security requirement in the OpenAPI spec). Credentials
   * are not required in that case, and when the API rejects them (HTTP 401
   * or 403), the request is retried once without the Authorization header.
   */
  anonymous?: boolean
}

/**
 * isoDateTime formats a Date as an RFC 3339 string with second precision
 * (truncating sub-second digits), which is the format the API expects.
 */
export function isoDateTime(d: Date): string {
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z')
}

function isNode(): boolean {
  return typeof process !== 'undefined' && process.versions?.node !== undefined
}

export class ClientCore {
  private opts: ClientCoreOptions

  constructor(opts: ClientCoreOptions) {
    this.opts = opts
  }

  async request<T = any>(method: string, path: string, reqOpts: RequestOptions = {}): Promise<T> {
    const { body, query, decode, errors, anonymous } = reqOpts
    const bodyStr = body === undefined ? '' : JSON.stringify(body)
    const qs = buildQueryString(query)
    const url = this.opts.endpoint + path + (qs !== '' ? `?${qs}` : '')
    // The API verifies the signature against the full request path as received
    // on the wire, which includes any path prefix in the endpoint (e.g. /v2).
    const wirePath = new URL(url).pathname

    // User-Agent is only sent from Node.js: browser requests already carry
    // the browser's own User-Agent (and Origin), which identifies the client
    // better than a static SDK string would.
    const headers: Record<string, string> = {}
    if (isNode()) headers['User-Agent'] = this.opts.userAgent
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    // A custom auth header applies to every request, so an authenticated
    // client keeps sending its credentials on endpoints that also allow
    // anonymous access.
    const custom =
      this.opts.authHeader === undefined
        ? undefined
        : typeof this.opts.authHeader === 'function'
          ? this.opts.authHeader()
          : this.opts.authHeader
    let authHeader: string | undefined
    if (custom !== undefined) {
      authHeader = custom
    } else if (this.opts.apiKey !== undefined && this.opts.apiSecret !== undefined) {
      authHeader = signRequest({
        method,
        path: wirePath,
        body: bodyStr,
        query: query ?? {},
        apiKey: this.opts.apiKey,
        apiSecret: this.opts.apiSecret,
        expires: Math.floor(Date.now() / 1000) + 600,
      })
    } else if (!anonymous) {
      throw new Error('missing API credentials: apiKey and apiSecret are required')
    }
    if (authHeader !== undefined) headers['Authorization'] = authHeader

    const fetchImpl = this.opts.fetchImpl ?? fetch
    let resp = await fetchImpl(url, {
      method,
      headers,
      body: body !== undefined ? bodyStr : undefined,
    })

    // An operation available without credentials is retried once, without
    // the Authorization header, when the API rejects the credentials
    // (401 or 403): the caller may lack access rights to it, but the public
    // data it exposes is still served.
    if (anonymous && authHeader !== undefined && (resp.status === 401 || resp.status === 403)) {
      await resp.text() // discard the rejected response
      const retryHeaders = { ...headers }
      delete retryHeaders['Authorization']
      resp = await fetchImpl(url, {
        method,
        headers: retryHeaders,
        body: body !== undefined ? bodyStr : undefined,
      })
    }

    if (resp.status >= 400 && resp.status <= 599) {
      throw await toAPIError(resp, errors)
    }

    const text = await resp.text()
    if (text === '') return undefined as T
    const data = JSON.parse(text)
    return (decode !== undefined ? decode(data) : data) as T
  }
}

/**
 * signRequest produces the EXO2-HMAC-SHA256 Authorization header value.
 * The signed payload is
 * "<METHOD> <path>\n<body>\n<concatenated single-valued query params sorted by
 * name>\n\n<expires-unix>" and the header lists the sorted signed-query-args.
 * path must be the full request path as sent on the wire, including any
 * path prefix in the endpoint (e.g. /v2).
 */
export function signRequest(args: {
  method: string
  path: string
  body: string
  query: Record<string, string>
  apiKey: string
  apiSecret: string
  expires: number
}): string {
  const names = Object.keys(args.query).sort()
  const values = names.map((n) => args.query[n]).join('')
  const payload = [`${args.method} ${args.path}`, args.body, values, '', String(args.expires)].join(
    '\n',
  )
  // @noble/hashes is pure JS: synchronous HMAC-SHA256 in every environment
  // (Node and browsers) with no platform crypto dependency.
  const enc = new TextEncoder()
  const sig = hmac(sha256, enc.encode(args.apiSecret), enc.encode(payload))
  const signature = btoa(String.fromCharCode(...sig))

  const parts = [`EXO2-HMAC-SHA256 credential=${args.apiKey}`]
  if (names.length > 0) parts.push(`signed-query-args=${names.join(';')}`)
  parts.push(`expires=${args.expires}`, `signature=${signature}`)
  return parts.join(',')
}

function buildQueryString(query?: Record<string, string>): string {
  if (query === undefined) return ''
  const names = Object.keys(query).sort()
  if (names.length === 0) return ''
  return names.map((n) => `${encodeURIComponent(n)}=${encodeURIComponent(query[n])}`).join('&')
}

async function toAPIError(
  resp: Response,
  errors?: Record<string, APIErrorConstructor>,
): Promise<APIError> {
  const raw = await resp.text()
  let parsed: any
  try {
    parsed = JSON.parse(raw)
  } catch {
    parsed = undefined
  }

  let message: string
  let title: string | undefined
  let detail: string | undefined
  let entries: APIErrorEntry[] | undefined
  let response: unknown

  const ctor = errors?.[String(resp.status)]
  if (parsed !== undefined && typeof parsed === 'object' && !Array.isArray(parsed)) {
    message = typeof parsed.message === 'string' ? parsed.message : ''
    if (message === '' && typeof parsed.error === 'string') message = parsed.error
    if (typeof parsed.title === 'string') title = parsed.title
    if (typeof parsed.detail === 'string') detail = parsed.detail
    entries = parseErrorEntries(parsed.errors)
    // Only the status codes the operation declared get a typed body.
    if (ctor !== undefined) response = ctor.decode(parsed)
  } else {
    message = raw
  }

  if (ctor !== undefined) {
    return new ctor(resp.status, message, title, detail, entries, response)
  }
  return new APIError(resp.status, message, title, detail, entries, response)
}

function parseErrorEntries(raw: unknown): APIErrorEntry[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const entries: APIErrorEntry[] = []
  for (const e of raw) {
    if (e !== null && typeof e === 'object') {
      entries.push({
        detail: typeof e.detail === 'string' ? e.detail : '',
        location: typeof e.location === 'string' ? e.location : '',
      })
    } else if (typeof e === 'string') {
      entries.push({ detail: e, location: '' })
    }
  }
  return entries.length > 0 ? entries : undefined
}
