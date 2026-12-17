import { Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common'
import { Cron, CronExpression } from '@nestjs/schedule'
import { PrismaService } from '../common/prisma.service'
import { AlertService } from '../common/alert.service'
import {
  currentSnapshot,
  FxSnapshot,
  gbpRatesToPerUsd,
  rejectSnapshot,
  setLiveSnapshot,
  STATIC_FX_ID,
  STATIC_SNAPSHOT,
} from './fx-rates'

export interface RatesSnapshot {
  rates: Record<string, number>
  timestamp: number
}

/** Snapshots are kept this long, so a payment can be re-checked at the rates it was priced at. */
const KEEP_SNAPSHOTS_MS = 60 * 24 * 60 * 60 * 1000
/** A move past MAX_SNAPSHOT_MOVE that the feed keeps reporting this many times in a row is real. */
const ACCEPT_AFTER_REJECTIONS = 3

/**
 * Live exchange rates (Frankfurter, topped up by open.er-api for currencies the ECB doesn't
 * publish, such as NGN). Every price is converted with them: see fx-rates.ts.
 *
 * Each accepted snapshot is a FxRateCache row, kept for KEEP_SNAPSHOTS_MS, and becomes the
 * live snapshot. If the feed is down the last snapshot stays in use; with no snapshot at
 * all, prices fall back to the fixed table.
 */
@Injectable()
export class CurrencyService implements OnModuleInit {
  private readonly logger = new Logger(CurrencyService.name)
  private rejectedInARow = 0

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly alert?: AlertService,
  ) {}

  async onModuleInit(): Promise<void> {
    // Start from the last stored snapshot so a restart never prices on the fixed table,
    // then fetch a fresh one without holding up boot.
    try {
      const latest = await this.prisma.fxRateCache.findFirst({ orderBy: { fetchedAt: 'desc' } })
      if (latest) setLiveSnapshot(this.toSnapshot(latest))
    } catch (err) {
      this.logger.warn(`Could not load the last FX snapshot: ${(err as Error).message}`)
    }
    void this.refresh()
  }

  @Cron(CronExpression.EVERY_30_MINUTES)
  async refresh(): Promise<FxSnapshot> {
    let gbpRates: Record<string, number>
    try {
      gbpRates = await this.fetchFromProviders()
    } catch (err) {
      this.logger.warn(`FX feed unavailable, keeping the current rates: ${(err as Error).message}`)
      return currentSnapshot()
    }

    const perUsd = gbpRatesToPerUsd(gbpRates)
    const previous = currentSnapshot()
    const reason = previous.source === 'live' ? rejectSnapshot(perUsd, previous.perUsd) : rejectSnapshot(perUsd, null)
    if (reason) {
      this.rejectedInARow += 1
      if (this.rejectedInARow < ACCEPT_AFTER_REJECTIONS) {
        this.logger.warn(`FX snapshot rejected (${reason}); keeping the current rates`)
        if (this.rejectedInARow === 1) {
          await this.alert?.notify(`Live FX rates rejected: ${reason}. Prices stay on the previous rates.`, 'warning')
        }
        return previous
      }
      this.logger.warn(`FX snapshot accepted after ${this.rejectedInARow} rejections in a row (${reason})`)
      await this.alert?.notify(`Live FX rates moved sharply and have been applied: ${reason}.`, 'warning')
    }
    this.rejectedInARow = 0

    try {
      const row = await this.prisma.fxRateCache.create({ data: { base: 'USD', rates: perUsd } })
      const snapshot = this.toSnapshot(row)
      setLiveSnapshot(snapshot)
      await this.prisma.fxRateCache
        .deleteMany({ where: { fetchedAt: { lt: new Date(Date.now() - KEEP_SNAPSHOTS_MS) } } })
        .catch(() => undefined)
      return snapshot
    } catch (err) {
      // Not stored means no id to pin payments to, so it isn't used.
      this.logger.warn(`Could not store the FX snapshot, keeping the current rates: ${(err as Error).message}`)
      return previous
    }
  }

  /** The snapshot a payment recorded as `fxRatesId`; null if it is unknown or gone. */
  async snapshotById(id: string | undefined | null): Promise<FxSnapshot | null> {
    if (!id || id === STATIC_FX_ID) return STATIC_SNAPSHOT
    const row = await this.prisma.fxRateCache.findUnique({ where: { id } }).catch(() => null)
    return row ? this.toSnapshot(row) : null
  }

  /**
   * Rates for the website's display, GBP-based (units per 1 GBP) as before: the live
   * snapshot prices are charged with, so what the site shows matches the charge.
   */
  async getRatesGBP(): Promise<RatesSnapshot & { id: string; source: 'live' | 'static' }> {
    let snapshot = currentSnapshot()
    if (snapshot.source === 'static') snapshot = await this.refresh()
    const gbp = snapshot.perUsd.GBP
    const rates: Record<string, number> = {}
    for (const [code, rate] of Object.entries(snapshot.perUsd)) rates[code] = rate / gbp
    rates.GBP = 1
    return { id: snapshot.id ?? STATIC_FX_ID, source: snapshot.source, rates, timestamp: snapshot.fetchedAt || Date.now() }
  }

  private toSnapshot(row: { id: string; base: string; rates: unknown; fetchedAt: Date }): FxSnapshot {
    const raw = row.rates as Record<string, number>
    // Rows from before live pricing are GBP-based display caches.
    const perUsd = row.base === 'USD' ? { ...raw } : gbpRatesToPerUsd(raw)
    return { id: row.id, perUsd, fetchedAt: row.fetchedAt.getTime(), source: 'live' }
  }

  private async fetchFromProviders(): Promise<Record<string, number>> {
    const frankfurter = await fetch('https://api.frankfurter.dev/v1/latest?from=GBP')
    if (!frankfurter.ok) throw new Error('Frankfurter API failed')
    const frankfurterData = (await frankfurter.json()) as { rates: Record<string, number> }

    try {
      const erapi = await fetch('https://open.er-api.com/v6/latest/GBP')
      if (erapi.ok) {
        const erapiData = (await erapi.json()) as { rates: Record<string, number> }
        return { ...erapiData.rates, ...frankfurterData.rates, GBP: 1 }
      }
    } catch {
      // fall through to Frankfurter-only
    }
    return { ...frankfurterData.rates, GBP: 1 }
  }

  convertWithRates(amount: number, from: string, to: string, rates: Record<string, number>): number {
    const fromKey = from.toUpperCase()
    const toKey = to.toUpperCase()
    if (fromKey === toKey) return amount
    const fromRate = rates[fromKey]
    const toRate = rates[toKey]
    if (!fromRate) throw new Error(`Currency rate not found: ${fromKey}`)
    if (!toRate) throw new Error(`Currency rate not found: ${toKey}`)
    return amount * (toRate / fromRate)
  }
}
