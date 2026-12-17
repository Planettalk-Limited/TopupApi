// Fulfilment orchestrator — the safety-critical unit that stands between a
// succeeded Stripe PaymentIntent and provider value being released.
//
// Preserves the frontend's security model (TopupApp/src/lib/fulfillment/fulfill-payment-intent.ts)
// verbatim:
//   1. assertPaidEnough — re-price the order from scratch (never trust intent metadata) and
//      require amount_received to cover the authoritative charge.
//   2. assertOriginatedByUs — reject intents that don't carry a valid HMAC binding signature
//      (when a signing secret is configured); a missing signature is allowed through
//      (pre-migration intent) since assertPaidEnough already protects value.
//
// On top of that, this backend adds a real double-fulfilment lock: the DB-backed
// `Fulfillment` row is claimed with `SELECT ... FOR UPDATE` inside a short, DB-only
// transaction, so only one caller can ever move a row out of PENDING. That claim is
// committed durably BEFORE the outbound provider HTTP call runs — the call and the
// result writes execute outside any transaction, so a rollback (executor throw, a
// post-success write failure, or Prisma's interactive-tx timeout) can never revert an
// already-claimed row back to PENDING and trigger a duplicate real top-up. See
// three-phase structure below: claim / execute / record.
import { Injectable, Logger, Optional } from '@nestjs/common'
import type Stripe from 'stripe'
import { Prisma } from '@prisma/client'
import { PrismaService } from '../common/prisma.service'
import { CustomerEmailService } from '../common/customer-email.service'
import { AlertService } from '../common/alert.service'
import { GaMeasurementProtocolService } from '../common/ga-measurement-protocol.service'
import type { AnalyticsVertical } from '../common/ga-measurement-protocol.service'
import { StripeService } from './stripe.service'
import { PricingService, PricingError } from './pricing.service'
import { SignatureService, FULFILLMENT_SIG_META } from './signature.service'
import { ReloadlyTopupExecutor } from './executors/reloadly-topup.executor'
import { ReloadlyGiftCardExecutor } from './executors/reloadly-gift-card.executor'
import { ReloadlyPayBillExecutor } from './executors/reloadly-pay-bill.executor'
import { PlanetTalkTopupExecutor } from './executors/planettalk-topup.executor'
import { PlanetTalkPayBillExecutor } from './executors/planettalk-pay-bill.executor'
import { PlanetTalkHealthcareExecutor } from './executors/planettalk-healthcare.executor'
import { PlanetTalkVoucherExecutor } from './executors/planettalk-voucher.executor'
import { MAX_ATTEMPTS } from './fulfillment.constants'
import { GiftEntitlementService } from '../gift-campaign/gift-entitlement.service'
import type { IssuedVoucher } from './voucher-order'
import { assertVoucherDailyLimit, normaliseEmail, VoucherLimitError } from './voucher-limits'
import { HealthcareIntegrityError, hydrateHealthcareOrder } from './healthcare-order'
import { parseFulfillmentOrder, resolveProvider } from './order-metadata'
import { PromoRedemptionLimitError, recordPromoRedemption } from '../promo/promo-redemption'
import { toStripeAmount, fromStripeAmount } from './static-fx'
import { CurrencyService } from '../currency/currency.service'
import { currentSnapshot, STATIC_FX_ID, STATIC_SNAPSHOT, withFxSnapshot, type FxSnapshot } from '../currency/fx-rates'
import type {
  FulfillmentOrder,
  FulfillmentTransaction,
  GiftCardFulfillmentOrder,
  HealthcareFulfillmentOrder,
  TopupFulfillmentOrder,
  UtilityFulfillmentOrder,
  VoucherFulfillmentOrder,
} from './payments.types'

export type FulfillmentOutcome = {
  status: 'fulfilled' | 'already' | 'skipped'
  retryable?: boolean
}

/**
 * Map the stored product type onto the analytics taxonomy shared with the browser, so a
 * funnel can be read end to end without translating names in GA4. DATA rolls up with
 * TOPUP: both are mobile credit to the customer, and splitting them would fragment the
 * vertical without adding insight.
 */
function toAnalyticsVertical(productType: string): AnalyticsVertical {
  switch (productType) {
    case 'GIFTCARD':
    case 'VOUCHER':
      return 'gift_card'
    case 'UTILITY':
      return 'utility_bill'
    case 'HEALTHCARE':
      return 'healthcare'
    default:
      return 'mobile_topup'
  }
}

export class FulfillmentError extends Error {
  statusCode: number
  retryable?: boolean

  constructor(message: string, statusCode = 400, options?: { retryable?: boolean }) {
    super(message)
    this.name = 'FulfillmentError'
    this.statusCode = statusCode
    this.retryable = options?.retryable
  }
}

/**
 * Funds actually secured on an intent, in minor units.
 *
 * Under manual capture the money is held in `amount_capturable` and `amount_received`
 * stays 0 until capture; once captured the reverse is true. The anti-tampering control
 * has to look at whichever reflects money we actually hold, or every authorised order
 * fails as underpaid — and dropping that control instead would reopen the
 * parameter-tampering hole it exists to close.
 */
/**
 * buhibab's wording for an empty wallet is not documented, so match the words any such
 * message has to contain.
 */
const INSUFFICIENT_BALANCE = /insufficient|low balance|wallet balance|not enough (funds|balance)/i

type OrderWithFulfillment = Prisma.OrderGetPayload<{ include: { fulfillment: true } }>

export function securedAmount(pi: Stripe.PaymentIntent): number {
  return Math.max(pi.amount_received ?? 0, pi.amount_capturable ?? 0)
}

@Injectable()
export class FulfillmentService {
  private readonly logger = new Logger(FulfillmentService.name)

  constructor(
    private readonly prisma: PrismaService,
    private readonly stripe: StripeService,
    private readonly pricing: PricingService,
    private readonly signature: SignatureService,
    private readonly executor: ReloadlyTopupExecutor,
    private readonly giftCardExecutor: ReloadlyGiftCardExecutor,
    private readonly payBillExecutor: ReloadlyPayBillExecutor,
    private readonly planetTalkTopupExecutor: PlanetTalkTopupExecutor,
    private readonly planetTalkPayBillExecutor: PlanetTalkPayBillExecutor,
    private readonly planetTalkHealthcareExecutor: PlanetTalkHealthcareExecutor,
    private readonly planetTalkVoucherExecutor: PlanetTalkVoucherExecutor,
    private readonly customerEmail: CustomerEmailService,
    private readonly alert: AlertService,
    private readonly ga: GaMeasurementProtocolService,
    // Optional so the campaign can never be a hard dependency of fulfilment.
    @Optional() private readonly giftEntitlements?: GiftEntitlementService,
    @Optional() private readonly currency?: CurrencyService
  ) {}

  /**
   * Narrow the stored `gaSessions` JSON column back to a string map. The column is
   * sanitized on write, but Prisma types it as arbitrary JSON and legacy rows predate
   * the field entirely — anything unexpected degrades to null rather than throwing on
   * the fulfilment path.
   */
  private parseGaSessions(value: Prisma.JsonValue | null | undefined): Record<string, string> | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null

    const sessions: Record<string, string> = {}
    for (const [key, entry] of Object.entries(value)) {
      if (typeof entry === 'string') sessions[key] = entry
    }

    return Object.keys(sessions).length > 0 ? sessions : null
  }

  async fulfillByPaymentIntentId(paymentIntentId: string): Promise<FulfillmentOutcome> {
    const orderRow = await this.prisma.order.findUnique({
      where: { paymentIntentId },
      include: { fulfillment: true },
    })
    if (!orderRow) {
      throw new FulfillmentError('Order not found', 404)
    }

    // Free checkout (100% promo): there is no Stripe intent to read, check or capture.
    if (orderRow.freeCheckout) {
      return this.fulfillFreeOrder(orderRow)
    }

    const pi = await this.stripe.client.paymentIntents.retrieve(paymentIntentId)
    // Under manual capture an authorised payment sits at `requires_capture` until we
    // capture it after fulfilment; `succeeded` is still accepted both for intents minted
    // before that change and for anything already captured.
    // A cancelled intent has no money behind it (released hold, expired authorisation,
    // dashboard cancel). Record that — reconciliation and admin retry come through here, so
    // orders cancelled before the webhook handled it self-heal — and refuse for good.
    if (pi.status === 'canceled') {
      await this.prisma.order.updateMany({
        where: { id: orderRow.id, status: { in: ['CREATED', 'PAID', 'FAILED'] } },
        data: { status: 'CANCELED' },
      })
      throw new FulfillmentError('Payment was cancelled — nothing to fulfil', 410)
    }

    if (pi.status !== 'succeeded' && pi.status !== 'requires_capture') {
      throw new FulfillmentError('Payment has not succeeded', 402)
    }

    const metadata = (pi.metadata || {}) as Record<string, string>
    // Pharmacy orders keep patient + medication details on the order row, not in Stripe.
    // Re-attach them, refusing if they no longer hash to what the intent was minted with.
    // Done BEFORE pricing and the signature check, both of which cover those details.
    const order = this.hydrateOrder(parseFulfillmentOrder(metadata), orderRow.details)

    // Promo discount, if any — trusted ONLY when our HMAC binds it (checked here, before
    // pricing, so a forged discount is refused as forged rather than as underpaid).
    const discount = this.signedDiscount(pi, metadata, order)

    // SECURITY (primary control): re-price from scratch and require amount_received to
    // cover it (less a signed promo discount). Never trust any other amount in metadata.
    await this.assertPaidEnough(pi, order, discount)

    // SECURITY (origin lockdown): reject intents not minted by our own checkout route.
    this.assertOriginatedByUs(pi, metadata, order)

    this.assertSupported(order)

    // Guarded transition: only promote CREATED -> PAID, never downgrade a terminal
    // order. A replayed webhook on an already-FULFILLED order (or a redelivery once
    // the order is already PAID) matches 0 rows here and is a no-op — the later
    // success write is what still advances the order to FULFILLED.
    //
    // Promo orders do the transition and the redemption in ONE transaction, so the
    // redemption is recorded exactly once (only the caller that flips CREATED -> PAID
    // records it) and a redemption that would now exceed the code's limits rolls the
    // PAID flip back and refuses before any value is delivered.
    const paidTransition =
      orderRow.promoCodeId && orderRow.customerId
        ? await this.markPaidAndRedeem(orderRow, discount, pi.currency)
        : await this.prisma.order.updateMany({
            where: { id: orderRow.id, status: 'CREATED' },
            data: { status: 'PAID' },
          })

    return this.deliver({
      orderRow,
      order,
      reference: paymentIntentId,
      paidTransition,
      // Fraud cap first: nothing is bought from buhibab for a buyer or card over it.
      voucherCheck: async (voucherOrder) => {
        await this.assertVoucherLimit(
          voucherOrder,
          orderRow.id,
          paymentIntentId,
          await this.cardFingerprint(pi),
          orderRow.customerId,
        )
      },
      // Not amount_received: the hold is captured after the receipt email, so it is still 0.
      confirmationAmount: fromStripeAmount(securedAmount(pi), pi.currency),
      confirmationCurrency: pi.currency.toUpperCase(),
      // Take the held funds. This lives HERE, not in the webhook handler, because
      // reconciliation calls fulfillByPaymentIntentId directly — capture in the controller
      // alone would leave every recovered order delivered and never charged.
      afterDelivered: () => this.captureIfHeld(pi),
    })
  }

  /**
   * A free-checkout order (100% promo, chargeAmount 0). Nothing was paid, so there is no
   * Stripe intent to verify, fingerprint or capture. Its order comes from
   * `fulfillmentMetadata`, written only by our own checkout route, and it must carry the
   * promo that made it free: the redemption is recorded (under the code's row lock, so a
   * single-use code can never be spent twice) in the same transaction that marks it PAID.
   * Reached from the checkout itself, reconciliation and admin retry alike.
   */
  private async fulfillFreeOrder(orderRow: OrderWithFulfillment): Promise<FulfillmentOutcome> {
    if (orderRow.status === 'CANCELED') {
      throw new FulfillmentError('This order was cancelled — nothing to fulfil', 410)
    }
    const metadata = orderRow.fulfillmentMetadata
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
      throw new FulfillmentError('Free order has no stored order details', 500)
    }
    if (!orderRow.promoCodeId || !orderRow.customerId || Number(orderRow.chargeAmount) !== 0) {
      throw new FulfillmentError('Free order is not backed by a full-discount promo code', 403)
    }

    const order = this.hydrateOrder(parseFulfillmentOrder(metadata as Record<string, string>), orderRow.details)
    this.assertSupported(order)

    const paidTransition = await this.markPaidAndRedeem(
      orderRow,
      Number(orderRow.discountAmount ?? 0),
      orderRow.chargeCurrency,
    )

    return this.deliver({
      orderRow,
      order,
      reference: orderRow.paymentIntentId,
      paidTransition,
      // No card behind a free order: the per-buyer-email daily cap is what applies.
      voucherCheck: (voucherOrder) =>
        this.assertVoucherLimit(voucherOrder, orderRow.id, orderRow.paymentIntentId, null, orderRow.customerId),
      confirmationAmount: 0,
      confirmationCurrency: orderRow.chargeCurrency.toUpperCase(),
      afterDelivered: async () => {},
    })
  }

  private hydrateOrder(order: FulfillmentOrder, details: Prisma.JsonValue | null): FulfillmentOrder {
    if (order.productType !== 'healthcare') return order
    try {
      return hydrateHealthcareOrder(order, details)
    } catch (error) {
      if (error instanceof HealthcareIntegrityError) {
        throw new FulfillmentError(error.message, 403)
      }
      throw error
    }
  }

  private assertSupported(order: FulfillmentOrder): void {
    const isSupported =
      order.productType === 'topup' ||
      order.productType === 'data' ||
      order.productType === 'giftcard' ||
      order.productType === 'utility' ||
      order.productType === 'healthcare' ||
      order.productType === 'voucher'

    if (!isSupported) {
      throw new FulfillmentError('Unsupported in SP-2 slice', 501)
    }
  }

  /**
   * Everything after the order is PAID: analytics, the claim, the provider call, the
   * receipts, then `afterDelivered` (capturing the hold, for a card payment). Shared by
   * card-paid and free-checkout orders so the two can never drift apart.
   */
  private async deliver(params: {
    orderRow: OrderWithFulfillment
    order: FulfillmentOrder
    /** The order's paymentIntentId: a Stripe id, or our own free_<uuid> for a free order. */
    reference: string
    paidTransition: { count: number }
    voucherCheck: (order: VoucherFulfillmentOrder) => Promise<void>
    confirmationAmount: number
    confirmationCurrency: string
    afterDelivered: () => Promise<void>
  }): Promise<FulfillmentOutcome> {
    const { orderRow, order, paidTransition } = params
    const paymentIntentId = params.reference

    // Provider resolution mirrors the frontend/metadata: RELOADLY unless the order is a
    // Nigerian topup/data or utility with TOPUP_PROVIDER_NG=planettalk (gift cards always
    // stay on Reloadly — resolveProvider hard-codes that). Both providers are fully
    // supported for topup/data and utility now; gift cards remain Reloadly-only.
    const provider = resolveProvider(order.countryCode, order.productType)

    // Endpoint each product type's executor calls — used for ProviderCallLog only.
    const providerCallLogProvider = provider === 'planettalk' ? 'PLANETTALK' : 'RELOADLY'
    const endpoint =
      provider === 'planettalk'
        ? '/products/purchase'
        : order.productType === 'giftcard'
          ? '/orders'
          : order.productType === 'utility'
            ? '/pay'
            : '/topups'

    // ANALYTICS (non-critical). This guarded update is the one place in the system where
    // an order becomes PAID, and `count` is 1 for exactly the caller that performed the
    // transition — every webhook replay or concurrent redelivery matches 0 rows. That
    // makes it the natural exactly-once hook for revenue reporting, with no dependence
    // on GA4's own transaction_id de-duplication.
    //
    // Deliberately NOT awaited: the send has its own 3s timeout and can never throw, but
    // waiting on it would delay the provider call that actually delivers value to the
    // customer. A lost event on process restart is an acceptable trade; a delayed top-up
    // is not.
    if (paidTransition.count === 1) {
      // try/catch AND .catch(): `void` still evaluates synchronously, so a synchronous
      // throw here would propagate into the fulfilment path — same defensive shape as
      // the customer-email call site below.
      try {
        Promise.resolve(
          this.ga.sendPurchase({
            transactionId: orderRow.id,
            value: Number(orderRow.chargeAmount),
            currency: orderRow.chargeCurrency,
            clientId: orderRow.gaClientId ?? null,
            sessions: this.parseGaSessions(orderRow.gaSessions),
            vertical: toAnalyticsVertical(orderRow.productType),
            countryCode: orderRow.countryCode,
            provider: orderRow.provider,
            productName: orderRow.productName,
          }),
        ).catch((err) => this.logger.error('GA4 purchase report failed', err as Error))
      } catch (err) {
        this.logger.error('GA4 purchase report threw synchronously', err as Error)
      }
    }

    const orderId = orderRow.id

    // --- Phase 1: claim. Short, DB-only transaction — no network I/O inside it.
    // Commits the PROCESSING claim durably before the provider call runs, so a later
    // rollback (from the executor, from a Phase-3 write, or from the tx timeout) can
    // never unwind this claim back to PENDING. Concurrent callers/replays block on the
    // row lock, then see a non-PENDING status and return 'already' without ever
    // invoking the executor twice.
    const claimed = await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const rows = await tx.$queryRaw<Array<{ id: string; status: string }>>`
        SELECT id, status FROM fulfillments WHERE "orderId" = ${orderId} FOR UPDATE`
      const f = rows[0]
      // Re-claim FAILED rows too: on a retryable executor failure the row moved to
      // FAILED and the webhook returned a 5xx so Stripe redelivers. If redelivery only
      // matched PENDING, a FAILED row would no-op forever, permanently stranding a PAID
      // order. PROCESSING/FULFILLED are still terminal-for-claiming here — those mean
      // another caller is mid-flight or already succeeded.
      if (!f || (f.status !== 'PENDING' && f.status !== 'FAILED')) {
        return false
      }

      await tx.fulfillment.update({
        where: { orderId },
        data: { status: 'PROCESSING', processingClaimedAt: new Date() },
      })
      return true
    })

    if (!claimed) {
      return { status: 'already' as const }
    }

    // --- Phase 2: execute. Deliberately OUTSIDE any transaction — no DB row lock or
    // pooled connection is held across the outbound provider HTTP call.
    let txn: FulfillmentTransaction
    // Provider extras that don't fit a fixed column (gift-card code/pin, or a utility
    // biller's returned token/units — including PlanetTalk electricity's token/units),
    // persisted into Fulfillment.meta on success.
    let meta: Prisma.InputJsonValue | undefined
    // Gift vouchers buhibab issued for this order, which we email to the recipient.
    let issuedVouchers: IssuedVoucher[] = []
    try {
      if (order.productType === 'giftcard') {
        // Gift cards are always Reloadly (resolveProvider hard-codes this).
        const result = await this.giftCardExecutor.execute(order as GiftCardFulfillmentOrder, paymentIntentId)
        txn = result.transaction
        if (result.giftCard) {
          meta = {
            cardCode: result.giftCard.cardCode,
            ...(result.giftCard.cardPin ? { cardPin: result.giftCard.cardPin } : {}),
            ...(result.giftCard.redemptionUrl ? { redemptionUrl: result.giftCard.redemptionUrl } : {}),
            ...(result.giftCard.isSandboxTest ? { isSandboxTest: true } : {}),
          }
        }
      } else if (order.productType === 'voucher') {
        // Vouchers are buhibab-only (resolveProvider hard-codes this). The executor only
        // returns once buhibab has issued at least one code. The first is stored like a
        // Reloadly gift card's, behind the ownership-guarded gift-card-code endpoint; the
        // full list is what we email to the recipient below.
        // Fraud cap first: nothing is bought from buhibab for a buyer or card over it.
        await params.voucherCheck(order as VoucherFulfillmentOrder)
        const result = await this.planetTalkVoucherExecutor.execute(order as VoucherFulfillmentOrder, paymentIntentId, orderId)
        txn = result.transaction
        issuedVouchers = result.vouchers
        meta = {
          ...((txn.meta ?? {}) as Record<string, Prisma.InputJsonValue>),
          cardCode: result.giftCard.cardCode,
          ...(result.giftCard.cardPin ? { cardPin: result.giftCard.cardPin } : {}),
          vouchers: result.vouchers as unknown as Prisma.InputJsonValue,
        }
      } else if (order.productType === 'healthcare') {
        // Healthcare is buhibab-only (resolveProvider hard-codes this).
        txn = await this.planetTalkHealthcareExecutor.execute(order as HealthcareFulfillmentOrder, paymentIntentId, orderId)
      } else if (order.productType === 'utility') {
        txn =
          provider === 'planettalk'
            ? await this.planetTalkPayBillExecutor.execute(order as UtilityFulfillmentOrder, paymentIntentId, orderId)
            : await this.payBillExecutor.execute(order as UtilityFulfillmentOrder, paymentIntentId)
      } else {
        txn =
          provider === 'planettalk'
            ? await this.planetTalkTopupExecutor.execute(order as TopupFulfillmentOrder, paymentIntentId, orderId)
            : await this.executor.execute(order as TopupFulfillmentOrder, paymentIntentId)
      }
      // Persist any provider-returned meta (e.g. a utility biller's token/units, or a
      // topup/data executor's generically-captured meta — such as PlanetTalk electricity
      // details returned via the topup path) uniformly for every non-giftcard product
      // type. Gift cards populate `meta` above from their card-code result instead.
      if (order.productType !== 'giftcard' && order.productType !== 'voucher' && txn.meta) {
        meta = txn.meta as Prisma.InputJsonValue
      }
    } catch (err) {
      // Phase 3a: failure. Separate, non-transactional writes so this telemetry
      // persists even though the attempt failed — it must never be rolled back.
      const retryable = (err as any)?.retryable === true
      const message = String((err as any)?.message ?? err)

      // An empty buhibab wallet fails every Nigerian order until someone tops it up, and
      // each customer only sees their payment released. Page ops on the first one.
      if (providerCallLogProvider === 'PLANETTALK' && INSUFFICIENT_BALANCE.test(message)) {
        await this.alert.notify(
          `buhibab refused order ${orderId} (${order.productType}) for lack of funds: "${message.slice(0, 200)}". ` +
            'Top up the buhibab wallet — every Nigerian order fails until then.',
          'critical',
        )
      }

      await this.prisma.fulfillment.update({
        where: { orderId },
        data: {
          status: 'FAILED',
          lastError: message.slice(0, 500),
          // A failure after the provider may already have issued value (an undeliverable
          // voucher) uses up every attempt, so reconciliation can never buy it again.
          attempts: (err as any)?.exhaustAttempts === true ? MAX_ATTEMPTS : { increment: 1 },
        },
      })
      await this.prisma.providerCallLog.create({
        data: {
          orderId,
          provider: providerCallLogProvider,
          endpoint,
          method: 'POST',
          success: false,
          error: message.slice(0, 300),
          responseStatus: (err as any)?.statusCode ?? null,
        },
      })

      throw new FulfillmentError(message || 'Fulfillment failed', (err as any)?.statusCode ?? 500, {
        retryable,
      })
    }

    // --- Phase 3b: success. Separate, non-transactional writes.
    // CRITICAL invariant: the executor has already moved real value. If any write below
    // throws, we do NOT revert the row to PENDING and do NOT re-run the executor — the
    // error just propagates and the row stays PROCESSING (safe: a replay sees PROCESSING
    // and returns 'already'; a stale PROCESSING row is recoverable by an out-of-band
    // reconciliation job, never by re-executing).
    await this.prisma.fulfillment.update({
      where: { orderId },
      data: {
        status: 'FULFILLED',
        providerTransactionId: String(txn.transactionId),
        fulfilledAt: new Date(),
        ...(meta ? { meta } : {}),
      },
    })
    await this.prisma.order.update({ where: { id: orderId }, data: { status: 'FULFILLED' } })
    await this.prisma.providerCallLog.create({
      data: {
        orderId,
        provider: providerCallLogProvider,
        endpoint,
        method: 'POST',
        success: true,
        responseStatus: 200,
      },
    })

    // GIFT CAMPAIGN (non-critical). The order is now FULFILLED: a qualifying one earns its
    // customer a campaign link. Not awaited and doubly guarded, same shape as the GA call
    // above: campaign code must never delay, fail or alter fulfilment.
    if (this.giftEntitlements) {
      try {
        Promise.resolve(this.giftEntitlements.onOrderFulfilled(orderId)).catch((err) =>
          this.logger.error('Gift campaign link issuance failed', err as Error)
        )
      } catch (err) {
        this.logger.error('Gift campaign link issuance threw synchronously', err as Error)
      }
    }

    // OUR customer-facing confirmation (client requirement: sent from PlanetTalk,
    // websales@planettalk.com, do-not-reply, support routed to care@planettalk.com).
    // Note: buhibab (PlanetTalk/Nigeria provider) also sends its own Buhibab-branded
    // receipt, because the buyer's address is forwarded as its mandatory `email` field
    // (planettalk-*.executor.ts). Deliberately NOT suppressed on our side — buhibab is
    // being asked to disable merchant confirmation emails on the account instead, so
    // the customer is left with this PlanetTalk-branded one only.
    // Fire-and-forget: CustomerEmailService never throws, but `.catch()` defensively
    // anyway so a mail failure can never affect fulfilment's return value or DB state.
    const buyerEmail = order.email || (order.productType === 'giftcard' ? order.recipientEmail : undefined)
    if (buyerEmail) {
      try {
        Promise.resolve(
          this.customerEmail.sendPurchaseConfirmation({
            to: buyerEmail,
            productName: order.productName,
            amount: params.confirmationAmount,
            currency: params.confirmationCurrency,
            recipient:
              order.productType === 'topup' || order.productType === 'data'
                ? order.recipientPhone
                : order.productType === 'utility'
                  ? order.accountNumber
                  : order.productType === 'giftcard' || order.productType === 'voucher'
                    ? order.recipientEmail
                    : order.productType === 'healthcare' && order.details
                      ? `${order.details.patient.firstName} ${order.details.patient.lastName}`
                      : undefined,
            // Prefer the provider's traceable reference (buhibab `data.reference`,
            // Reloadly `referenceId`) over `transactionId`, which for buhibab is an
            // internal row counter (e.g. "16") that its support cannot look up — the
            // body tells the customer to quote this to care@planettalk.com.
            reference: String(txn.referenceId ?? txn.transactionId ?? paymentIntentId),
            token: (meta as Record<string, unknown> | undefined)?.token as string | undefined,
            units: (meta as Record<string, unknown> | undefined)?.units as string | number | undefined,
          })
        ).catch((err) => this.logger.error('Customer confirmation email dispatch failed', err as Error))
      } catch (err) {
        this.logger.error('Customer confirmation email dispatch threw synchronously', err as Error)
      }
    }

    // Hand the voucher over. We are its only deliverer (buhibab emails no one), so this is
    // awaited, and a failed send pages ops: the customer has paid and the code is in
    // Fulfillment.meta, ready to be sent by hand.
    if (order.productType === 'voucher' && issuedVouchers.length > 0) {
      const deliverTo = order.recipientEmail?.trim() || order.email || ''
      const reference = String(txn.referenceId ?? txn.transactionId ?? paymentIntentId)
      const sent = await this.customerEmail.sendVoucherDelivery({
        to: deliverTo,
        productName: order.productName,
        vouchers: issuedVouchers,
        faceValue: order.providerAmount,
        reference,
      })
      if (!sent) {
        await this.alert.notify(
          `Gift voucher for order ${orderId} (${paymentIntentId}, ref ${reference}) was issued but the ` +
            `delivery email to ${deliverTo} failed. Send the voucher from Fulfillment.meta by hand.`,
          'critical',
        )
      }
    }

    await params.afterDelivered()

    return { status: 'fulfilled' as const }
  }

  /**
   * Re-derive the authoritative charge for this order and refuse fulfillment unless the
   * amount actually received covers it. See file header / frontend source for the full
   * security rationale — logic preserved verbatim.
   */
  /**
   * Capture an authorised payment, once and only once the provider has delivered.
   *
   * No-op when the intent is already captured (`succeeded`) — intents minted before
   * manual capture, and redeliveries after our own capture, both land there.
   *
   * A capture failure is NOT thrown: the value has already gone out to the customer, so
   * unwinding is not an option and a retry would re-enter fulfilment, which is idempotent
   * and would not re-attempt the capture anyway. It needs a human, so it alerts.
   */
  /**
   * Daily gift-voucher cap per buyer email and per card (see voucher-limits.ts). The card
   * is known only now, from the authorised charge, so its fingerprint is recorded on the
   * order here for later checks. A buyer over the cap gets a final error, which releases
   * their hold; ops is told, as it may be a stolen card being cashed out.
   */
  private async assertVoucherLimit(
    order: VoucherFulfillmentOrder,
    orderId: string,
    paymentIntentId: string,
    cardFingerprint: string | null,
    customerId: string | null = null,
  ): Promise<void> {
    await this.prisma.order.update({
      where: { id: orderId },
      data: { buyerEmail: normaliseEmail(order.email), ...(cardFingerprint ? { cardFingerprint } : {}) },
    })
    try {
      await assertVoucherDailyLimit(this.prisma, {
        amountNgn: order.providerAmount,
        buyerEmail: order.email,
        cardFingerprint,
        accountEmail: await this.accountEmail(customerId),
        excludePaymentIntentId: paymentIntentId,
      })
    } catch (err) {
      if (!(err instanceof VoucherLimitError)) throw err
      await this.alert.notify(
        `Gift voucher order ${orderId} (${paymentIntentId}) refused: over the daily limit for its buyer ` +
          `email or card. The hold is being released. Check for a stolen card if this repeats.`,
        'warning',
      )
      throw Object.assign(new Error(err.message), { retryable: false, statusCode: 422 })
    }
  }

  /** The signed-in buyer's account email, for the voucher cap's exempt list; null for guests. */
  private async accountEmail(customerId: string | null): Promise<string | null> {
    if (!customerId) return null
    try {
      const row = await this.prisma.customer.findUnique({ where: { id: customerId }, select: { email: true } })
      return row?.email ?? null
    } catch {
      return null
    }
  }

  /** Stripe's fingerprint of the card behind an authorised intent, or null (not a card, lookup failed). */
  private async cardFingerprint(pi: Stripe.PaymentIntent): Promise<string | null> {
    const chargeId = typeof pi.latest_charge === 'string' ? pi.latest_charge : pi.latest_charge?.id
    if (!chargeId) return null
    try {
      const charge = await this.stripe.client.charges.retrieve(chargeId)
      return charge.payment_method_details?.card?.fingerprint ?? null
    } catch (err) {
      // The email cap still applies; a Stripe hiccup must not block a genuine customer.
      this.logger.warn(`Card fingerprint lookup failed for ${pi.id}: ${(err as Error).message}`)
      return null
    }
  }

  private async captureIfHeld(pi: Stripe.PaymentIntent): Promise<void> {
    if (pi.status !== 'requires_capture') return

    try {
      await this.stripe.client.paymentIntents.capture(pi.id)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.logger.error(`Capture failed after successful fulfillment for ${pi.id}: ${message}`)
      await this.alert.notify(
        `Capture FAILED after the order was already delivered for ${pi.id}: ${message}. ` +
          `Value has gone out and the customer has not been charged — capture or write off manually.`,
        'critical',
      )
    }
  }

  /**
   * CREATED -> PAID plus the promo redemption, atomically. A limit hit here (two orders
   * paid against a single-use code) is a permanent refusal: 422, non-retryable, so the
   * webhook releases the hold and the customer is not charged.
   */
  private async markPaidAndRedeem(
    orderRow: { id: string; promoCodeId: string | null; customerId: string | null; discountAmount?: unknown },
    discount: number,
    currency: string
  ): Promise<{ count: number }> {
    try {
      return await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
        const transition = await tx.order.updateMany({
          where: { id: orderRow.id, status: 'CREATED' },
          data: { status: 'PAID' },
        })
        if (transition.count === 1) {
          await recordPromoRedemption(tx, {
            promoCodeId: orderRow.promoCodeId as string,
            customerId: orderRow.customerId as string,
            orderId: orderRow.id,
            discountAmount: discount || Number(orderRow.discountAmount ?? 0),
            currency: currency.toUpperCase(),
          })
        }
        return transition
      })
    } catch (error) {
      if (error instanceof PromoRedemptionLimitError) {
        this.logger.warn(`Promo limit reached at redemption for order ${orderRow.id}: ${error.message}`)
        throw new FulfillmentError('This promo code can no longer be used for this order', 422)
      }
      throw error
    }
  }

  /**
   * The promo discount carried by an intent, as a number in the charge currency (0 when
   * none). A discount lowers what `assertPaidEnough` requires, so unlike the rest of the
   * origin check there is no leniency: it must be bound by a valid signature, and a
   * discount on an unsigned intent (or with no signing secret configured) is refused.
   */
  private signedDiscount(
    paymentIntent: Stripe.PaymentIntent,
    metadata: Record<string, string>,
    order: FulfillmentOrder
  ): number {
    const raw = metadata.discountAmount
    if (!raw) return 0

    const discount = Number(raw)
    const sig = metadata[FULFILLMENT_SIG_META]
    const bound =
      Number.isFinite(discount) &&
      discount > 0 &&
      this.signature.hasSecret() &&
      !!sig &&
      this.signature.verify(order, metadata.chargeAmount, metadata.chargeCurrency, sig, raw)
    if (!bound) {
      this.logger.error(`Unsigned or invalid promo discount on intent ${paymentIntent.id}; refusing`)
      throw new FulfillmentError('This payment was not initiated through our checkout', 403)
    }
    return discount
  }

  private async assertPaidEnough(
    paymentIntent: Stripe.PaymentIntent,
    order: FulfillmentOrder,
    discount = 0
  ): Promise<void> {
    const currency = paymentIntent.currency

    // Re-price at the rates the intent was priced at, not today's.
    const fx = await this.pricedWith(paymentIntent)
    let authoritative: number
    try {
      authoritative = await withFxSnapshot(fx, () => this.pricing.priceOrder(order, currency))
    } catch (error) {
      if (error instanceof PricingError) {
        throw new FulfillmentError(error.message, error.statusCode)
      }
      throw new FulfillmentError(
        error instanceof Error ? error.message : 'Unable to validate order price',
        502,
        { retryable: true }
      )
    }

    // A signed promo discount comes off the re-priced amount — the same subtraction
    // create-intent made, so an unchanged price yields exactly the discounted charge.
    const expected = toStripeAmount(Math.max(authoritative - discount, 0), currency)
    if (securedAmount(paymentIntent) < expected) {
      throw new FulfillmentError('Amount paid does not cover this order', 402)
    }
  }

  /**
   * The rates an intent was priced at. Intents from before live rates carry no fxRatesId
   * and were priced with the fixed table. A snapshot that can no longer be found (older
   * than the retention) falls back to today's rates, as the payment check always did.
   */
  private async pricedWith(paymentIntent: Stripe.PaymentIntent): Promise<FxSnapshot> {
    const id = paymentIntent.metadata?.fxRatesId
    if (!id || id === STATIC_FX_ID) return STATIC_SNAPSHOT
    const snapshot = await this.currency?.snapshotById(id)
    if (snapshot) return snapshot
    this.logger.warn(`FX snapshot ${id} for intent ${paymentIntent.id} not found; checking at today's rates`)
    return currentSnapshot()
  }

  /**
   * Reject intents that did not come through our checkout. A present-but-invalid signature
   * is a hard refusal; a missing signature is allowed through (pre-migration intent) since
   * value is still protected by `assertPaidEnough`. Logic preserved verbatim from the frontend.
   */
  private assertOriginatedByUs(
    paymentIntent: Stripe.PaymentIntent,
    metadata: Record<string, string>,
    order: FulfillmentOrder
  ): void {
    if (!this.signature.hasSecret()) return

    const sig = metadata[FULFILLMENT_SIG_META]
    if (!sig) {
      this.logger.warn(
        `No binding signature on intent ${paymentIntent.id}; allowing on price check (pre-migration intent).`
      )
      return
    }

    const ok = metadata.discountAmount
      ? this.signature.verify(order, metadata.chargeAmount, metadata.chargeCurrency, sig, metadata.discountAmount)
      : this.signature.verify(order, metadata.chargeAmount, metadata.chargeCurrency, sig)
    if (!ok) {
      throw new FulfillmentError('This payment was not initiated through our checkout', 403)
    }
  }
}
