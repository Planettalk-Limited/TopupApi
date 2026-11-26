import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common'
import { toE164Digits } from '../../common/phone'
import { getPlanetTalkUrl } from './planettalk.config'
import { PlanetTalkService } from './planettalk.service'
import type {
  HealthPlan,
  HealthPlanSubscription,
  RawHealthPlan,
  RawHealthPlanSubscription,
} from './healthcare.types'

/** How long a fetched plan list is reused. buhibab syncs plans with WellaHealth daily. */
const PLANS_TTL_MS = 5 * 60_000

/** `0XXXXXXXXXX`, the local format the other buhibab calls are sent in. */
export function toNigerianLocalPhone(raw: string): string {
  const e164 = toE164Digits(raw, 'NG')
  return e164 ? `0${e164.slice(3)}` : raw
}

/** Compare two Nigerian numbers whatever format each is written in. */
export function sameNigerianPhone(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false
  const ea = toE164Digits(a, 'NG')
  const eb = toE164Digits(b, 'NG')
  return Boolean(ea && eb && ea === eb)
}

export interface PlanProduct {
  plan: HealthPlan
  /** NGN per USD for the plan's buhibab product (`value_amount / price`), as for every buhibab product. */
  fxRate: number
}

function toSubscription(raw: RawHealthPlanSubscription | undefined): HealthPlanSubscription | null {
  if (!raw || typeof raw.policy_number !== 'string' || !raw.policy_number.trim()) return null
  return {
    phoneNumber: raw.phone_number ?? null,
    policyNumber: raw.policy_number,
    status: raw.status ?? null,
    startDate: raw.start_date ?? null,
    endDate: raw.end_date ?? null,
  }
}

/**
 * WellaHealth health plans sold through buhibab (developers.buhibab.com > Healthcare,
 * added 2026-11-25): the plan list and the subscription lookups. Purchases and renewals go
 * through the payments fulfilment engine (PlanetTalkHealthPlanExecutor), never from here.
 *
 * Pricing does not trust the plan list's `price` alone. Each plan is a buhibab product, so
 * its NGN value and our cost come from `GET /products` exactly as for every other buhibab
 * product (`value_amount` NGN, `price` our cost); a plan missing from either list is not
 * sold.
 */
@Injectable()
export class HealthPlanService {
  private readonly logger = new Logger(HealthPlanService.name)
  private cache: { at: number; plans: RawHealthPlan[] } | null = null

  constructor(private readonly planetTalk: PlanetTalkService) {}

  private async getJson<T>(path: string): Promise<{ status: number; body: T }> {
    let res: Response
    try {
      res = await this.planetTalk.fetch(`${getPlanetTalkUrl()}${path}`)
    } catch {
      throw new ServiceUnavailableException('Health plans are unavailable. Please try again shortly.')
    }
    const body = (await res.json().catch(() => ({}))) as T
    if (res.status >= 500) {
      throw new ServiceUnavailableException('Health plans are unavailable. Please try again shortly.')
    }
    return { status: res.status, body }
  }

  private async rawPlans(): Promise<RawHealthPlan[]> {
    if (this.cache && Date.now() - this.cache.at < PLANS_TTL_MS) return this.cache.plans
    const { status, body } = await this.getJson<{ data?: RawHealthPlan[]; message?: string }>('/healthcare/plans')
    if (status !== 200 || !Array.isArray(body.data)) {
      this.logger.error(`buhibab /healthcare/plans returned ${status}: ${body.message ?? 'no data'}`)
      throw new ServiceUnavailableException('Health plans are unavailable. Please try again shortly.')
    }
    const plans = body.data.filter((p) => p && Number.isInteger(p.id) && typeof p.name === 'string')
    this.cache = { at: Date.now(), plans }
    return plans
  }

  /**
   * Plans we can sell: on the plan list AND a priced buhibab product. The price shown is the
   * product's NGN `value_amount`, the same figure the charge is computed from.
   */
  async listPlans(): Promise<HealthPlan[]> {
    const [plans, products] = await Promise.all([this.rawPlans(), this.productsById()])
    return plans.flatMap((raw) => {
      const product = products.get(raw.id)
      return product ? [this.toPlan(raw, product.value_amount)] : []
    })
  }

  /** The plan and its product's FX rate, or null when it is no longer sold. */
  async findPlanProduct(planId: number): Promise<PlanProduct | null> {
    const [plans, products] = await Promise.all([this.rawPlans(), this.productsById()])
    const raw = plans.find((p) => p.id === planId)
    const product = products.get(planId)
    if (!raw || !product) return null
    return { plan: this.toPlan(raw, product.value_amount), fxRate: product.value_amount / product.price }
  }

  private toPlan(raw: RawHealthPlan, valueNgn: number): HealthPlan {
    return {
      id: raw.id,
      name: raw.name.trim(),
      planCode: raw.plan_code ?? null,
      price: valueNgn,
      currency: 'NGN',
      paymentPlan: raw.payment_plan ?? null,
      months: raw.number_of_months ?? null,
      dependants: raw.dependants ?? null,
      benefits: Array.isArray(raw.benefits) ? raw.benefits.filter((b) => typeof b === 'string') : [],
    }
  }

  private async productsById(): Promise<Map<number, { value_amount: number; price: number }>> {
    const { data } = await this.planetTalk.fetchRawProducts()
    const map = new Map<number, { value_amount: number; price: number }>()
    for (const group of data) {
      for (const p of group.products) {
        if (p.price > 0 && p.value_amount > 0) map.set(p.id, { value_amount: p.value_amount, price: p.price })
      }
    }
    return map
  }

  /** The member's plan by phone, or null when there is none bought through our account. */
  async findSubscriptionByPhone(phone: string): Promise<HealthPlanSubscription | null> {
    const { status, body } = await this.getJson<{ data?: RawHealthPlanSubscription }>(
      `/healthcare/plans/subscriptions?phone=${encodeURIComponent(toNigerianLocalPhone(phone))}`,
    )
    if (status === 404) return null
    if (status !== 200) {
      throw new ServiceUnavailableException('Health plans are unavailable. Please try again shortly.')
    }
    return toSubscription(body.data)
  }

  /** The plan by policy number, or null when there is none bought through our account. */
  async findSubscriptionByPolicy(policyNumber: string): Promise<HealthPlanSubscription | null> {
    const { status, body } = await this.getJson<{ data?: RawHealthPlanSubscription }>(
      `/healthcare/plans/subscriptions/policy/${encodeURIComponent(policyNumber.trim())}`,
    )
    if (status === 404) return null
    if (status !== 200) {
      throw new ServiceUnavailableException('Health plans are unavailable. Please try again shortly.')
    }
    return toSubscription(body.data)
  }
}
