// The one error of the DroneDB client. `kind` is what the interface words and acts on; the
// message is the server's own where it sent one.

export class DroneDbError extends Error {
  /**
   * @param {string} kind
   * @param {string} message
   * @param {{ status?: number, cause?: unknown, retryable?: boolean, [extra: string]: unknown }} [details]
   */
  constructor(kind, message, { cause, ...details } = {}) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'DroneDbError'
    this.kind = kind
    Object.assign(this, details)
  }
}

export const isAbort = (error) => error?.name === 'AbortError'
export const abortError = () => new DOMException('The operation was cancelled', 'AbortError')
export const cancelledError = (cause) => new DroneDbError('cancelled', 'Cancelled', { cause })
