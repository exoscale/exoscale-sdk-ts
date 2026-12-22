// Structured API errors.

export interface APIErrorEntry {
  detail: string
  location: string
}

const STATUS_TEXTS: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  409: 'Conflict',
  412: 'Precondition Failed',
  415: 'Unsupported Media Type',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  501: 'Not Implemented',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
  504: 'Gateway Timeout',
}

export class APIError<T = unknown> extends Error {
  readonly status: number
  readonly title?: string
  readonly detail?: string
  readonly entries?: APIErrorEntry[]
  /** The error body decoded into the type the spec declares for this status code. */
  readonly response?: T

  constructor(
    status: number,
    message: string,
    title?: string,
    detail?: string,
    entries?: APIErrorEntry[],
    response?: T,
  ) {
    super(formatMessage(status, message, title, detail))
    this.name = 'APIError'
    this.status = status
    this.title = title
    this.detail = detail
    this.entries = entries
    this.response = response
  }

  static statusText(status: number): string {
    return STATUS_TEXTS[status] ?? `HTTP error ${status}`
  }

  static isNotFound(e: unknown): e is APIError {
    return e instanceof APIError && e.status === 404
  }

  static isConflict(e: unknown): e is APIError {
    return e instanceof APIError && e.status === 409
  }
}

// The generated error class constructors; response is any because each class specializes APIError<T>.
export interface APIErrorConstructor {
  new (
    status: number,
    message: string,
    title?: string,
    detail?: string,
    entries?: APIErrorEntry[],
    response?: any,
  ): APIError
  decode(w: any): unknown
}

// "StatusText: title: message: detail"; empty parts and title==status text are dropped.
function formatMessage(
  status: number,
  message: string,
  title: string | undefined,
  detail: string | undefined,
): string {
  const statusText = APIError.statusText(status)
  const parts = [
    title !== undefined && title !== '' && title !== statusText ? title : undefined,
    message !== '' ? message : undefined,
    detail,
  ].filter((p): p is string => p !== undefined)
  return parts.length > 0 ? `${statusText}: ${parts.join(': ')}` : statusText
}
