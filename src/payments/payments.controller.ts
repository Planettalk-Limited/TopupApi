import { randomUUID } from 'node:crypto'
// POST create-intent + GET verify — ports TopupApp's
// src/app/api/stripe/create-payment-intent/route.ts onto the DB-backed Order/
// Fulfillment model. Behavior preserved verbatim:
//   - the Stripe charge is always computed server-side from the order via
//     `PricingService.priceOrder` — any client-supplied `amount` is ignored, binding
//     the price paid to the value delivered (see pricing.service.ts header).
//   - the PaymentIntent carries the same fulfillment metadata + HMAC binding
//     signature the frontend route attached, so `FulfillmentService` (task 9's
//     webhook) can verify it wasn't crafted directly against a leaked Stripe key.
//
// New in this backend: on success we also create the authoritative `Order` +
// `Fulfillment(PENDING)` DB rows keyed by the PaymentIntent id, and `verify` reads
// order/fulfillment status back out of the DB instead of re-querying Stripe.
import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  Post,
  Query,
  Req,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common'
import type { RawBodyRequest } from '@nestjs/common'
import { SkipThrottle, Throttle } from '@nestjs/throttler'
import { Provider as PrismaProvider, ProductType as PrismaProductType } from '@prisma/client'
import type { Request } from 'express'
import type Stripe from 'stripe'
import { AlertService } from '../common/alert.service'
import { PrismaService } from '../common/prisma.service'
import { CustomerTokenService } from '../customers/customer-token.service'
import { PromoError, PromoQuote, PromoService } from '../promo/promo.service'
import { HealthcareService } from '../providers/buhibab/healthcare.service'
import { HealthPlanService } from '../providers/buhibab/health-plan.service'
import { VoucherService } from '../providers/buhibab/voucher.service'
import { prepareAndPriceOrder } from './checkout-order'
import { CreateIntentDto } from './dto/create-intent.dto'
import { FulfillmentError, FulfillmentService } from './fulfillment.service'
import { MAX_ATTEMPTS } from './fulfillment.constants'
import { buildFulfillmentMetadata, resolveProvider } from './order-metadata'
import { PricingService } from './pricing.service'
import { FULFILLMENT_SIG_META, SignatureService } from './signature.service'
import { StripeService } from './stripe.service'
import { toStripeAmount, validateStripeAmount } from './static-fx'
import type { FulfillmentOrder, FulfillmentProductType } from './payments.types'
import { assertVoucherDailyLimit, normaliseEmail, VoucherLimitError } from './voucher-limits'

// App-wide source flag stamped on every intent we mint (see order-metadata.ts /
// createIntent below). Used by the webhook to ignore intents that did not
// originate from this app — mirrors TopupApp's
// src/app/api/stripe/webhook/route.ts APP_SOURCE constant.
const APP_SOURCE = 'planettalk-topup'

// Caps on the client-supplied GA session map. `@IsObject()` validates the container but
// class-validator does not police an arbitrary record's contents, so the bounds are
// enforced here: a caller must not be able to stuff unbounded JSON into an orders row.
const GA_SESSIONS_MAX_ENTRIES = 4
const GA_SESSIONS_MAX_KEY_LEN = 32
const GA_SESSIONS_MAX_VALUE_LEN = 64

/**
 * Reduce the untrusted `gaSessions` body field to a bounded map of GA4 measurement id ->
 * session id. Anything malformed is dropped rather than rejected: analytics context is
 * advisory, and a bad value must never cost the customer their payment.
 */
function sanitizeGaSessions(raw: Record<string, unknown> | undefined): Record<string, string> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null

  const clean: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (Object.keys(clean).length >= GA_SESSIONS_MAX_ENTRIES) break
    if (typeof value !== 'string') continue
    // Measurement ids look like G-XXXXXXXXXX; session ids are numeric timestamps.
    if (!/^G-[A-Z0-9]{4,20}$/i.test(key) || key.length > GA_SESSIONS_MAX_KEY_LEN) continue
    if (!/^\d{1,20}$/.test(value) || value.length > GA_SESSIONS_MAX_VALUE_LEN) continue
    clean[key] = value
  }

  return Object.keys(clean).length > 0 ? clean : null
}

function mapProductType(productType: FulfillmentProductType): PrismaProductType {
  switch (productType) {
    case 'topup':
      return PrismaProductType.TOPUP
    case 'data':
      return PrismaProductType.DATA
    case 'giftcard':
      return PrismaProductType.GIFTCARD
    case 'utility':
      return PrismaProductType.UTILITY
    case 'healthcare':
    // Health plans are a healthcare subcategory: same enum, told apart by Stripe metadata.
    case 'healthplan':
      return PrismaProductType.HEALTHCARE
    case 'voucher':
      return PrismaProductType.VOUCHER
  }
}

@Controller('payments')
export class PaymentsController {
  private readonly logger = new Logger(PaymentsController.name)

  constructor(
    private readonly prisma: PrismaService,
    private readonly stripe: StripeService,
    private readonly pricing: PricingService,
    private readonly signature: SignatureService,
    private readonly fulfillment: FulfillmentService,
    private readonly alert: AlertService,
    private readonly healthcare: HealthcareService,
    // Optional so the existing positional unit-test wiring keeps compiling; Nest always
    // injects both (PaymentsModule imports PromoModule + CustomersModule).
    private readonly promo?: PromoService,
    private readonly customerTokens?: CustomerTokenService,
    private readonly vouchers?: VoucherService,
    private readonly healthPlans?: HealthPlanService,
  ) {}

  // Matches the frontend route's rate limit (15 requests / 60s per caller).
  @Throttle({ default: { limit: 15, ttl: 60_000 } })
  @Post('create-intent')
  async createIntent(@Body() dto: CreateIntentDto, @Headers('authorization') authorization?: string) {
    if (!this.stripe.hasConfig()) {
      throw new ServiceUnavailableException('Payment service is not configured. Please contact support.')
    }

    const { customer, order, currency, subtotal, quote, chargeAmount } = await this.prepareCheckout(dto, authorization)

    // A full-discount code (PromoCode.allowFullDiscount) can bring the order to exactly 0.
    // Stripe cannot take a £0 payment, so no intent is created. Nothing is placed here
    // either: this endpoint also runs when a code is merely APPLIED on the payment step,
    // so the customer confirms explicitly through POST free-checkout.
    if (chargeAmount === 0 && quote && customer) {
      return {
        free: true as const,
        amount: 0,
        currency: currency.toUpperCase(),
        subtotal,
        discount: quote.discount,
        promoCode: quote.promo.code,
      }
    }

    const validation = validateStripeAmount(chargeAmount, currency)
    if (!validation.valid) {
      throw new BadRequestException(validation.error)
    }

    const chargeAmountStr = String(chargeAmount)
    const chargeCurrencyStr = currency.toUpperCase()
    const discountAmountStr = quote ? String(quote.discount) : undefined
    const fulfillmentMetadata = buildFulfillmentMetadata(order)

    // Bind this intent to our route: only intents we minted carry a valid signature, so
    // an intent crafted directly via the Stripe API (e.g. with a leaked key) cannot be
    // fulfilled. A promo discount is bound too: the webhook only honours a signed one.
    const fulfillmentSig = discountAmountStr
      ? this.signature.sign(order, chargeAmountStr, chargeCurrencyStr, discountAmountStr)
      : this.signature.sign(order, chargeAmountStr, chargeCurrencyStr)

    const paymentIntent = await this.stripe.client.paymentIntents.create({
      amount: toStripeAmount(chargeAmount, currency),
      currency,
      /**
       * Authorise now, capture only once the provider has actually delivered. Before this,
       * a failed fulfilment left the customer debited with nothing to show for it and a
       * human refunding by hand from the admin panel.
       *
       * Stripe filters `automatic_payment_methods` down to those that support a hold, so
       * pay-now bank redirects (Bancontact in Belgium, EPS in Austria) stop being offered.
       * That is a deliberate trade-off — one code path in exchange for two local methods.
       */
      capture_method: 'manual',
      automatic_payment_methods: {
        enabled: true,
      },
      // Vouchers always go through the card issuer's 3-D Secure check where the card
      // supports it, which moves fraud chargeback liability to the issuer. Other
      // products keep Stripe's own judgement.
      ...(order.productType === 'voucher'
        ? { payment_method_options: { card: { request_three_d_secure: 'any' as const } } }
        : {}),
      metadata: {
        ...fulfillmentMetadata,
        chargeAmount: chargeAmountStr,
        chargeCurrency: chargeCurrencyStr,
        // discountAmount is signed; promoCode is informational (dashboard readability).
        ...(quote ? { discountAmount: discountAmountStr as string, promoCode: quote.promo.code } : {}),
        [FULFILLMENT_SIG_META]: fulfillmentSig,
      },
    })

    // Analytics context rides alongside the order, never inside the signed payload, and
    // never into Stripe metadata (which the webhook re-derives the signed order from).
    await this.createOrderRow(
      paymentIntent.id,
      order,
      chargeAmount,
      chargeCurrencyStr,
      {
        gaClientId: dto.gaClientId ?? null,
        gaSessions: sanitizeGaSessions(dto.gaSessions),
      },
      {
        customerId: customer?.id,
        ...(quote ? { promoCodeId: quote.promo.id, discountAmount: quote.discount, subtotalAmount: subtotal } : {}),
      },
    )

    return {
      clientSecret: paymentIntent.client_secret,
      paymentIntentId: paymentIntent.id,
      // Authoritative amount the customer will be charged. The client should display this.
      amount: chargeAmount,
      currency: chargeCurrencyStr,
      ...(quote ? { subtotal, discount: quote.discount, promoCode: quote.promo.code } : {}),
    }
  }

  /**
   * Free checkout. The reference is our own `free_<uuid>` (never a Stripe id), and the
   * order to fulfil is stored on the row, because there is no Stripe metadata to read it
   * back from. The promo redemption is recorded when fulfilment marks the order PAID,
   * under the code's row lock, so a single-use code cannot be spent twice even by two
   * simultaneous checkouts. The client polls `verify` with the reference, as after a card
   * payment.
   */
  private async createFreeOrder(
    order: FulfillmentOrder,
    currency: string,
    subtotal: number,
    quote: PromoQuote,
    customerId: string,
    dto: CreateIntentDto,
  ) {
    const reference = `free_${randomUUID()}`
    const chargeCurrency = currency.toUpperCase()

    await this.createOrderRow(
      reference,
      order,
      0,
      chargeCurrency,
      { gaClientId: dto.gaClientId ?? null, gaSessions: sanitizeGaSessions(dto.gaSessions) },
      {
        customerId,
        promoCodeId: quote.promo.id,
        discountAmount: quote.discount,
        subtotalAmount: subtotal,
        freeCheckout: true,
        fulfillmentMetadata: buildFulfillmentMetadata(order),
      },
    )

    // Not awaited: a provider call can take several seconds, and the client polls verify
    // exactly as it does after a card payment. runFreeFulfilment never throws.
    void this.runFreeFulfilment(reference)

    return {
      free: true as const,
      paymentIntentId: reference,
      amount: 0,
      currency: chargeCurrency,
      subtotal,
      discount: quote.discount,
      promoCode: quote.promo.code,
    }
  }

  /**
   * Fulfil a free order and deal with failure the way the webhook does for a card payment:
   *  - retryable: leave it; reconciliation retries PAID orders whose fulfilment FAILED.
   *  - permanent, nothing delivered: cancel the order and remove its redemption, so the
   *    customer's single-use code works again (the card equivalent is releasing the hold).
   *  - permanent after every attempt was used up (value may have gone out, e.g. a voucher
   *    issued without a code): keep the code spent and page ops to check by hand.
   */
  private async runFreeFulfilment(reference: string): Promise<void> {
    try {
      await this.fulfillment.fulfillByPaymentIntentId(reference)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      try {
        const retryable =
          error instanceof FulfillmentError && (error.statusCode === 409 || error.retryable === true)
        if (retryable) {
          this.logger.warn(`Retryable fulfilment failure for free order ${reference}: ${message}`)
          return
        }

        const row = await this.prisma.fulfillment.findFirst({ where: { order: { paymentIntentId: reference } } })
        if (row && row.attempts >= MAX_ATTEMPTS) {
          await this.alert.notify(
            `Free order ${reference} failed after value may have been issued: ${message}. ` +
              `Its promo code stays used. Check the provider and deliver or write off by hand.`,
            'critical',
          )
          return
        }

        this.logger.warn(`Free order ${reference} permanently failed, cancelling: ${message}`)
        await this.prisma.order.updateMany({
          where: { paymentIntentId: reference, status: { in: ['CREATED', 'PAID', 'FAILED'] } },
          data: { status: 'CANCELED' },
        })
        await this.prisma.promoRedemption.deleteMany({ where: { order: { paymentIntentId: reference } } })
      } catch (handlingError) {
        this.logger.error(
          `Could not handle the failure of free order ${reference} (${message}): ` +
            `${handlingError instanceof Error ? handlingError.message : String(handlingError)}`,
        )
      }
    }
  }

  /**
   * Shared by create-intent and free-checkout: who is buying, the order (validated and
   * priced by the server, never the client), the promo discount, and the voucher daily
   * cap. Nothing is charged, created or placed here.
   */
  private async prepareCheckout(dto: CreateIntentDto, authorization?: string) {
    // Optional signed-in buyer. Anything short of a valid customer token (none, expired,
    // an admin token) is simply a guest checkout, exactly as before accounts existed —
    // other API clients must keep working unchanged.
    const customer = (await this.customerTokens?.resolveBearer(authorization)) ?? null
    const promoCode = dto.promoCode?.trim()
    // Promo codes have per-customer limits, so they need a known customer. Checked before
    // any provider call or charge.
    if (promoCode && !customer) {
      throw new UnauthorizedException({ code: 'LOGIN_REQUIRED', message: 'Log in to use a promo code' })
    }

    // Validates/normalises the order and computes the authoritative server price — any
    // client-supplied amount is ignored (see checkout-order.ts / pricing.service.ts). The
    // global £3–£20 band applies here, to the full pre-discount price.
    const { order, currency, subtotal } = await prepareAndPriceOrder(
      { pricing: this.pricing, healthcare: this.healthcare, vouchers: this.vouchers, healthPlans: this.healthPlans },
      dto.order,
      dto.currency,
    )

    // Promo discount: computed only here, from the server subtotal, never from the client.
    // The discounted total becomes THE charge — signed below, so the webhook accepts it.
    let quote: PromoQuote | null = null
    if (promoCode && customer) {
      if (!this.promo) {
        throw new ServiceUnavailableException('Promo codes are not available')
      }
      try {
        quote = await this.promo.quote({
          code: promoCode,
          customerId: customer.id,
          productType: order.productType,
          subtotal,
          currency,
        })
      } catch (error) {
        if (error instanceof PromoError) {
          throw new BadRequestException({ code: error.code, message: error.message })
        }
        throw error
      }
    }
    const chargeAmount = quote ? quote.total : subtotal

    // Gift vouchers are cash to a card thief: cap each buyer email per day before any
    // money is held. The per-card cap runs at fulfilment, once the card is known.
    if (order.productType === 'voucher') {
      try {
        await assertVoucherDailyLimit(this.prisma, { amountNgn: order.providerAmount, buyerEmail: order.email })
      } catch (error) {
        if (error instanceof VoucherLimitError) {
          throw new BadRequestException({ code: 'VOUCHER_DAILY_LIMIT', message: error.message })
        }
        throw error
      }
    }

    return { customer, order, currency, subtotal, quote, chargeAmount }
  }

  /**
   * Place a free order (total 0 through a full-discount promo code) once the customer
   * confirms it. Everything is re-derived on the server exactly as create-intent does, so
   * the client cannot make an order free; anything that does not come out at exactly 0 is
   * refused, and goes through a card payment instead.
   */
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('free-checkout')
  async freeCheckout(@Body() dto: CreateIntentDto, @Headers('authorization') authorization?: string) {
    const { customer, order, currency, subtotal, quote, chargeAmount } = await this.prepareCheckout(dto, authorization)
    if (chargeAmount !== 0 || !quote || !customer) {
      throw new BadRequestException({ code: 'NOT_FREE', message: 'This order is not free; please pay by card' })
    }
    return this.createFreeOrder(order, currency, subtotal, quote, customer.id, dto)
  }

  @Get('verify')
  async verify(@Query('paymentIntentId') paymentIntentId: string) {
    if (!paymentIntentId?.trim()) {
      throw new BadRequestException('paymentIntentId is required')
    }

    const order = await this.prisma.order.findUnique({
      where: { paymentIntentId },
      include: { fulfillment: true },
    })

    if (!order) {
      throw new NotFoundException('Order not found')
    }

    // Electricity prepaid-meter token/units are the customer's OWN credential (needed to
    // load their meter), not a secret like a gift-card code — so they are safe to return
    // here for the receipt. We whitelist only `token`/`units`; gift-card `cardCode`/`cardPin`
    // are NEVER returned by verify (they stay behind the ownership-guarded gift-card-code endpoint).
    const meta =
      order.fulfillment?.meta && typeof order.fulfillment.meta === 'object' && !Array.isArray(order.fulfillment.meta)
        ? (order.fulfillment.meta as Record<string, unknown>)
        : null
    const token = meta && typeof meta.token === 'string' ? meta.token : null
    const units =
      meta && (typeof meta.units === 'string' || typeof meta.units === 'number') ? meta.units : null
    // Health plans: the policy number (needed, with the member phone, to renew) and the
    // cover end. The buyer's own purchase details, like an electricity token.
    const policyNumber = meta && typeof meta.policyNumber === 'string' ? meta.policyNumber : null
    const coverEndDate = meta && typeof meta.endDate === 'string' ? meta.endDate : null

    return {
      orderStatus: order.status,
      fulfillmentStatus: order.fulfillment?.status ?? null,
      providerTransactionId: order.fulfillment?.providerTransactionId ?? null,
      error: order.fulfillment?.lastError ?? null,
      // Lets the frontend render the receipt straight from this response instead of a
      // second round trip. Deliberately excludes gift-card codes / other `fulfillment.meta` —
      // those stay behind the ownership-guarded `gift-card-code` endpoint above.
      transaction: {
        transactionId: order.fulfillment?.providerTransactionId ?? null,
        amount: Number(order.providerAmount),
        currency: order.providerCurrency,
        productName: order.productName ?? null,
        recipientPhone: order.recipientPhone ?? null,
        provider: order.provider === 'PLANETTALK' ? 'planettalk' : 'reloadly',
        // Electricity only (null for airtime/data/cabletv/gift-cards).
        token,
        units,
        ...(policyNumber ? { policyNumber, coverEndDate } : {}),
      },
    }
  }

  // Mirrors the frontend's ownership guard (TopupApp's
  // verifyPaymentIntentOwnership / redeem-code route): the caller must supply
  // BOTH the paymentIntentId AND the providerTransactionId that fulfilment
  // produced. Knowing only the paymentIntentId (e.g. guessed/enumerated) is
  // not enough — the providerTransactionId is only known to a client that
  // already went through (or was returned) a successful fulfilment, so this
  // is not guessable/brute-forceable in practice.
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Get('gift-card-code')
  async getGiftCardCode(
    @Query('paymentIntentId') paymentIntentId: string,
    @Query('providerTransactionId') providerTransactionId: string,
  ) {
    if (!paymentIntentId?.trim() || !providerTransactionId?.trim()) {
      throw new BadRequestException('paymentIntentId and providerTransactionId are required')
    }

    const order = await this.prisma.order.findUnique({
      where: { paymentIntentId },
      include: { fulfillment: true },
    })

    if (!order) {
      throw new NotFoundException('Order not found')
    }

    const fulfillment = order.fulfillment
    // SECURITY: a refunded/charged-back order must not still surface the redeemable
    // code — value delivery is being reversed/disputed, so allowing another fetch
    // here would let the customer double-dip (redeem the code AND keep the refund).
    const owns =
      fulfillment?.status === 'FULFILLED' &&
      !!fulfillment.providerTransactionId &&
      fulfillment.providerTransactionId === providerTransactionId &&
      !order.refunded &&
      !order.disputed

    if (!owns) {
      throw new ForbiddenException('Unauthorized to access this gift card code')
    }

    const meta = (fulfillment.meta ?? {}) as Record<string, unknown>
    const cardCode = typeof meta.cardCode === 'string' ? meta.cardCode : null

    if (!cardCode) {
      throw new NotFoundException('Gift card code not available')
    }

    return {
      cardCode,
      ...(typeof meta.cardPin === 'string' ? { cardPin: meta.cardPin } : {}),
      ...(typeof meta.redemptionUrl === 'string' ? { redemptionUrl: meta.redemptionUrl } : {}),
    }
  }

  // Ports TopupApp's src/app/api/stripe/webhook/route.ts onto FulfillmentService.
  // Requires `NestFactory.create(AppModule, { rawBody: true })` in main.ts so
  // `req.rawBody` is the untouched request body Stripe signed (JSON.parse'd body
  // would fail signature verification).
  @SkipThrottle()
  @Post('webhook')
  async webhook(@Req() req: RawBodyRequest<Request>) {
    const signature = req.headers['stripe-signature'] as string | undefined

    let event: Stripe.Event
    try {
      event = this.stripe.constructEvent(req.rawBody as Buffer, signature as string)
    } catch (error) {
      if (error instanceof ServiceUnavailableException) throw error
      throw new BadRequestException('Invalid webhook signature')
    }

    switch (event.type) {
      // Under manual capture THIS is the authorisation event, and the one that should
      // trigger fulfilment. `succeeded` now arrives after our own capture.
      case 'payment_intent.amount_capturable_updated':
        return this.handlePaymentIntentAuthorized(event.data.object as Stripe.PaymentIntent)
      case 'payment_intent.succeeded':
        return this.handlePaymentIntentSucceeded(event.data.object as Stripe.PaymentIntent)
      case 'payment_intent.canceled':
        return this.handlePaymentIntentCanceled(event.data.object as Stripe.PaymentIntent)
      case 'charge.refunded':
        return this.handleChargeRefunded(event.data.object as Stripe.Charge)
      case 'charge.dispute.created':
        return this.handleDisputeCreated(event.data.object as Stripe.Dispute)
      default:
        return { received: true }
    }
  }

  /**
   * Authoritative fulfillment trigger — the reliable server-to-server path that
   * fulfills the order even if the customer's browser closed before the client-side
   * fallback ran. Status codes are chosen so Stripe's built-in retry works FOR us:
   *  - retryable failure (provider 5xx / network / 409 already-claimed-elsewhere) ->
   *    500 so Stripe redelivers with backoff (fulfillByPaymentIntentId is idempotent,
   *    so redelivery is safe).
   *  - non-retryable refusal (bad order, price/origin check) -> 200; retrying can
   *    never help, so don't make Stripe hammer us — alert a human instead.
   */
  /**
   * Authorisation landed: the customer's funds are HELD, not taken.
   *
   * Fulfil first, and only capture once the provider has actually delivered. The three
   * outcomes map onto what should happen to the hold:
   *   - delivered        -> capture; the customer is charged for something they received.
   *   - retryable failure -> leave the hold alone and 500 so Stripe redelivers. Cancelling
   *                          here would throw away a payment that is about to succeed.
   *   - permanent failure -> cancel, releasing the hold. This is the case that used to
   *                          leave a debited customer waiting on a manual refund.
   */
  private async handlePaymentIntentAuthorized(paymentIntent: Stripe.PaymentIntent) {
    if (paymentIntent.metadata?.source !== APP_SOURCE) {
      return { received: true, skipped: true }
    }

    try {
      await this.fulfillment.fulfillByPaymentIntentId(paymentIntent.id)
    } catch (error) {
      const retryable =
        error instanceof FulfillmentError && (error.statusCode === 409 || error.retryable === true)
      const message = error instanceof Error ? error.message : String(error)

      if (retryable) {
        this.logger.warn(`Retryable fulfillment failure for ${paymentIntent.id}: ${message}`)
        throw new InternalServerErrorException('Fulfillment failed, will retry')
      }

      this.logger.error(`Fulfillment permanently failed for ${paymentIntent.id}: ${message}`)
      await this.releaseHold(paymentIntent.id, message)
      return { received: true, fulfillmentFailed: true, holdReleased: true }
    }

    // Capture happens inside FulfillmentService — see captureIfHeld there. Doing it
    // here as well would double-capture, and would still leave reconciliation's
    // recovery path uncaptured.
    return { received: true }
  }

  /** Release the authorisation so the customer's money stops being held. */
  private async releaseHold(paymentIntentId: string, reason: string) {
    try {
      await this.stripe.client.paymentIntents.cancel(paymentIntentId)
    } catch (error) {
      // Deliberately leaves the order as-is: the money IS still held, so nothing may tell
      // the customer they were not charged.
      const message = error instanceof Error ? error.message : String(error)
      this.logger.error(`Failed to cancel authorization for ${paymentIntentId}: ${message}`)
      await this.alert.notify(
        `Fulfillment permanently failed for ${paymentIntentId} (${reason}) AND the authorization ` +
          `could not be released: ${message}. The customer's funds are still held — cancel manually.`,
        'critical',
      )
      return
    }

    // Record it straight away rather than waiting for Stripe's payment_intent.canceled echo,
    // so the customer's verify poll sees it immediately. Without this the order stayed PAID,
    // and the customer was told to contact support about money that was never taken.
    await this.markCanceled(paymentIntentId)
  }

  /**
   * Nothing was captured: mark the order CANCELED. Only from states where that is the
   * truth — a FULFILLED/REFUNDED/DISPUTED order is never overwritten.
   */
  private async markCanceled(paymentIntentId: string) {
    await this.prisma.order.updateMany({
      where: { paymentIntentId, status: { in: ['CREATED', 'PAID', 'FAILED'] } },
      data: { status: 'CANCELED' },
    })
  }

  /**
   * Stripe cancelled the intent — our own hold release, the ~7-day authorisation expiry,
   * or someone cancelling in the dashboard. Only this event covers all three, so it is
   * what keeps the admin from showing PAID for money that was never taken.
   */
  private async handlePaymentIntentCanceled(paymentIntent: Stripe.PaymentIntent) {
    await this.markCanceled(paymentIntent.id)
    return { received: true }
  }

  private async handlePaymentIntentSucceeded(paymentIntent: Stripe.PaymentIntent) {
    if (paymentIntent.metadata?.source !== APP_SOURCE) {
      return { received: true, skipped: true }
    }

    try {
      await this.fulfillment.fulfillByPaymentIntentId(paymentIntent.id)
      return { received: true }
    } catch (error) {
      const retryable =
        error instanceof FulfillmentError && (error.statusCode === 409 || error.retryable === true)

      const message = error instanceof Error ? error.message : String(error)

      if (retryable) {
        this.logger.warn(`Retryable fulfillment failure for ${paymentIntent.id}: ${message}`)
        throw new InternalServerErrorException('Fulfillment failed, will retry')
      }

      this.logger.error(`Fulfillment permanently failed for ${paymentIntent.id}: ${message}`)
      await this.alert.notify(
        `Fulfillment permanently failed for ${paymentIntent.id}: ${message}. ` +
          `Customer paid but order was not delivered — manual retry required.`,
        'critical',
      )
      return { received: true, fulfillmentFailed: true }
    }
  }

  /**
   * A refund was issued. Flag the order so reconciliation/admin tooling can see it —
   * value may already have been delivered to the provider. `updateMany` (not `update`)
   * so a payment intent we don't have an order row for doesn't throw.
   */
  private async handleChargeRefunded(charge: Stripe.Charge) {
    const paymentIntentId =
      typeof charge.payment_intent === 'string' ? charge.payment_intent : charge.payment_intent?.id

    if (paymentIntentId) {
      await this.prisma.order.updateMany({
        where: { paymentIntentId },
        data: { refunded: true },
      })
    }

    return { received: true }
  }

  /**
   * A chargeback was opened — the highest-risk fraud signal, since value may already
   * be delivered and is now at risk. Flag the order for reconciliation/admin tooling.
   */
  private async handleDisputeCreated(dispute: Stripe.Dispute) {
    const paymentIntentId =
      typeof dispute.payment_intent === 'string' ? dispute.payment_intent : dispute.payment_intent?.id

    if (paymentIntentId) {
      await this.prisma.order.updateMany({
        where: { paymentIntentId },
        data: { disputed: true },
      })
    }

    return { received: true }
  }

  private async createOrderRow(
    paymentIntentId: string,
    order: FulfillmentOrder,
    chargeAmount: number,
    chargeCurrency: string,
    analytics: { gaClientId: string | null; gaSessions: Record<string, string> | null },
    account: {
      customerId?: string
      promoCodeId?: string
      discountAmount?: number
      subtotalAmount?: number
      freeCheckout?: boolean
      fulfillmentMetadata?: Record<string, string>
    } = {},
  ): Promise<void> {
    const provider = resolveProvider(order.countryCode, order.productType).toUpperCase() as PrismaProvider

    const data: Record<string, unknown> = {
      paymentIntentId,
      productType: mapProductType(order.productType),
      provider,
      countryCode: order.countryCode.toUpperCase(),
      productName: order.productName,
      providerAmount: order.providerAmount,
      providerCurrency: order.providerCurrency.toUpperCase(),
      chargeAmount,
      chargeCurrency,
      status: 'CREATED',
      gaClientId: analytics.gaClientId,
      gaSessions: analytics.gaSessions ?? undefined,
      fulfillment: { create: { status: 'PENDING' } },
    }
    // Only set when present, so guest orders write exactly the row they always have.
    for (const [key, value] of Object.entries(account)) {
      if (value !== undefined) data[key] = value
    }

    switch (order.productType) {
      case 'topup':
      case 'data':
        data.operatorId = String(order.operatorId)
        data.recipientPhone = order.recipientPhone
        break
      case 'giftcard':
        data.productId = String(order.productId)
        data.recipientEmail = order.recipientEmail
        break
      case 'utility':
        data.billerId = String(order.billerId)
        data.accountNumber = order.accountNumber
        break
      case 'healthcare':
        data.productId = String(order.productId)
        data.recipientPhone = order.details?.patient.phone
        data.recipientEmail = order.details?.patient.email ?? null
        data.details = order.details
        break
      case 'healthplan':
        data.productId = String(order.productId)
        data.recipientPhone = order.details?.memberPhone
        data.recipientEmail = order.details?.member?.email ?? null
        data.details = order.details
        break
      case 'voucher':
        data.productId = String(order.productId)
        data.recipientEmail = order.recipientEmail ?? null
        data.buyerEmail = normaliseEmail(order.email)
        break
    }

    await this.prisma.order.create({ data: data as never })
  }
}
