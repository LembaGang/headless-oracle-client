/**
 * @headlessoracle/client — TypeScript client for Headless Oracle V5.
 *
 * Wraps all Oracle REST endpoints with typed responses and optional
 * built-in receipt verification via @headlessoracle/verify.
 *
 * @example
 * ```ts
 * import { OracleClient } from '@headlessoracle/client'
 *
 * const client = new OracleClient({ apiKey: 'ok_live_...' })
 * const receipt = await client.getStatus('XNYS')
 * // receipt.status is 'OPEN' | 'CLOSED' | 'HALTED' | 'UNKNOWN'
 * if (receipt.status !== 'OPEN') throw new Error('Market not open — halting')
 * ```
 */

export type MarketStatus = 'OPEN' | 'CLOSED' | 'HALTED' | 'UNKNOWN'
export type ReceiptSource = 'SCHEDULE' | 'OVERRIDE' | 'SYSTEM'
export type ReceiptMode   = 'demo' | 'live'

export interface SignedReceipt {
  receipt_id:     string
  issued_at:      string
  expires_at:     string
  issuer:         string
  mic:            string
  status:         MarketStatus
  source:         ReceiptSource
  receipt_mode:   ReceiptMode
  schema_version: string
  public_key_id:  string
  reason?:        string
  signature:      string
}

export interface HealthReceipt {
  receipt_id:    string
  issued_at:     string
  expires_at:    string
  issuer:        string
  status:        'OK'
  source:        'SYSTEM'
  public_key_id: string
  signature:     string
  // Unsigned envelope fields (not in signature)
  exchange_count?:  number
  supported_mics?:  string[]
  data_coverage?:   { holidays: string[]; half_days: string[] }
  edge_case_count_current_year?: number
}

export interface LunchBreak {
  start: string  // local HH:MM
  end:   string  // local HH:MM
}

export interface ScheduleResponse {
  mic:                 string
  timezone:            string
  current_status:      MarketStatus
  next_open:           string | null
  next_close:          string | null
  lunch_break:         LunchBreak | null
  data_coverage_years: string[]
  note?:               string
}

export interface Exchange {
  mic:      string
  name:     string
  timezone: string
}

export interface ExchangesResponse {
  exchanges: Exchange[]
  count:     number
}

export interface BatchResponse {
  receipts: SignedReceipt[]
  count:    number
}

export interface KeyEntry {
  key_id:     string
  algorithm:  string
  format:     string
  public_key: string
  valid_from: string
  valid_until: string | null
}

export interface KeysResponse {
  keys:                  KeyEntry[]
  canonical_payload_spec: {
    description:     string
    receipt_fields:  string[]
    override_fields: string[]
    health_fields:   string[]
  }
}

export interface OracleClientOptions {
  /** API key for authenticated endpoints (/v5/status, /v5/batch). */
  apiKey?:  string
  /** Base URL override (useful for staging or self-hosted). */
  baseUrl?: string
  /** Fetch timeout in milliseconds. Default: 10000. */
  timeout?: number
  /**
   * If true, automatically verifies receipts using @headlessoracle/verify
   * before returning them. Throws if verification fails.
   * Requires @headlessoracle/verify to be installed.
   */
  verify?: boolean
  /**
   * Hex Ed25519 public key to use for verification (skips key registry fetch).
   * Only used when verify: true.
   */
  publicKey?: string
}

export class OracleError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly body: Record<string, unknown>,
  ) {
    super(`Oracle error ${statusCode}: ${body['error'] ?? JSON.stringify(body)}`)
    this.name = 'OracleError'
  }
}

export class OracleVerifyError extends Error {
  constructor(public readonly reason: string) {
    super(`Receipt verification failed: ${reason}`)
    this.name = 'OracleVerifyError'
  }
}

const DEFAULT_BASE = 'https://headlessoracle.com'

export class OracleClient {
  private readonly baseUrl:   string
  private readonly headers:   Record<string, string>
  private readonly timeout:   number
  private readonly doVerify:  boolean
  private readonly publicKey: string | undefined

  constructor(opts: OracleClientOptions = {}) {
    this.baseUrl   = (opts.baseUrl ?? DEFAULT_BASE).replace(/\/$/, '')
    this.timeout   = opts.timeout ?? 10_000
    this.doVerify  = opts.verify ?? false
    this.publicKey = opts.publicKey
    this.headers   = { 'Accept': 'application/json' }
    if (opts.apiKey) this.headers['X-Oracle-Key'] = opts.apiKey
  }

  // ── Public routes (no auth) ────────────────────────────────────────────────

  /** Fetch a signed demo receipt (no auth). Good for integration testing. */
  async getDemo(mic = 'XNYS'): Promise<SignedReceipt> {
    const receipt = await this.get<SignedReceipt>('/v5/demo', { mic })
    if (this.doVerify) await this.verifyReceipt(receipt)
    return receipt
  }

  /** Fetch the schedule (next open/close) for an exchange (no auth). */
  async getSchedule(mic = 'XNYS'): Promise<ScheduleResponse> {
    return this.get<ScheduleResponse>('/v5/schedule', { mic })
  }

  /** Fetch the directory of all supported exchanges (no auth). */
  async listExchanges(): Promise<ExchangesResponse> {
    return this.get<ExchangesResponse>('/v5/exchanges')
  }

  /** Fetch the public key registry and canonical payload spec (no auth). */
  async getKeys(): Promise<KeysResponse> {
    return this.get<KeysResponse>('/v5/keys')
  }

  /** Fetch a signed liveness receipt from the oracle (no auth). */
  async getHealth(): Promise<HealthReceipt> {
    return this.get<HealthReceipt>('/v5/health')
  }

  // ── Authenticated routes ───────────────────────────────────────────────────

  /** Fetch a signed live receipt (requires apiKey). */
  async getStatus(mic = 'XNYS'): Promise<SignedReceipt> {
    const receipt = await this.get<SignedReceipt>('/v5/status', { mic })
    if (this.doVerify) await this.verifyReceipt(receipt)
    return receipt
  }

  /**
   * Fetch signed receipts for multiple MICs in one request (requires apiKey).
   * Receipts are returned in the same order as the input array.
   */
  async getBatch(mics: string[]): Promise<BatchResponse> {
    const data = await this.get<BatchResponse>('/v5/batch', { mics: mics.join(',') })
    if (this.doVerify) {
      for (const receipt of data.receipts) {
        await this.verifyReceipt(receipt)
      }
    }
    return data
  }

  // ── Internal ──────────────────────────────────────────────────────────────

  private async get<T>(path: string, params?: Record<string, string>): Promise<T> {
    const url = new URL(this.baseUrl + path)
    if (params) {
      for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v)
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeout)

    try {
      const resp = await fetch(url.toString(), {
        headers: this.headers,
        signal: controller.signal,
      })
      const body = await resp.json() as Record<string, unknown>
      if (!resp.ok) throw new OracleError(resp.status, body)
      return body as T
    } finally {
      clearTimeout(timer)
    }
  }

  private async verifyReceipt(receipt: SignedReceipt | HealthReceipt): Promise<void> {
    // Dynamic import so @headlessoracle/verify is an optional peer dep.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let verify: (r: any, opts?: any) => Promise<{ valid: boolean; reason?: string }>
    try {
      const mod = await import('@headlessoracle/verify')
      verify = mod.verify
    } catch {
      throw new Error(
        'verify: true requires @headlessoracle/verify — run: npm install @headlessoracle/verify',
      )
    }

    const result = await verify(receipt, this.publicKey ? { publicKey: this.publicKey } : undefined)
    if (!result.valid) throw new OracleVerifyError(result.reason ?? 'UNKNOWN')
  }
}
