import { convertCurrency } from '../payments/static-fx'
import {
  activeSnapshot,
  currentSnapshot,
  FxSnapshot,
  gbpRatesToPerUsd,
  rejectSnapshot,
  setLiveSnapshot,
  snapshotRef,
  STATIC_FX_ID,
  STATIC_SNAPSHOT,
  withFxSnapshot,
} from './fx-rates'

const live = (perUsd: Record<string, number>, id = 'snap-1'): FxSnapshot => ({
  id,
  perUsd: { ...STATIC_SNAPSHOT.perUsd, ...perUsd },
  fetchedAt: 1,
  source: 'live',
})

afterEach(() => setLiveSnapshot(null))

describe('live FX rates', () => {
  it('falls back to the fixed table with no live snapshot', () => {
    expect(currentSnapshot()).toBe(STATIC_SNAPSHOT)
    expect(convertCurrency(100, 'USD', 'GBP')).toBe(79)
  })

  it('converts at the live snapshot once there is one', () => {
    setLiveSnapshot(live({ GBP: 0.75, NGN: 1500 }))
    expect(convertCurrency(100, 'USD', 'GBP')).toBe(75)
    expect(convertCurrency(15000, 'NGN', 'GBP')).toBe(7.5)
  })

  it('pins conversions to a scoped snapshot across awaits, leaving others on the current one', async () => {
    setLiveSnapshot(live({ GBP: 0.75 }))
    const pinned = live({ GBP: 0.8 }, 'old')
    const inside = await withFxSnapshot(pinned, async () => {
      await new Promise((r) => setTimeout(r, 1))
      return convertCurrency(100, 'USD', 'GBP')
    })
    expect(inside).toBe(80)
    expect(convertCurrency(100, 'USD', 'GBP')).toBe(75)
    expect(activeSnapshot().id).toBe('snap-1')
  })

  it('prices old intents (no fxRatesId) with the fixed table', () => {
    setLiveSnapshot(live({ GBP: 0.75 }))
    expect(withFxSnapshot(STATIC_SNAPSHOT, () => convertCurrency(100, 'USD', 'GBP'))).toBe(79)
    expect(snapshotRef(STATIC_SNAPSHOT)).toBe(STATIC_FX_ID)
    expect(snapshotRef(live({}))).toBe('snap-1')
  })

  it('turns GBP-based feed rates into per-USD rates, filling gaps from the fixed table', () => {
    const perUsd = gbpRatesToPerUsd({ GBP: 1, USD: 1.25, EUR: 1.2 })
    expect(perUsd.USD).toBe(1)
    expect(perUsd.GBP).toBeCloseTo(0.8)
    expect(perUsd.EUR).toBeCloseTo(0.96)
    expect(perUsd.NGN).toBe(STATIC_SNAPSHOT.perUsd.NGN)
    expect(() => gbpRatesToPerUsd({ GBP: 1 })).toThrow('no USD')
  })

  it('rejects a snapshot missing a main currency or moving more than 10% at once', () => {
    const base = gbpRatesToPerUsd({ GBP: 1, USD: 1.25 })
    expect(rejectSnapshot(base, null)).toBeNull()
    expect(rejectSnapshot({ ...base, NGN: 0 }, null)).toMatch('NGN')
    expect(rejectSnapshot({ ...base, NGN: base.NGN * 1.05 }, base)).toBeNull()
    expect(rejectSnapshot({ ...base, NGN: base.NGN * 1.2 }, base)).toMatch('NGN moved 20.0%')
  })
})
