import { Injectable } from '@nestjs/common'
import { AlertService } from '../../common/alert.service'
import { getPlanetTalkUrl } from '../../providers/buhibab/planettalk.config'
import { PlanetTalkService } from '../../providers/buhibab/planettalk.service'
import { buildPurchaseMetadata } from '../../providers/buhibab/purchase-metadata'
import {
  HealthPlanService,
  sameNigerianPhone,
  toNigerianLocalPhone,
} from '../../providers/buhibab/health-plan.service'
import type { HealthPlanSubscription } from '../../providers/buhibab/healthcare.types'
import type { FulfillmentTransaction, HealthPlanFulfillmentOrder } from '../payments.types'

type ExecutorError = Error & { retryable?: boolean; statusCode?: number; exhaustAttempts?: boolean }

function executorError(
  message: string,
  opts: { retryable: boolean; statusCode?: number; exhaustAttempts?: boolean },
): ExecutorError {
  const err = new Error(message) as ExecutorError
  err.retryable = opts.retryable
  if (opts.statusCode !== undefined) err.statusCode = opts.statusCode
  if (opts.exhaustAttempts) err.exhaustAttempts = true
  return err
}

/** How often, and how far apart, an unclear outcome is checked against WellaHealth. */
export const CONFIRM_ATTEMPTS = 3
export const CONFIRM_DELAY_MS = 3000

interface PurchaseBody {
  message?: string
  data?: {
    id?: number | string
    amount?: number
    status?: string
    reference?: string
    provider_reference?: string
    meta?: { type?: string; policy_number?: string; status?: string; start_date?: string; end_date?: string }
  }
}

/**
 * Buys or renews a WellaHealth health plan via buhibab: `POST /products/{planId}/purchase`
 * with `type` "subscription" (member details) or "renewal" (policy number). Contract from
 * developers.buhibab.com > Purchases (2026-11-25).
 *
 * The purchase call carries nothing buhibab could dedupe a repeat on, so an outcome we
 * cannot see (no response, a 5xx, or buhibab's documented `pending`) is never retried.
 * Instead it is checked against WellaHealth's own record: the member's number now holds a
 * plan (subscription), or the policy's cover now ends later than before (renewal). Only a
 * confirmed plan counts as delivered and gets the card captured; otherwise the hold is
 * released and ops is paged to check buhibab, as for gift vouchers.
 */
@Injectable()
export class PlanetTalkHealthPlanExecutor {
  /** Overridable in tests. */
  sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

  constructor(
    private readonly planetTalk: PlanetTalkService,
    private readonly healthPlans: HealthPlanService,
    private readonly alert: AlertService,
  ) {}

  async execute(
    order: HealthPlanFulfillmentOrder,
    paymentIntentId: string,
    orderId?: string,
  ): Promise<FulfillmentTransaction> {
    if (!this.planetTalk.hasCredentials()) {
      throw new Error('Planet Talk API credentials not configured')
    }
    const details = order.details
    if (!details) {
      throw executorError('Health plan order details are missing', { retryable: false })
    }

    const phone = toNigerianLocalPhone(details.memberPhone)
    const metadata = buildPurchaseMetadata({ paymentIntentId, orderId })

    let payload: Record<string, unknown>
    // A renewal's current cover end, so an unclear outcome can be judged by whether it moved.
    let endDateBefore: string | null = null
    if (details.type === 'renewal') {
      if (!details.policyNumber) {
        throw executorError('The policy number is missing', { retryable: false })
      }
      // Before anything is bought, so a failure here is safe to retry.
      let current: HealthPlanSubscription | null
      try {
        current = await this.healthPlans.findSubscriptionByPolicy(details.policyNumber)
      } catch (error) {
        throw executorError(error instanceof Error ? error.message : 'Health plan lookup failed', { retryable: true })
      }
      if (!current || !sameNigerianPhone(current.phoneNumber, details.memberPhone)) {
        throw executorError('No health plan matches that phone and policy number', { retryable: false, statusCode: 422 })
      }
      endDateBefore = current.endDate
      payload = { email: order.email, type: 'renewal', phone, policy_number: details.policyNumber, metadata }
    } else {
      const m = details.member
      if (!m) {
        throw executorError('Member details are missing', { retryable: false })
      }
      payload = {
        email: order.email,
        type: 'subscription',
        phone,
        first_name: m.firstName,
        last_name: m.lastName,
        gender: m.gender,
        date_of_birth: m.dateOfBirth,
        location: m.location,
        ...(m.email ? { member_email: m.email } : {}),
        metadata,
      }
    }

    let res: Response | null = null
    let body: PurchaseBody = {}
    try {
      res = await this.planetTalk.fetch(`${getPlanetTalkUrl()}/products/${order.productId}/purchase`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      body = (await res.json().catch(() => ({}))) as PurchaseBody
    } catch (networkErr) {
      return this.resolveUnclear(order, paymentIntentId, orderId, endDateBefore, {
        detail: networkErr instanceof Error ? networkErr.message : 'network error',
      })
    }

    if (res.status >= 500) {
      return this.resolveUnclear(order, paymentIntentId, orderId, endDateBefore, {
        detail: `buhibab ${res.status}${body.message ? `: ${body.message}` : ''}`,
      })
    }
    if (!res.ok || body.data?.status === 'failed') {
      // buhibab refused (plan withdrawn, member already subscribed, WellaHealth rejected
      // the details): nothing was bought, and the wallet was not charged.
      throw executorError(body.message || 'The health plan was not issued', {
        retryable: false,
        statusCode: res.ok ? 400 : res.status,
      })
    }

    const status = body.data?.status
    const policyNumber = body.data?.meta?.policy_number || body.data?.provider_reference
    if (status === 'completed' && policyNumber) {
      return this.transaction(order, {
        transactionId: body.data?.id,
        amount: body.data?.amount,
        policyNumber,
        coverStatus: body.data?.meta?.status ?? null,
        startDate: body.data?.meta?.start_date ?? null,
        endDate: body.data?.meta?.end_date ?? null,
        providerStatus: status,
        confirmedBy: 'purchase',
      })
    }

    // `pending` (WellaHealth slow to answer; buhibab confirms it later) or a completed
    // response with no policy number in it.
    return this.resolveUnclear(order, paymentIntentId, orderId, endDateBefore, {
      detail: `status "${status ?? 'unknown'}"${policyNumber ? '' : ', no policy number'}`,
      transactionId: body.data?.id,
      amount: body.data?.amount,
      providerStatus: status ?? null,
    })
  }

  /**
   * Look the plan up on WellaHealth's record a few times. Confirmed -> delivered (with a
   * warning so ops knows it was not a clean response). Still unknown -> page ops and
   * release the customer's hold; never retried.
   */
  private async resolveUnclear(
    order: HealthPlanFulfillmentOrder,
    paymentIntentId: string,
    orderId: string | undefined,
    endDateBefore: string | null,
    seen: { detail: string; transactionId?: number | string; amount?: number; providerStatus?: string | null },
  ): Promise<FulfillmentTransaction> {
    const details = order.details!
    for (let attempt = 0; attempt < CONFIRM_ATTEMPTS; attempt++) {
      await this.sleep(CONFIRM_DELAY_MS)
      const sub = await this.lookup(order).catch(() => null)
      if (sub && this.confirms(sub, details.type, endDateBefore)) {
        await this.alert.notify(
          `Health plan ${details.type} for order ${orderId ?? '?'} / ${paymentIntentId} came back unclear ` +
            `(${seen.detail}) but WellaHealth shows policy ${sub.policyNumber} active to ${sub.endDate ?? '?'}. ` +
            'Treated as delivered; the card is being captured.',
          'warning',
        )
        return this.transaction(order, {
          transactionId: seen.transactionId,
          amount: seen.amount,
          policyNumber: sub.policyNumber,
          coverStatus: sub.status,
          startDate: sub.startDate,
          endDate: sub.endDate,
          providerStatus: seen.providerStatus ?? null,
          confirmedBy: 'lookup',
        })
      }
    }

    await this.alert.notify(
      `Health plan ${details.type} outcome unknown (${seen.detail}). Order ${orderId ?? '?'} / ${paymentIntentId}. ` +
        `The customer's hold is being released and it will NOT be retried. Check buhibab for a health plan ` +
        `bought with this payment intent in its metadata` +
        (details.type === 'renewal' ? ` (policy ${details.policyNumber}).` : '.'),
      'critical',
    )
    throw executorError(`The health plan ${details.type} could not be confirmed (${seen.detail})`, {
      retryable: false,
      statusCode: 502,
      exhaustAttempts: true,
    })
  }

  private lookup(order: HealthPlanFulfillmentOrder): Promise<HealthPlanSubscription | null> {
    const d = order.details!
    return d.type === 'renewal' && d.policyNumber
      ? this.healthPlans.findSubscriptionByPolicy(d.policyNumber)
      : this.healthPlans.findSubscriptionByPhone(d.memberPhone)
  }

  /**
   * A subscription is confirmed by the number now holding a plan (checkout refused numbers
   * that already had one). A renewal is confirmed by its cover now ending later than before.
   */
  private confirms(sub: HealthPlanSubscription, type: 'subscription' | 'renewal', endDateBefore: string | null): boolean {
    if (type === 'subscription') return true
    return Boolean(sub.endDate && endDateBefore && sub.endDate > endDateBefore)
  }

  private transaction(
    order: HealthPlanFulfillmentOrder,
    r: {
      transactionId?: number | string
      amount?: number
      policyNumber: string
      coverStatus: string | null
      startDate: string | null
      endDate: string | null
      providerStatus: string | null
      confirmedBy: 'purchase' | 'lookup'
    },
  ): FulfillmentTransaction {
    return {
      transactionId: String(r.transactionId ?? Date.now()),
      productId: order.productId,
      productName: order.productName,
      amount: r.amount ?? order.providerAmount,
      currency: 'NGN',
      status: 'SUCCESSFUL',
      // The policy number is what the member and WellaHealth support know the plan by.
      referenceId: r.policyNumber,
      meta: {
        type: order.details?.type ?? null,
        policyNumber: r.policyNumber,
        coverStatus: r.coverStatus,
        startDate: r.startDate,
        endDate: r.endDate,
        providerStatus: r.providerStatus,
        confirmedBy: r.confirmedBy,
      },
      timestamp: new Date().toISOString(),
      provider: 'planettalk',
    }
  }
}
