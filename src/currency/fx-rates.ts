// The exchange rates every price is converted with.
//
// One live snapshot (GBP-based rates from the feed, see CurrencyService) is held in memory
// and refreshed every 30 minutes. Conversions read it through convertCurrency.
//
// A payment is checked again when it is fulfilled, sometimes minutes or days later, and the
// rates will have moved by then. So checkout records the snapshot it priced with
// (`fxRatesId` on the intent) and fulfilment re-prices inside that same snapshot with
// withFxSnapshot, which scopes it to that async call chain only.
import { AsyncLocalStorage } from 'node:async_hooks'
import { STATIC_PER_USD } from './static-rates'

export interface FxSnapshot {
  /** FxRateCache row id; null for the fixed table. */
  id: string | null
  /** Units of each currency per 1 USD. */
  perUsd: Readonly<Record<string, number>>
  fetchedAt: number
  source: 'live' | 'static'
}

/** Marker stored on intents priced with the fixed table. */
export const STATIC_FX_ID = 'static'

export const STATIC_SNAPSHOT: FxSnapshot = Object.freeze({
  id: null,
  perUsd: STATIC_PER_USD,
  fetchedAt: 0,
  source: 'static' as const,
})

let live: FxSnapshot | null = null
const scoped = new AsyncLocalStorage<FxSnapshot>()

export function setLiveSnapshot(snapshot: FxSnapshot | null): void {
  live = snapshot
}

/** The latest live snapshot, or the fixed table when there is none. */
export function currentSnapshot(): FxSnapshot {
  return live ?? STATIC_SNAPSHOT
}

/** The snapshot conversions use right now: the one scoped to this call, else the current one. */
export function activeSnapshot(): FxSnapshot {
  return scoped.getStore() ?? currentSnapshot()
}

/** Runs `fn` (and everything it awaits) with conversions pinned to `snapshot`. */
export function withFxSnapshot<T>(snapshot: FxSnapshot, fn: () => T): T {
  return scoped.run(snapshot, fn)
}

/** The id to record on an intent priced with `snapshot`. */
export function snapshotRef(snapshot: FxSnapshot): string {
  return snapshot.id ?? STATIC_FX_ID
}

/** Units of `currency` per USD in the active snapshot (fixed table for currencies it lacks). */
export function perUsdRate(currency: string): number {
  const rate = activeSnapshot().perUsd[currency] ?? STATIC_PER_USD[currency]
  if (rate) return rate
  console.warn(`[convertCurrency] No exchange rate for ${currency}, treating as USD`)
  return 1
}

/**
 * GBP-based feed rates (units per 1 GBP) to units per USD, filling any currency the feed
 * lacks from the fixed table so a gap never falls back to 1:1.
 */
export function gbpRatesToPerUsd(gbpRates: Record<string, number>): Record<string, number> {
  const usdPerGbp = gbpRates.USD
  if (!(usdPerGbp > 0)) throw new Error('Rates have no USD')
  const perUsd: Record<string, number> = { ...STATIC_PER_USD }
  for (const [code, rate] of Object.entries(gbpRates)) {
    if (typeof rate === 'number' && Number.isFinite(rate) && rate > 0) perUsd[code.toUpperCase()] = rate / usdPerGbp
  }
  perUsd.USD = 1
  return perUsd
}

/** Main currencies a new snapshot is sanity-checked on. */
const CHECKED = ['USD', 'EUR', 'GBP', 'NGN', 'CAD', 'AUD', 'ZAR', 'KES', 'GHS']
/** Largest move between two snapshots (30 minutes apart) accepted without a human look. */
export const MAX_SNAPSHOT_MOVE = 0.1

/**
 * Why a new snapshot should not be used, or null when it looks sane: every checked
 * currency present and positive, and none moved more than MAX_SNAPSHOT_MOVE from the
 * previous live snapshot. Guards against a broken or spoofed feed repricing everything.
 */
export function rejectSnapshot(
  next: Readonly<Record<string, number>>,
  previous: Readonly<Record<string, number>> | null,
): string | null {
  for (const code of CHECKED) {
    const rate = next[code]
    if (!(typeof rate === 'number' && Number.isFinite(rate) && rate > 0)) return `missing or invalid ${code}`
    const before = previous?.[code]
    if (before && Math.abs(rate / before - 1) > MAX_SNAPSHOT_MOVE) {
      return `${code} moved ${((rate / before - 1) * 100).toFixed(1)}% since the last snapshot`
    }
  }
  return null
}
