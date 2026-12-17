import { Test } from '@nestjs/testing'
import { GiftEntitlementService } from '../gift-campaign/gift-entitlement.service'
import { FulfillmentService, FulfillmentError } from './fulfillment.service'
import { CurrencyService } from '../currency/currency.service'
import { activeSnapshot, setLiveSnapshot, STATIC_SNAPSHOT } from '../currency/fx-rates'
import { PrismaService } from '../common/prisma.service'
import { StripeService } from './stripe.service'
import { PricingService } from './pricing.service'
import { SignatureService, FULFILLMENT_SIG_META } from './signature.service'
import { ReloadlyTopupExecutor } from './executors/reloadly-topup.executor'
import { ReloadlyGiftCardExecutor } from './executors/reloadly-gift-card.executor'
import { ReloadlyPayBillExecutor } from './executors/reloadly-pay-bill.executor'
import { PlanetTalkTopupExecutor } from './executors/planettalk-topup.executor'
import { PlanetTalkPayBillExecutor } from './executors/planettalk-pay-bill.executor'
import { PlanetTalkHealthcareExecutor } from './executors/planettalk-healthcare.executor'
import { PlanetTalkVoucherExecutor } from './executors/planettalk-voucher.executor'
import { CustomerEmailService } from '../common/customer-email.service'
import { AlertService } from '../common/alert.service'
import { GaMeasurementProtocolService } from '../common/ga-measurement-protocol.service'
import { buildFulfillmentMetadata } from './order-metadata'
import type {
  GiftCardFulfillmentOrder,
  HealthcareDetails,
  HealthcareFulfillmentOrder,
  TopupFulfillmentOrder,
  UtilityFulfillmentOrder,
  VoucherFulfillmentOrder,
} from './payments.types'
import { MAX_ATTEMPTS } from './fulfillment.constants'

const healthcareDetails: HealthcareDetails = {
  isDelivery: true,
  buyerPhone: '+447700900000',
  patient: {
    firstName: 'Ada',
    lastName: 'Obi',
    gender: 'Female',
    phone: '08012345678',
    address: '1 Allen Avenue, Ikeja, Lagos',
  },
  drugs: [{ drugName: 'EMZOR PARACETAMOL SYRUP 60ML', quantity: 2, unitPrice: 912 }],
}

const healthcareFulfillmentOrder: HealthcareFulfillmentOrder = {
  productType: 'healthcare',
  countryCode: 'NG',
  productId: 1951,
  providerAmount: 1824,
  providerCurrency: 'NGN',
  email: 'buyer@example.com',
  details: healthcareDetails,
}

const fulfillmentOrder: TopupFulfillmentOrder = {
  productType: 'topup',
  countryCode: 'GB',
  operatorId: 1,
  recipientPhone: '+447700900000',
  providerAmount: 10,
  providerCurrency: 'GBP',
  useLocalAmount: false,
  email: 'buyer@example.com',
}

const giftCardFulfillmentOrder: GiftCardFulfillmentOrder = {
  productType: 'giftcard',
  countryCode: 'GB',
  productId: 42,
  providerAmount: 20,
  providerCurrency: 'GBP',
}

const utilityFulfillmentOrder: UtilityFulfillmentOrder = {
  productType: 'utility',
  countryCode: 'GB',
  billerId: 7,
  accountNumber: '04223568280',
  providerAmount: 10,
  providerCurrency: 'GBP',
}

const ngTopupFulfillmentOrder: TopupFulfillmentOrder = {
  productType: 'topup',
  countryCode: 'NG',
  operatorId: 100,
  recipientPhone: '08012345678',
  providerAmount: 200,
  providerCurrency: 'NGN',
  useLocalAmount: true,
}

const ngUtilityFulfillmentOrder: UtilityFulfillmentOrder = {
  productType: 'utility',
  countryCode: 'NG',
  billerId: 42,
  accountNumber: '1234567890',
  providerAmount: 20000,
  providerCurrency: 'NGN',
}

const voucherFulfillmentOrder: VoucherFulfillmentOrder = {
  productType: 'voucher',
  countryCode: 'NG',
  productId: 1957,
  providerAmount: 10000,
  providerCurrency: 'NGN',
  productName: 'Market Square gift voucher',
  email: 'buyer@example.com',
  recipientEmail: 'friend@example.com',
}

const ISSUED_VOUCHER = { code: '321154121525', pin: '7545', serial: '301126367', expiresAt: '2027-10-22T11:48:04Z', value: 10000 }

const ORDER_ROW_ID = 'order-row-1'
const PAYMENT_INTENT_ID = 'pi_test_123'

function buildPi(overrides: Partial<Record<string, any>> = {}) {
  return {
    id: PAYMENT_INTENT_ID,
    status: 'succeeded',
    currency: 'gbp',
    amount_received: 1300, // £13.00 in minor units
    metadata: buildFulfillmentMetadata(fulfillmentOrder),
    ...overrides,
  }
}

function buildOrderRow(overrides: Partial<Record<string, any>> = {}) {
  return {
    id: ORDER_ROW_ID,
    paymentIntentId: PAYMENT_INTENT_ID,
    productType: 'TOPUP',
    provider: 'RELOADLY',
    countryCode: 'GB',
    status: 'CREATED',
    chargeAmount: 13,
    chargeCurrency: 'GBP',
    productName: 'MTN Airtime',
    gaClientId: null,
    gaSessions: null,
    fulfillment: { id: 'fulfillment-1', orderId: ORDER_ROW_ID, status: 'PENDING' },
    ...overrides,
  }
}

describe('FulfillmentService', () => {
  let prisma: {
    order: { findUnique: jest.Mock; update: jest.Mock; updateMany: jest.Mock; aggregate: jest.Mock }
    fulfillment: { update: jest.Mock }
    providerCallLog: { create: jest.Mock }
    $transaction: jest.Mock
  }
  // The mock "tx" handed to the callback passed into prisma.$transaction. Under the
  // three-phase structure this is used ONLY for the claim (SELECT ... FOR UPDATE +
  // the PROCESSING write) — never for the executor call or the result writes, which
  // go through `prisma.*` directly (see the `prisma` mock above).
  let txMock: {
    $queryRaw: jest.Mock
    fulfillment: { update: jest.Mock }
  }
  let stripe: {
    client: { paymentIntents: { retrieve: jest.Mock; capture: jest.Mock }; charges: { retrieve: jest.Mock } }
  }
  let pricing: { priceOrder: jest.Mock }
  let signature: { hasSecret: jest.Mock; verify: jest.Mock }
  let executor: { execute: jest.Mock }
  let giftCardExecutor: { execute: jest.Mock }
  let payBillExecutor: { execute: jest.Mock }
  let planetTalkTopupExecutor: { execute: jest.Mock }
  let planetTalkPayBillExecutor: { execute: jest.Mock }
  let planetTalkHealthcareExecutor: { execute: jest.Mock }
  let planetTalkVoucherExecutor: { execute: jest.Mock }
  let customerEmail: { sendPurchaseConfirmation: jest.Mock; sendVoucherDelivery: jest.Mock }
  let alert: { notify: jest.Mock }
  let ga: { sendPurchase: jest.Mock }
  let service: FulfillmentService
  let currency: { snapshotById: jest.Mock }

  beforeEach(async () => {
    currency = { snapshotById: jest.fn().mockResolvedValue(null) }
    txMock = {
      $queryRaw: jest.fn(),
      fulfillment: { update: jest.fn().mockResolvedValue({}) },
    }

    prisma = {
      order: {
        findUnique: jest.fn().mockResolvedValue(buildOrderRow()),
        update: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        aggregate: jest.fn().mockResolvedValue({ _sum: { providerAmount: null } }),
      },
      fulfillment: { update: jest.fn().mockResolvedValue({}) },
      providerCallLog: { create: jest.fn().mockResolvedValue({}) },
      $transaction: jest.fn((cb: (tx: typeof txMock) => unknown) => cb(txMock)),
    }

    stripe = {
      client: {
        paymentIntents: {
          retrieve: jest.fn().mockResolvedValue(buildPi()),
          capture: jest.fn().mockResolvedValue({ id: PAYMENT_INTENT_ID, status: 'succeeded' }),
        },
        charges: {
          retrieve: jest.fn().mockResolvedValue({ payment_method_details: { card: { fingerprint: 'fp_card_1' } } }),
        },
      },
    }

    pricing = { priceOrder: jest.fn().mockResolvedValue(13.0) } // matches amount_received=1300 @ GBP

    signature = { hasSecret: jest.fn().mockReturnValue(false), verify: jest.fn() }

    executor = {
      execute: jest.fn().mockResolvedValue({
        transactionId: 999,
        status: 'SUCCESSFUL',
        timestamp: new Date().toISOString(),
        provider: 'reloadly',
      }),
    }

    giftCardExecutor = {
      execute: jest.fn().mockResolvedValue({
        transaction: {
          transactionId: 888,
          status: 'SUCCESSFUL',
          timestamp: new Date().toISOString(),
          provider: 'reloadly',
        },
        giftCard: { cardCode: 'CARD-CODE-123', cardPin: '9999' },
      }),
    }

    payBillExecutor = {
      execute: jest.fn().mockResolvedValue({
        transactionId: 777,
        billerId: 7,
        status: 'SUCCESSFUL',
        timestamp: new Date().toISOString(),
        provider: 'reloadly',
      }),
    }

    planetTalkTopupExecutor = {
      execute: jest.fn().mockResolvedValue({
        transactionId: 555,
        status: 'SUCCESSFUL',
        deliveryStatus: 'DELIVERED',
        meta: null,
        timestamp: new Date().toISOString(),
        provider: 'planettalk',
      }),
    }

    planetTalkPayBillExecutor = {
      execute: jest.fn().mockResolvedValue({
        transactionId: 666,
        billerId: 42,
        status: 'SUCCESSFUL',
        timestamp: new Date().toISOString(),
        provider: 'planettalk',
      }),
    }

    planetTalkHealthcareExecutor = { execute: jest.fn() }
    planetTalkVoucherExecutor = { execute: jest.fn() }

    customerEmail = {
      sendPurchaseConfirmation: jest.fn().mockResolvedValue(undefined),
      sendVoucherDelivery: jest.fn().mockResolvedValue(true),
    }
    alert = { notify: jest.fn().mockResolvedValue(undefined) }
    ga = { sendPurchase: jest.fn().mockResolvedValue(undefined) }

    const moduleRef = await Test.createTestingModule({
      providers: [
        FulfillmentService,
        { provide: PrismaService, useValue: prisma },
        { provide: StripeService, useValue: stripe },
        { provide: PricingService, useValue: pricing },
        { provide: SignatureService, useValue: signature },
        { provide: ReloadlyTopupExecutor, useValue: executor },
        { provide: ReloadlyGiftCardExecutor, useValue: giftCardExecutor },
        { provide: ReloadlyPayBillExecutor, useValue: payBillExecutor },
        { provide: PlanetTalkTopupExecutor, useValue: planetTalkTopupExecutor },
        { provide: PlanetTalkPayBillExecutor, useValue: planetTalkPayBillExecutor },
        { provide: PlanetTalkHealthcareExecutor, useValue: planetTalkHealthcareExecutor },
        { provide: PlanetTalkVoucherExecutor, useValue: planetTalkVoucherExecutor },
        { provide: CustomerEmailService, useValue: customerEmail },
        { provide: AlertService, useValue: alert },
        { provide: GaMeasurementProtocolService, useValue: ga },
        { provide: CurrencyService, useValue: currency },
      ],
    }).compile()

    service = moduleRef.get(FulfillmentService)
  })

  it('PENDING claim → fulfilled (fulfils a PENDING order once)', async () => {
    txMock.$queryRaw.mockResolvedValue([{ id: 'fulfillment-1', status: 'PENDING' }])

    const result = await service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)

    expect(result).toEqual({ status: 'fulfilled' })
    expect(executor.execute).toHaveBeenCalledTimes(1)
    expect(executor.execute).toHaveBeenCalledWith(
      expect.objectContaining({ productType: 'topup', operatorId: 1 }),
      PAYMENT_INTENT_ID
    )

    // order guarded-promoted CREATED->PAID before the claim, then FULFILLED after success
    expect(prisma.order.updateMany).toHaveBeenCalledTimes(1)
    expect(prisma.order.updateMany).toHaveBeenCalledWith({
      where: { id: ORDER_ROW_ID, status: 'CREATED' },
      data: { status: 'PAID' },
    })
    expect(prisma.order.update).toHaveBeenCalledTimes(1)
    expect(prisma.order.update).toHaveBeenCalledWith({
      where: { id: ORDER_ROW_ID },
      data: { status: 'FULFILLED' },
    })

    // Phase 1 (claim) runs inside the $transaction, against the tx client only.
    expect(txMock.fulfillment.update).toHaveBeenCalledTimes(1)
    expect(txMock.fulfillment.update).toHaveBeenCalledWith({
      where: { orderId: ORDER_ROW_ID },
      data: { status: 'PROCESSING', processingClaimedAt: expect.any(Date) },
    })

    // Phase 3 (success writes) run outside the transaction, against prisma directly.
    expect(prisma.fulfillment.update).toHaveBeenCalledTimes(1)
    expect(prisma.fulfillment.update).toHaveBeenCalledWith({
      where: { orderId: ORDER_ROW_ID },
      data: {
        status: 'FULFILLED',
        providerTransactionId: '999',
        fulfilledAt: expect.any(Date),
      },
    })

    expect(prisma.providerCallLog.create).toHaveBeenCalledWith({
      data: {
        orderId: ORDER_ROW_ID,
        provider: 'RELOADLY',
        endpoint: '/topups',
        method: 'POST',
        success: true,
        responseStatus: 200,
      },
    })
  })

  describe('gift campaign hook (non-blocking)', () => {
    async function withGiftHook(onOrderFulfilled: jest.Mock) {
      const moduleRef = await Test.createTestingModule({
        providers: [
          FulfillmentService,
          { provide: PrismaService, useValue: prisma },
          { provide: StripeService, useValue: stripe },
          { provide: PricingService, useValue: pricing },
          { provide: SignatureService, useValue: signature },
          { provide: ReloadlyTopupExecutor, useValue: executor },
          { provide: ReloadlyGiftCardExecutor, useValue: giftCardExecutor },
          { provide: ReloadlyPayBillExecutor, useValue: payBillExecutor },
          { provide: PlanetTalkTopupExecutor, useValue: planetTalkTopupExecutor },
          { provide: PlanetTalkPayBillExecutor, useValue: planetTalkPayBillExecutor },
          { provide: PlanetTalkHealthcareExecutor, useValue: planetTalkHealthcareExecutor },
          { provide: PlanetTalkVoucherExecutor, useValue: planetTalkVoucherExecutor },
          { provide: CustomerEmailService, useValue: customerEmail },
          { provide: AlertService, useValue: alert },
          { provide: GaMeasurementProtocolService, useValue: ga },
          { provide: GiftEntitlementService, useValue: { onOrderFulfilled } },
        ],
      }).compile()
      return moduleRef.get(FulfillmentService)
    }

    it('offers the fulfilled order to the campaign', async () => {
      txMock.$queryRaw.mockResolvedValue([{ id: 'fulfillment-1', status: 'PENDING' }])
      const hook = jest.fn().mockResolvedValue({ issued: true })
      const svc = await withGiftHook(hook)
      await expect(svc.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)).resolves.toEqual({ status: 'fulfilled' })
      expect(hook).toHaveBeenCalledWith(ORDER_ROW_ID)
    })

    it('still fulfils when the campaign rejects or throws synchronously', async () => {
      txMock.$queryRaw.mockResolvedValue([{ id: 'fulfillment-1', status: 'PENDING' }])
      const rejecting = await withGiftHook(jest.fn().mockRejectedValue(new Error('campaign down')))
      await expect(rejecting.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)).resolves.toEqual({ status: 'fulfilled' })

      txMock.$queryRaw.mockResolvedValue([{ id: 'fulfillment-1', status: 'PENDING' }])
      const throwing = await withGiftHook(
        jest.fn().mockImplementation(() => {
          throw new Error('sync boom')
        }),
      )
      await expect(throwing.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)).resolves.toEqual({ status: 'fulfilled' })
    })

    it('is not offered an order that failed to fulfil', async () => {
      txMock.$queryRaw.mockResolvedValue([{ id: 'fulfillment-1', status: 'PENDING' }])
      executor.execute.mockRejectedValueOnce(new Error('provider down'))
      const hook = jest.fn()
      const svc = await withGiftHook(hook)
      await expect(svc.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)).rejects.toThrow()
      expect(hook).not.toHaveBeenCalled()
    })
  })

  it('replay (already terminal) → already', async () => {
    txMock.$queryRaw.mockResolvedValue([{ id: 'fulfillment-1', status: 'FULFILLED' }])

    const result = await service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)

    expect(result).toEqual({ status: 'already' })
    expect(executor.execute).not.toHaveBeenCalled()
    expect(txMock.fulfillment.update).not.toHaveBeenCalled()
    expect(prisma.fulfillment.update).not.toHaveBeenCalled()
    expect(prisma.providerCallLog.create).not.toHaveBeenCalled()
  })

  it('replay on an already-FULFILLED order does NOT downgrade order.status back to PAID', async () => {
    // Regression test for the live E2E bug: a Stripe webhook replayed against an order
    // whose fulfillment row is already FULFILLED must never re-write order.status to
    // PAID. The claim's $queryRaw sees the terminal FULFILLED row and returns 'already'
    // before the executor (or any fulfillment write) ever runs.
    txMock.$queryRaw.mockResolvedValue([{ id: 'fulfillment-1', status: 'FULFILLED' }])

    const result = await service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)

    // (a) returns 'already'
    expect(result).toEqual({ status: 'already' })
    // (b) executor NOT called
    expect(executor.execute).not.toHaveBeenCalled()

    // (c) the PAID transition was issued via a guarded updateMany whose where clause
    // includes status: 'CREATED' — so it can only ever promote a fresh order, never
    // touch a row that is already FULFILLED.
    expect(prisma.order.updateMany).toHaveBeenCalledTimes(1)
    expect(prisma.order.updateMany).toHaveBeenCalledWith({
      where: { id: ORDER_ROW_ID, status: 'CREATED' },
      data: { status: 'PAID' },
    })

    // (d) no order.update/updateMany call anywhere sets status: 'PAID' without the
    // status: 'CREATED' guard — i.e. every PAID-setting call is guarded, so a
    // FULFILLED order is never downgraded.
    const allOrderCalls = [...prisma.order.update.mock.calls, ...prisma.order.updateMany.mock.calls]
    for (const call of allOrderCalls) {
      if (call[0]?.data?.status === 'PAID') {
        expect(call[0]?.where?.status).toBe('CREATED')
      }
    }
    // order.update (the unconditional variant) must never be called at all in this
    // replay path — the order row is left completely untouched.
    expect(prisma.order.update).not.toHaveBeenCalled()
  })

  it('PROCESSING (in-flight elsewhere) → already', async () => {
    txMock.$queryRaw.mockResolvedValue([{ id: 'fulfillment-1', status: 'PROCESSING' }])

    const result = await service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)

    expect(result).toEqual({ status: 'already' })
    expect(executor.execute).not.toHaveBeenCalled()
    expect(txMock.fulfillment.update).not.toHaveBeenCalled()
    expect(prisma.fulfillment.update).not.toHaveBeenCalled()
    expect(prisma.providerCallLog.create).not.toHaveBeenCalled()
  })

  it('FAILED row is re-claimed on Stripe redelivery (recovers a stranded PAID order)', async () => {
    // A previous attempt hit a retryable executor failure and left the row FAILED; the
    // webhook returned 5xx so Stripe redelivers. Redelivery must re-claim FAILED (not
    // just PENDING) or the PAID order would be stranded forever.
    txMock.$queryRaw.mockResolvedValue([{ id: 'fulfillment-1', status: 'FAILED' }])

    const result = await service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)

    expect(result).toEqual({ status: 'fulfilled' })
    expect(txMock.fulfillment.update).toHaveBeenCalledTimes(1)
    expect(txMock.fulfillment.update).toHaveBeenCalledWith({
      where: { orderId: ORDER_ROW_ID },
      data: { status: 'PROCESSING', processingClaimedAt: expect.any(Date) },
    })
    expect(executor.execute).toHaveBeenCalledTimes(1)
    expect(prisma.fulfillment.update).toHaveBeenCalledWith({
      where: { orderId: ORDER_ROW_ID },
      data: {
        status: 'FULFILLED',
        providerTransactionId: '999',
        fulfilledAt: expect.any(Date),
      },
    })
  })

  it('no-ops when no fulfillment row exists for the order', async () => {
    txMock.$queryRaw.mockResolvedValue([])

    const result = await service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)

    expect(result).toEqual({ status: 'already' })
    expect(executor.execute).not.toHaveBeenCalled()
  })

  it('throws 404 when no order exists for the paymentIntentId', async () => {
    prisma.order.findUnique.mockResolvedValue(null)

    await expect(service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)).rejects.toMatchObject({
      statusCode: 404,
    })
    expect(stripe.client.paymentIntents.retrieve).not.toHaveBeenCalled()
  })

  it('throws 402 when the payment intent has not succeeded', async () => {
    stripe.client.paymentIntents.retrieve.mockResolvedValue(buildPi({ status: 'requires_action' }))

    await expect(service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)).rejects.toMatchObject({
      statusCode: 402,
      message: 'Payment has not succeeded',
    })
    expect(executor.execute).not.toHaveBeenCalled()
  })

  it('throws 402 when amount_received < authoritative', async () => {
    // authoritative price is £13.00 => expected 1300 minor units; amount_received is only 1000
    stripe.client.paymentIntents.retrieve.mockResolvedValue(buildPi({ amount_received: 1000 }))

    await expect(service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)).rejects.toMatchObject({
      statusCode: 402,
      message: 'Amount paid does not cover this order',
    })
    expect(executor.execute).not.toHaveBeenCalled()
    expect(prisma.$transaction).not.toHaveBeenCalled()
  })

  describe('exchange rates on the payment check', () => {
    const live = { id: 'snap-today', perUsd: { ...STATIC_SNAPSHOT.perUsd, GBP: 0.7 }, fetchedAt: 2, source: 'live' as const }
    const atCheckout = { id: 'snap-checkout', perUsd: { ...STATIC_SNAPSHOT.perUsd, GBP: 0.75 }, fetchedAt: 1, source: 'live' as const }
    let seen: string | null | undefined
    beforeEach(() => {
      setLiveSnapshot(live)
      seen = undefined
      pricing.priceOrder.mockImplementation(async () => {
        seen = activeSnapshot().id
        return 13
      })
    })
    afterEach(() => setLiveSnapshot(null))

    it('re-prices at the snapshot the intent was priced at, not today\'s', async () => {
      currency.snapshotById.mockResolvedValue(atCheckout)
      stripe.client.paymentIntents.retrieve.mockResolvedValue(
        buildPi({ metadata: { ...buildFulfillmentMetadata(fulfillmentOrder), fxRatesId: 'snap-checkout' } }),
      )
      await service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID).catch(() => undefined)
      expect(currency.snapshotById).toHaveBeenCalledWith('snap-checkout')
      expect(seen).toBe('snap-checkout')
    })

    it('re-prices an intent from before live rates with the fixed table', async () => {
      await service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID).catch(() => undefined)
      expect(seen).toBeNull()
      expect(currency.snapshotById).not.toHaveBeenCalled()
    })

    it("falls back to today's rates when the snapshot is gone", async () => {
      stripe.client.paymentIntents.retrieve.mockResolvedValue(
        buildPi({ metadata: { ...buildFulfillmentMetadata(fulfillmentOrder), fxRatesId: 'snap-pruned' } }),
      )
      await service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID).catch(() => undefined)
      expect(seen).toBe('snap-today')
    })
  })

  it('propagates a PricingError statusCode via FulfillmentError', async () => {
    const { PricingError } = await import('./pricing.service')
    pricing.priceOrder.mockRejectedValue(new PricingError('Operator is not available for this country', 400))

    await expect(service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)).rejects.toMatchObject({
      statusCode: 400,
      message: 'Operator is not available for this country',
    })
  })

  it('wraps a non-pricing error from priceOrder as a retryable 502', async () => {
    pricing.priceOrder.mockRejectedValue(new Error('network blip'))

    await expect(service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)).rejects.toMatchObject({
      statusCode: 502,
      retryable: true,
    })
  })

  it('rejects with 403 when a present binding signature does not verify', async () => {
    signature.hasSecret.mockReturnValue(true)
    signature.verify.mockReturnValue(false)
    stripe.client.paymentIntents.retrieve.mockResolvedValue(
      buildPi({ metadata: { ...buildFulfillmentMetadata(fulfillmentOrder), [FULFILLMENT_SIG_META]: 'bad-sig' } })
    )

    await expect(service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)).rejects.toMatchObject({
      statusCode: 403,
      message: 'This payment was not initiated through our checkout',
    })
    expect(executor.execute).not.toHaveBeenCalled()
  })

  it('allows a missing signature when a secret is configured (pre-migration intent)', async () => {
    signature.hasSecret.mockReturnValue(true)
    txMock.$queryRaw.mockResolvedValue([{ id: 'fulfillment-1', status: 'PENDING' }])

    const result = await service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)

    expect(result).toEqual({ status: 'fulfilled' })
    expect(signature.verify).not.toHaveBeenCalled()
  })

  it('rejects unsupported product types with a 501 before touching the transaction', async () => {
    const { PricingError } = await import('./pricing.service')
    stripe.client.paymentIntents.retrieve.mockResolvedValue(
      buildPi({
        metadata: buildFulfillmentMetadata({
          productType: 'utility',
          countryCode: 'GB',
          billerId: 7,
          accountNumber: '12345',
          providerAmount: 10,
          providerCurrency: 'GBP',
        } as any),
      })
    )
    pricing.priceOrder.mockRejectedValue(new PricingError('Not implemented in SP-2 slice', 501))

    await expect(service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)).rejects.toMatchObject({
      statusCode: 501,
    })
    expect(prisma.$transaction).not.toHaveBeenCalled()
  })

  describe('gift vouchers (we deliver them; buhibab emails no one)', () => {
    beforeEach(() => {
      stripe.client.paymentIntents.retrieve.mockResolvedValue(
        buildPi({ metadata: buildFulfillmentMetadata(voucherFulfillmentOrder) })
      )
      txMock.$queryRaw.mockResolvedValue([{ id: 'fulfillment-1', status: 'PENDING' }])
      planetTalkVoucherExecutor.execute.mockResolvedValue({
        transaction: {
          transactionId: '77',
          referenceId: '6ad9f7f319eb7',
          status: 'SUCCESSFUL',
          meta: { deliveredTo: 'friend@example.com', providerStatus: 'completed' },
          timestamp: new Date().toISOString(),
          provider: 'planettalk',
        },
        giftCard: { cardCode: ISSUED_VOUCHER.code, cardPin: ISSUED_VOUCHER.pin },
        vouchers: [ISSUED_VOUCHER],
      })
    })

    it('emails the voucher to the recipient and stores it on the fulfilment', async () => {
      const result = await service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)

      expect(result).toEqual({ status: 'fulfilled' })
      expect(customerEmail.sendVoucherDelivery).toHaveBeenCalledWith({
        to: 'friend@example.com',
        productName: 'Market Square gift voucher',
        vouchers: [ISSUED_VOUCHER],
        faceValue: 10000,
        reference: '6ad9f7f319eb7',
      })
      expect(prisma.fulfillment.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            status: 'FULFILLED',
            meta: expect.objectContaining({ cardCode: ISSUED_VOUCHER.code, cardPin: '7545', vouchers: [ISSUED_VOUCHER] }),
          }),
        })
      )
      expect(alert.notify).not.toHaveBeenCalled()
    })

    it('sends it to the buyer when there is no separate recipient', async () => {
      stripe.client.paymentIntents.retrieve.mockResolvedValue(
        buildPi({ metadata: buildFulfillmentMetadata({ ...voucherFulfillmentOrder, recipientEmail: undefined }) })
      )
      await service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)
      expect(customerEmail.sendVoucherDelivery).toHaveBeenCalledWith(expect.objectContaining({ to: 'buyer@example.com' }))
    })

    it('pages ops when the delivery email fails, without the code in the alert', async () => {
      customerEmail.sendVoucherDelivery.mockResolvedValue(false)

      const result = await service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)

      expect(result).toEqual({ status: 'fulfilled' })
      expect(alert.notify).toHaveBeenCalledWith(expect.stringContaining(ORDER_ROW_ID), 'critical')
      expect(alert.notify.mock.calls[0][0]).not.toContain(ISSUED_VOUCHER.code)
    })

    it('records the card and buyer, and refuses before buying when they are over the daily cap', async () => {
      stripe.client.paymentIntents.retrieve.mockResolvedValue(
        buildPi({ latest_charge: 'ch_1', metadata: buildFulfillmentMetadata(voucherFulfillmentOrder) })
      )
      prisma.order.aggregate.mockResolvedValue({ _sum: { providerAmount: 95_000 } })

      await expect(service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)).rejects.toMatchObject({ statusCode: 422 })

      expect(stripe.client.charges.retrieve).toHaveBeenCalledWith('ch_1')
      expect(prisma.order.update).toHaveBeenCalledWith({
        where: { id: ORDER_ROW_ID },
        data: { buyerEmail: 'buyer@example.com', cardFingerprint: 'fp_card_1' },
      })
      expect(prisma.order.aggregate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            OR: [{ buyerEmail: 'buyer@example.com' }, { cardFingerprint: 'fp_card_1' }],
            NOT: { paymentIntentId: PAYMENT_INTENT_ID },
          }),
        })
      )
      expect(planetTalkVoucherExecutor.execute).not.toHaveBeenCalled()
      expect(alert.notify).toHaveBeenCalledWith(expect.stringContaining('daily limit'), 'warning')
    })

    it('still checks the email cap when the card cannot be looked up', async () => {
      stripe.client.paymentIntents.retrieve.mockResolvedValue(
        buildPi({ latest_charge: 'ch_1', metadata: buildFulfillmentMetadata(voucherFulfillmentOrder) })
      )
      stripe.client.charges.retrieve.mockRejectedValue(new Error('stripe down'))

      await expect(service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)).resolves.toEqual({ status: 'fulfilled' })
      expect(prisma.order.aggregate).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ OR: [{ buyerEmail: 'buyer@example.com' }] }) })
      )
    })

    it('uses up every attempt when the voucher could not be delivered, so it is never bought twice', async () => {
      planetTalkVoucherExecutor.execute.mockRejectedValue(
        Object.assign(new Error('The gift voucher was completed without a voucher code'), {
          retryable: false,
          statusCode: 502,
          exhaustAttempts: true,
        })
      )

      await expect(service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)).rejects.toBeDefined()

      expect(prisma.fulfillment.update).toHaveBeenCalledWith({
        where: { orderId: ORDER_ROW_ID },
        data: expect.objectContaining({ status: 'FAILED', attempts: MAX_ATTEMPTS }),
      })
      expect(customerEmail.sendVoucherDelivery).not.toHaveBeenCalled()
      expect(customerEmail.sendPurchaseConfirmation).not.toHaveBeenCalled()
    })

    it('pages ops when buhibab refuses for lack of wallet funds', async () => {
      planetTalkVoucherExecutor.execute.mockRejectedValue(
        Object.assign(new Error('Insufficient wallet balance'), { retryable: false, statusCode: 400 })
      )

      await expect(service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)).rejects.toBeDefined()

      expect(alert.notify).toHaveBeenCalledWith(expect.stringContaining('Top up the buhibab wallet'), 'critical')
    })

    it('does not page ops about the wallet for other refusals', async () => {
      planetTalkVoucherExecutor.execute.mockRejectedValue(
        Object.assign(new Error('Invalid amount'), { retryable: false, statusCode: 400 })
      )

      await expect(service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)).rejects.toBeDefined()

      expect(alert.notify).not.toHaveBeenCalledWith(expect.stringContaining('wallet'), 'critical')
    })
  })

  it('giftcard: PENDING claim -> fulfilled, dispatches to the gift-card executor and persists the card code in Fulfillment.meta', async () => {
    stripe.client.paymentIntents.retrieve.mockResolvedValue(
      buildPi({ metadata: buildFulfillmentMetadata(giftCardFulfillmentOrder) })
    )
    txMock.$queryRaw.mockResolvedValue([{ id: 'fulfillment-1', status: 'PENDING' }])

    const result = await service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)

    expect(result).toEqual({ status: 'fulfilled' })
    expect(giftCardExecutor.execute).toHaveBeenCalledTimes(1)
    expect(giftCardExecutor.execute).toHaveBeenCalledWith(
      expect.objectContaining({ productType: 'giftcard', productId: 42 }),
      PAYMENT_INTENT_ID
    )
    expect(executor.execute).not.toHaveBeenCalled()

    // The delivered card code (+ pin) is persisted into Fulfillment.meta alongside the
    // usual FULFILLED status + providerTransactionId.
    expect(prisma.fulfillment.update).toHaveBeenCalledWith({
      where: { orderId: ORDER_ROW_ID },
      data: {
        status: 'FULFILLED',
        providerTransactionId: '888',
        fulfilledAt: expect.any(Date),
        meta: { cardCode: 'CARD-CODE-123', cardPin: '9999' },
      },
    })
    expect(prisma.order.update).toHaveBeenCalledWith({
      where: { id: ORDER_ROW_ID },
      data: { status: 'FULFILLED' },
    })
    expect(prisma.providerCallLog.create).toHaveBeenCalledWith({
      data: {
        orderId: ORDER_ROW_ID,
        provider: 'RELOADLY',
        endpoint: '/orders',
        method: 'POST',
        success: true,
        responseStatus: 200,
      },
    })
  })

  it('giftcard: executor failure is recorded (FAILED + failure ProviderCallLog) without writing any Fulfillment.meta', async () => {
    stripe.client.paymentIntents.retrieve.mockResolvedValue(
      buildPi({ metadata: buildFulfillmentMetadata(giftCardFulfillmentOrder) })
    )
    txMock.$queryRaw.mockResolvedValue([{ id: 'fulfillment-1', status: 'PENDING' }])
    const providerError = Object.assign(new Error('Gift card product unavailable'), {
      retryable: true,
      statusCode: 503,
    })
    giftCardExecutor.execute.mockRejectedValue(providerError)

    await expect(service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)).rejects.toMatchObject({
      statusCode: 503,
      retryable: true,
    })

    expect(prisma.fulfillment.update).toHaveBeenCalledWith({
      where: { orderId: ORDER_ROW_ID },
      data: {
        status: 'FAILED',
        lastError: 'Gift card product unavailable',
        attempts: { increment: 1 },
      },
    })
    expect(prisma.providerCallLog.create).toHaveBeenCalledWith({
      data: {
        orderId: ORDER_ROW_ID,
        provider: 'RELOADLY',
        endpoint: '/orders',
        method: 'POST',
        success: false,
        error: 'Gift card product unavailable',
        responseStatus: 503,
      },
    })
  })

  it('utility: PENDING claim -> fulfilled, dispatches to the pay-bill executor and persists returned meta (e.g. electricity token/units)', async () => {
    stripe.client.paymentIntents.retrieve.mockResolvedValue(
      buildPi({ metadata: buildFulfillmentMetadata(utilityFulfillmentOrder) })
    )
    txMock.$queryRaw.mockResolvedValue([{ id: 'fulfillment-1', status: 'PENDING' }])
    payBillExecutor.execute.mockResolvedValue({
      transactionId: 777,
      billerId: 7,
      status: 'SUCCESSFUL',
      meta: { token: '1234-5678-9012-3456', units: '45.2kWh' },
      timestamp: new Date().toISOString(),
      provider: 'reloadly',
    })

    const result = await service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)

    expect(result).toEqual({ status: 'fulfilled' })
    expect(payBillExecutor.execute).toHaveBeenCalledTimes(1)
    expect(payBillExecutor.execute).toHaveBeenCalledWith(
      expect.objectContaining({ productType: 'utility', billerId: 7 }),
      PAYMENT_INTENT_ID
    )
    expect(executor.execute).not.toHaveBeenCalled()
    expect(giftCardExecutor.execute).not.toHaveBeenCalled()

    // The provider-returned meta (electricity token/units) is persisted into
    // Fulfillment.meta alongside the usual FULFILLED status + providerTransactionId.
    expect(prisma.fulfillment.update).toHaveBeenCalledWith({
      where: { orderId: ORDER_ROW_ID },
      data: {
        status: 'FULFILLED',
        providerTransactionId: '777',
        fulfilledAt: expect.any(Date),
        meta: { token: '1234-5678-9012-3456', units: '45.2kWh' },
      },
    })
    expect(prisma.order.update).toHaveBeenCalledWith({
      where: { id: ORDER_ROW_ID },
      data: { status: 'FULFILLED' },
    })
    expect(prisma.providerCallLog.create).toHaveBeenCalledWith({
      data: {
        orderId: ORDER_ROW_ID,
        provider: 'RELOADLY',
        endpoint: '/pay',
        method: 'POST',
        success: true,
        responseStatus: 200,
      },
    })
  })

  it('utility: no meta on the transaction -> Fulfillment.update is called without a meta field', async () => {
    stripe.client.paymentIntents.retrieve.mockResolvedValue(
      buildPi({ metadata: buildFulfillmentMetadata(utilityFulfillmentOrder) })
    )
    txMock.$queryRaw.mockResolvedValue([{ id: 'fulfillment-1', status: 'PENDING' }])
    // payBillExecutor default mock resolves a transaction with no `meta` key.

    const result = await service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)

    expect(result).toEqual({ status: 'fulfilled' })
    expect(prisma.fulfillment.update).toHaveBeenCalledWith({
      where: { orderId: ORDER_ROW_ID },
      data: {
        status: 'FULFILLED',
        providerTransactionId: '777',
        fulfilledAt: expect.any(Date),
      },
    })
  })

  it('utility: executor failure is recorded (FAILED + failure ProviderCallLog against the /pay endpoint)', async () => {
    stripe.client.paymentIntents.retrieve.mockResolvedValue(
      buildPi({ metadata: buildFulfillmentMetadata(utilityFulfillmentOrder) })
    )
    txMock.$queryRaw.mockResolvedValue([{ id: 'fulfillment-1', status: 'PENDING' }])
    const providerError = Object.assign(new Error('Biller is not available'), {
      retryable: false,
      statusCode: 400,
    })
    payBillExecutor.execute.mockRejectedValue(providerError)

    await expect(service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)).rejects.toMatchObject({
      statusCode: 400,
      retryable: false,
    })

    expect(prisma.fulfillment.update).toHaveBeenCalledWith({
      where: { orderId: ORDER_ROW_ID },
      data: {
        status: 'FAILED',
        lastError: 'Biller is not available',
        attempts: { increment: 1 },
      },
    })
    expect(prisma.providerCallLog.create).toHaveBeenCalledWith({
      data: {
        orderId: ORDER_ROW_ID,
        provider: 'RELOADLY',
        endpoint: '/pay',
        method: 'POST',
        success: false,
        error: 'Biller is not available',
        responseStatus: 400,
      },
    })
  })

  describe('PlanetTalk dispatch (provider === planettalk)', () => {
    let originalEnv: string | undefined

    beforeEach(() => {
      originalEnv = process.env.TOPUP_PROVIDER_NG
      process.env.TOPUP_PROVIDER_NG = 'planettalk'
    })

    afterEach(() => {
      process.env.TOPUP_PROVIDER_NG = originalEnv
    })

    it('topup: PENDING claim -> fulfilled, dispatches to the PlanetTalk topup executor (not Reloadly) and persists returned meta', async () => {
      stripe.client.paymentIntents.retrieve.mockResolvedValue(
        buildPi({ metadata: buildFulfillmentMetadata(ngTopupFulfillmentOrder) })
      )
      txMock.$queryRaw.mockResolvedValue([{ id: 'fulfillment-1', status: 'PENDING' }])
      planetTalkTopupExecutor.execute.mockResolvedValue({
        transactionId: 555,
        status: 'SUCCESSFUL',
        deliveryStatus: 'DELIVERED',
        meta: { token: 'ABC', units: '12.3' },
        timestamp: new Date().toISOString(),
        provider: 'planettalk',
      })

      const result = await service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)

      expect(result).toEqual({ status: 'fulfilled' })
      expect(planetTalkTopupExecutor.execute).toHaveBeenCalledTimes(1)
      expect(planetTalkTopupExecutor.execute).toHaveBeenCalledWith(
        expect.objectContaining({ productType: 'topup', operatorId: 100, countryCode: 'NG' }),
        PAYMENT_INTENT_ID,
        ORDER_ROW_ID,
      )
      // Neither the Reloadly topup executor nor the Reloadly/PlanetTalk pay-bill
      // executors are invoked for a PlanetTalk topup order.
      expect(executor.execute).not.toHaveBeenCalled()
      expect(payBillExecutor.execute).not.toHaveBeenCalled()
      expect(planetTalkPayBillExecutor.execute).not.toHaveBeenCalled()

      // The provider-returned meta must be persisted for topup/data too, not just
      // utility — a PlanetTalk topup executor can return generic meta (e.g. an
      // electricity token/units captured via the topup path) and it must not be
      // silently dropped.
      expect(prisma.fulfillment.update).toHaveBeenCalledWith({
        where: { orderId: ORDER_ROW_ID },
        data: {
          status: 'FULFILLED',
          providerTransactionId: '555',
          fulfilledAt: expect.any(Date),
          meta: { token: 'ABC', units: '12.3' },
        },
      })
      // ProviderCallLog is tagged PLANETTALK (not RELOADLY) for this dispatch.
      expect(prisma.providerCallLog.create).toHaveBeenCalledWith({
        data: {
          orderId: ORDER_ROW_ID,
          provider: 'PLANETTALK',
          endpoint: '/products/purchase',
          method: 'POST',
          success: true,
          responseStatus: 200,
        },
      })
    })

    it('utility: PENDING claim -> fulfilled, dispatches to the PlanetTalk pay-bill executor (not Reloadly) and persists returned meta (e.g. electricity token/units)', async () => {
      stripe.client.paymentIntents.retrieve.mockResolvedValue(
        buildPi({ metadata: buildFulfillmentMetadata(ngUtilityFulfillmentOrder) })
      )
      txMock.$queryRaw.mockResolvedValue([{ id: 'fulfillment-1', status: 'PENDING' }])
      planetTalkPayBillExecutor.execute.mockResolvedValue({
        transactionId: 666,
        billerId: 42,
        status: 'SUCCESSFUL',
        meta: { token: '1234-5678-9012-3456', units: '45.2kWh' },
        timestamp: new Date().toISOString(),
        provider: 'planettalk',
      })

      const result = await service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)

      expect(result).toEqual({ status: 'fulfilled' })
      expect(planetTalkPayBillExecutor.execute).toHaveBeenCalledTimes(1)
      expect(planetTalkPayBillExecutor.execute).toHaveBeenCalledWith(
        expect.objectContaining({ productType: 'utility', billerId: 42, countryCode: 'NG' }),
        PAYMENT_INTENT_ID,
        ORDER_ROW_ID,
      )
      expect(payBillExecutor.execute).not.toHaveBeenCalled()
      expect(planetTalkTopupExecutor.execute).not.toHaveBeenCalled()

      expect(prisma.fulfillment.update).toHaveBeenCalledWith({
        where: { orderId: ORDER_ROW_ID },
        data: {
          status: 'FULFILLED',
          providerTransactionId: '666',
          fulfilledAt: expect.any(Date),
          meta: { token: '1234-5678-9012-3456', units: '45.2kWh' },
        },
      })
      expect(prisma.providerCallLog.create).toHaveBeenCalledWith({
        data: {
          orderId: ORDER_ROW_ID,
          provider: 'PLANETTALK',
          endpoint: '/products/purchase',
          method: 'POST',
          success: true,
          responseStatus: 200,
        },
      })
    })

    it('topup: PlanetTalk executor failure is recorded with provider PLANETTALK in the failure ProviderCallLog', async () => {
      stripe.client.paymentIntents.retrieve.mockResolvedValue(
        buildPi({ metadata: buildFulfillmentMetadata(ngTopupFulfillmentOrder) })
      )
      txMock.$queryRaw.mockResolvedValue([{ id: 'fulfillment-1', status: 'PENDING' }])
      const providerError = Object.assign(new Error('No matching Planet Talk product found for this operator and amount'), {
        retryable: false,
        statusCode: 400,
      })
      planetTalkTopupExecutor.execute.mockRejectedValue(providerError)

      await expect(service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)).rejects.toMatchObject({
        statusCode: 400,
        retryable: false,
      })

      expect(prisma.providerCallLog.create).toHaveBeenCalledWith({
        data: {
          orderId: ORDER_ROW_ID,
          provider: 'PLANETTALK',
          endpoint: '/products/purchase',
          method: 'POST',
          success: false,
          error: 'No matching Planet Talk product found for this operator and amount',
          responseStatus: 400,
        },
      })
    })
  })

  it('executor throws retryable error: Fulfillment FAILED + failure ProviderCallLog + rethrown as retryable FulfillmentError', async () => {
    txMock.$queryRaw.mockResolvedValue([{ id: 'fulfillment-1', status: 'PENDING' }])
    const providerError = Object.assign(new Error('Operator currently unavailable'), {
      retryable: true,
      statusCode: 503,
    })
    executor.execute.mockRejectedValue(providerError)

    const thrown = await service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID).catch((e: unknown) => e)
    expect(thrown).toBeInstanceOf(FulfillmentError)
    expect(thrown).toMatchObject({
      statusCode: 503,
      retryable: true,
      message: 'Operator currently unavailable',
    })

    // Failure telemetry is written via `prisma.*` directly (not inside the doomed
    // claim transaction), so it persists even though the executor call failed.
    expect(prisma.fulfillment.update).toHaveBeenCalledWith({
      where: { orderId: ORDER_ROW_ID },
      data: {
        status: 'FAILED',
        lastError: 'Operator currently unavailable',
        attempts: { increment: 1 },
      },
    })

    expect(prisma.providerCallLog.create).toHaveBeenCalledWith({
      data: {
        orderId: ORDER_ROW_ID,
        provider: 'RELOADLY',
        endpoint: '/topups',
        method: 'POST',
        success: false,
        error: 'Operator currently unavailable',
        responseStatus: 503,
      },
    })

    // Order itself stays PAID — never marked FULFILLED on a failed attempt.
    expect(prisma.order.updateMany).toHaveBeenCalledTimes(1)
    expect(prisma.order.updateMany).toHaveBeenCalledWith({
      where: { id: ORDER_ROW_ID, status: 'CREATED' },
      data: { status: 'PAID' },
    })
    expect(prisma.order.update).not.toHaveBeenCalled()
  })

  it('executor throws a non-retryable error: rethrown FulfillmentError has retryable=false/undefined', async () => {
    txMock.$queryRaw.mockResolvedValue([{ id: 'fulfillment-1', status: 'PENDING' }])
    executor.execute.mockRejectedValue(new Error('Requested amount is not offered by this operator'))

    await expect(service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)).rejects.toMatchObject({
      statusCode: 500,
      retryable: false,
    })
  })

  it('success-write fails after successful execute → does NOT revert to PENDING', async () => {
    txMock.$queryRaw.mockResolvedValue([{ id: 'fulfillment-1', status: 'PENDING' }])
    const writeError = new Error('connection reset while writing FULFILLED')
    prisma.fulfillment.update.mockRejectedValue(writeError)

    const thrown = await service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID).catch((e: unknown) => e)

    // The executor already succeeded and moved real value — the write failure must
    // propagate as-is (not be swallowed, and not be re-wrapped into a retry signal
    // that would cause a re-execution of the executor).
    expect(thrown).toBe(writeError)
    expect(executor.execute).toHaveBeenCalledTimes(1)

    // The one and only claim-transaction write set the row to PROCESSING. Assert
    // no call anywhere (claim tx or direct prisma) ever set status back to PENDING.
    expect(txMock.fulfillment.update).toHaveBeenCalledTimes(1)
    expect(txMock.fulfillment.update).toHaveBeenCalledWith({
      where: { orderId: ORDER_ROW_ID },
      data: { status: 'PROCESSING', processingClaimedAt: expect.any(Date) },
    })
    for (const call of txMock.fulfillment.update.mock.calls) {
      expect(call[0].data.status).not.toBe('PENDING')
    }
    for (const call of prisma.fulfillment.update.mock.calls) {
      expect(call[0].data.status).not.toBe('PENDING')
    }

    // Order was never advanced to FULFILLED (the attempted write threw before that ran).
    expect(prisma.order.updateMany).toHaveBeenCalledTimes(1)
    expect(prisma.order.updateMany).toHaveBeenCalledWith({
      where: { id: ORDER_ROW_ID, status: 'CREATED' },
      data: { status: 'PAID' },
    })
    expect(prisma.order.update).not.toHaveBeenCalled()
    expect(prisma.providerCallLog.create).not.toHaveBeenCalled()
  })

  describe('customer purchase-confirmation email (PlanetTalk-branded, sent on success)', () => {
    it('is sent with the buyer email + reference on a successful fulfil', async () => {
      txMock.$queryRaw.mockResolvedValue([{ id: 'fulfillment-1', status: 'PENDING' }])

      const result = await service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)

      expect(result).toEqual({ status: 'fulfilled' })
      expect(customerEmail.sendPurchaseConfirmation).toHaveBeenCalledTimes(1)
      expect(customerEmail.sendPurchaseConfirmation).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'buyer@example.com',
          reference: '999', // no txn.referenceId on this order -> String(txn.transactionId)
          currency: 'GBP',
        })
      )
    })

    it('shows the held amount on a manual-capture intent, which is captured only after the email', async () => {
      stripe.client.paymentIntents.retrieve.mockResolvedValue(
        buildPi({ status: 'requires_capture', amount_received: 0, amount_capturable: 1300 })
      )
      txMock.$queryRaw.mockResolvedValue([{ id: 'fulfillment-1', status: 'PENDING' }])

      await service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)

      expect(customerEmail.sendPurchaseConfirmation).toHaveBeenCalledWith(
        expect.objectContaining({ amount: 13, currency: 'GBP' })
      )
    })

    it('quotes the provider referenceId, not the internal transactionId, when one is returned', async () => {
      // buhibab returns both: `data.id` (an internal row counter, e.g. 16) and
      // `data.reference` (the traceable reference its own support quotes). The customer
      // is told to quote this to care@planettalk.com, so it must be the latter.
      stripe.client.paymentIntents.retrieve.mockResolvedValue(
        buildPi({ metadata: buildFulfillmentMetadata({ ...utilityFulfillmentOrder, email: 'buyer@example.com' }) })
      )
      txMock.$queryRaw.mockResolvedValue([{ id: 'fulfillment-1', status: 'PENDING' }])
      payBillExecutor.execute.mockResolvedValue({
        transactionId: 16,
        referenceId: '6a7b41b833492',
        billerId: 7,
        status: 'SUCCESSFUL',
        meta: { token: '0739-1161-0828-7112-3363', units: '105.50000' },
        timestamp: new Date().toISOString(),
        provider: 'reloadly',
      })

      const result = await service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)

      expect(result).toEqual({ status: 'fulfilled' })
      expect(customerEmail.sendPurchaseConfirmation).toHaveBeenCalledWith(
        expect.objectContaining({ reference: '6a7b41b833492' })
      )
    })

    it('includes the electricity token/units from the executor meta when present', async () => {
      stripe.client.paymentIntents.retrieve.mockResolvedValue(
        buildPi({ metadata: buildFulfillmentMetadata(utilityFulfillmentOrder) })
      )
      txMock.$queryRaw.mockResolvedValue([{ id: 'fulfillment-1', status: 'PENDING' }])
      payBillExecutor.execute.mockResolvedValue({
        transactionId: 777,
        billerId: 7,
        status: 'SUCCESSFUL',
        meta: { token: '1234-5678-9012-3456', units: '45.2kWh' },
        timestamp: new Date().toISOString(),
        provider: 'reloadly',
      })

      // utilityFulfillmentOrder carries no `email`; buildPi's default currency/amount
      // don't matter here since this test only asserts the token/units pass-through.
      const result = await service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)

      expect(result).toEqual({ status: 'fulfilled' })
      // No buyer email on this order → the confirmation must not be attempted at all.
      expect(customerEmail.sendPurchaseConfirmation).not.toHaveBeenCalled()
    })

    it('is sent with the electricity token/units when the order also carries a buyer email', async () => {
      const orderWithEmail = { ...utilityFulfillmentOrder, email: 'buyer@example.com' }
      stripe.client.paymentIntents.retrieve.mockResolvedValue(
        buildPi({ metadata: buildFulfillmentMetadata(orderWithEmail) })
      )
      txMock.$queryRaw.mockResolvedValue([{ id: 'fulfillment-1', status: 'PENDING' }])
      payBillExecutor.execute.mockResolvedValue({
        transactionId: 777,
        billerId: 7,
        status: 'SUCCESSFUL',
        meta: { token: '1234-5678-9012-3456', units: '45.2kWh' },
        timestamp: new Date().toISOString(),
        provider: 'reloadly',
      })

      const result = await service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)

      expect(result).toEqual({ status: 'fulfilled' })
      expect(customerEmail.sendPurchaseConfirmation).toHaveBeenCalledTimes(1)
      expect(customerEmail.sendPurchaseConfirmation).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'buyer@example.com',
          reference: '777',
          token: '1234-5678-9012-3456',
          units: '45.2kWh',
        })
      )
    })

    it('gift card: falls back to recipientEmail when order.email is absent', async () => {
      const giftCardWithRecipientEmail = { ...giftCardFulfillmentOrder, recipientEmail: 'recipient@example.com' }
      stripe.client.paymentIntents.retrieve.mockResolvedValue(
        buildPi({ metadata: buildFulfillmentMetadata(giftCardWithRecipientEmail) })
      )
      txMock.$queryRaw.mockResolvedValue([{ id: 'fulfillment-1', status: 'PENDING' }])

      const result = await service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)

      expect(result).toEqual({ status: 'fulfilled' })
      expect(customerEmail.sendPurchaseConfirmation).toHaveBeenCalledTimes(1)
      expect(customerEmail.sendPurchaseConfirmation).toHaveBeenCalledWith(
        expect.objectContaining({ to: 'recipient@example.com', reference: '888' })
      )
    })

    it('is skipped entirely when the order carries no buyer/recipient email', async () => {
      stripe.client.paymentIntents.retrieve.mockResolvedValue(
        buildPi({ metadata: buildFulfillmentMetadata(giftCardFulfillmentOrder) })
      )
      txMock.$queryRaw.mockResolvedValue([{ id: 'fulfillment-1', status: 'PENDING' }])

      const result = await service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)

      expect(result).toEqual({ status: 'fulfilled' })
      expect(customerEmail.sendPurchaseConfirmation).not.toHaveBeenCalled()
    })

    it('a rejection from sendPurchaseConfirmation does NOT fail fulfilment — status stays fulfilled', async () => {
      customerEmail.sendPurchaseConfirmation.mockRejectedValue(new Error('mailgun down'))
      txMock.$queryRaw.mockResolvedValue([{ id: 'fulfillment-1', status: 'PENDING' }])

      const result = await service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)

      expect(result).toEqual({ status: 'fulfilled' })
      expect(customerEmail.sendPurchaseConfirmation).toHaveBeenCalledTimes(1)
      // All the real DB writes still happened, unaffected by the email rejection.
      expect(prisma.fulfillment.update).toHaveBeenCalledWith({
        where: { orderId: ORDER_ROW_ID },
        data: {
          status: 'FULFILLED',
          providerTransactionId: '999',
          fulfilledAt: expect.any(Date),
        },
      })
      expect(prisma.order.update).toHaveBeenCalledWith({
        where: { id: ORDER_ROW_ID },
        data: { status: 'FULFILLED' },
      })
    })

    it('a synchronous throw from sendPurchaseConfirmation does NOT fail fulfilment', async () => {
      // Even though CustomerEmailService itself never throws synchronously, this
      // defends the fire-and-forget call site against a caller that somehow does.
      customerEmail.sendPurchaseConfirmation.mockImplementation(() => {
        throw new Error('unexpected sync throw')
      })
      txMock.$queryRaw.mockResolvedValue([{ id: 'fulfillment-1', status: 'PENDING' }])

      const result = await service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)

      expect(result).toEqual({ status: 'fulfilled' })
    })
  })

  // ---------------------------------------------------------------------------
  // Manual capture (auth-then-capture).
  //
  // Under `capture_method: 'manual'` an authorised intent sits at `requires_capture` with
  // the money in `amount_capturable`; `amount_received` stays 0 until we capture. Both the
  // status guard and — critically — the anti-tampering amount check have to understand
  // that, or every order fails. Deleting the amount check to "fix" it would reopen the
  // price-tampering hole it exists to close.
  // ---------------------------------------------------------------------------
  describe('FulfillmentService (manual capture)', () => {
    it('fulfils an authorised-but-uncaptured intent', async () => {
      txMock.$queryRaw.mockResolvedValue([{ id: 'fulfillment-1', status: 'PENDING' }])
      stripe.client.paymentIntents.retrieve.mockResolvedValue(
        buildPi({ status: 'requires_capture', amount_received: 0, amount_capturable: 1300 })
      )
      await expect(service.fulfillByPaymentIntentId('pi_test_123')).resolves.toMatchObject({
        status: 'fulfilled',
      })
    })

    it('still enforces the price control against the HELD amount', async () => {
      // The tampering control must survive the move to holds: £10 held against a £13 order.
      stripe.client.paymentIntents.retrieve.mockResolvedValue(
        buildPi({ status: 'requires_capture', amount_received: 0, amount_capturable: 1000 })
      )
      await expect(service.fulfillByPaymentIntentId('pi_test_123')).rejects.toMatchObject({
        statusCode: 402,
      })
    })

    it('still fulfils an already-captured intent — in-flight automatic-capture orders', async () => {
      txMock.$queryRaw.mockResolvedValue([{ id: 'fulfillment-1', status: 'PENDING' }])
      // Intents minted before this change have capture_method: automatic and land as
      // `succeeded` with amount_received set. They must keep working through the deploy.
      stripe.client.paymentIntents.retrieve.mockResolvedValue(
        buildPi({ status: 'succeeded', amount_received: 1300, amount_capturable: 0 })
      )
      await expect(service.fulfillByPaymentIntentId('pi_test_123')).resolves.toMatchObject({
        status: 'fulfilled',
      })
    })

    it('captures the hold itself, so EVERY caller charges the customer', async () => {
      // Reconciliation calls this directly, bypassing the webhook handler. If capture
      // lived only in the controller, a recovered order would be delivered and never
      // charged — free product.
      txMock.$queryRaw.mockResolvedValue([{ id: 'fulfillment-1', status: 'PENDING' }])
      stripe.client.paymentIntents.retrieve.mockResolvedValue(
        buildPi({ status: 'requires_capture', amount_received: 0, amount_capturable: 1300 })
      )

      await service.fulfillByPaymentIntentId('pi_test_123')

      expect(stripe.client.paymentIntents.capture).toHaveBeenCalledWith('pi_test_123')
    })

    it('does not re-capture an intent that is already captured', async () => {
      txMock.$queryRaw.mockResolvedValue([{ id: 'fulfillment-1', status: 'PENDING' }])
      stripe.client.paymentIntents.retrieve.mockResolvedValue(
        buildPi({ status: 'succeeded', amount_received: 1300, amount_capturable: 0 })
      )

      await service.fulfillByPaymentIntentId('pi_test_123')

      expect(stripe.client.paymentIntents.capture).not.toHaveBeenCalled()
    })

    it('does not capture when fulfilment fails', async () => {
      stripe.client.paymentIntents.retrieve.mockResolvedValue(
        buildPi({ status: 'requires_capture', amount_received: 0, amount_capturable: 1000 })
      )
      await expect(service.fulfillByPaymentIntentId('pi_test_123')).rejects.toBeDefined()
      expect(stripe.client.paymentIntents.capture).not.toHaveBeenCalled()
    })

    it('refuses an intent where no funds are secured at all', async () => {
      stripe.client.paymentIntents.retrieve.mockResolvedValue(
        buildPi({ status: 'requires_payment_method', amount_received: 0, amount_capturable: 0 })
      )
      await expect(service.fulfillByPaymentIntentId('pi_test_123')).rejects.toMatchObject({
        statusCode: 402,
      })
    })
  })

  describe('server-side GA4 purchase reporting', () => {
    beforeEach(() => {
      txMock.$queryRaw.mockResolvedValue([{ id: 'fulfillment-1', status: 'PENDING' }])
    })

    it('reports the purchase exactly once, on the caller that won the CREATED -> PAID transition', async () => {
      prisma.order.findUnique.mockResolvedValue(
        buildOrderRow({ gaClientId: '111.222', gaSessions: { 'G-ABC': '1750000000' } }),
      )

      await service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)

      expect(ga.sendPurchase).toHaveBeenCalledTimes(1)
      expect(ga.sendPurchase).toHaveBeenCalledWith({
        transactionId: ORDER_ROW_ID,
        value: 13,
        currency: 'GBP',
        clientId: '111.222',
        sessions: { 'G-ABC': '1750000000' },
        vertical: 'mobile_topup',
        countryCode: 'GB',
        provider: 'RELOADLY',
        productName: 'MTN Airtime',
      })
    })

    it('does NOT report a purchase when the order was already PAID (webhook replay)', async () => {
      // The guarded updateMany matches 0 rows on a redelivery — that is the dedup.
      prisma.order.updateMany.mockResolvedValue({ count: 0 })

      await service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)

      expect(ga.sendPurchase).not.toHaveBeenCalled()
    })

    it('reports revenue in the charged currency, not the provider currency', async () => {
      prisma.order.findUnique.mockResolvedValue(
        buildOrderRow({ chargeAmount: 21.5, chargeCurrency: 'USD', providerCurrency: 'NGN', providerAmount: 20000 }),
      )

      await service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)

      expect(ga.sendPurchase).toHaveBeenCalledWith(
        expect.objectContaining({ value: 21.5, currency: 'USD' }),
      )
    })

    it('passes a null client id straight through when none was captured', async () => {
      await service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)

      expect(ga.sendPurchase).toHaveBeenCalledWith(
        expect.objectContaining({ clientId: null, sessions: null }),
      )
    })

    it('degrades a malformed gaSessions column to null instead of throwing', async () => {
      prisma.order.findUnique.mockResolvedValue(
        buildOrderRow({ gaSessions: ['not', 'an', 'object'] }),
      )

      const result = await service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)

      expect(result).toEqual({ status: 'fulfilled' })
      expect(ga.sendPurchase).toHaveBeenCalledWith(expect.objectContaining({ sessions: null }))
    })

    it.each([
      ['GIFTCARD', 'gift_card'],
      ['UTILITY', 'utility_bill'],
      ['TOPUP', 'mobile_topup'],
      ['DATA', 'mobile_topup'],
    ])('maps product type %s to vertical %s', async (productType, vertical) => {
      prisma.order.findUnique.mockResolvedValue(buildOrderRow({ productType }))

      await service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)

      expect(ga.sendPurchase).toHaveBeenCalledWith(expect.objectContaining({ vertical }))
    })

    it('a synchronous throw from sendPurchase does NOT fail fulfilment', async () => {
      ga.sendPurchase.mockImplementation(() => {
        throw new Error('unexpected sync throw')
      })

      const result = await service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)

      expect(result).toEqual({ status: 'fulfilled' })
    })
  })

  describe('healthcare (pharmacy) orders', () => {
    beforeEach(() => {
      stripe.client.paymentIntents.retrieve.mockResolvedValue(
        buildPi({ metadata: buildFulfillmentMetadata(healthcareFulfillmentOrder) }),
      )
      prisma.order.findUnique.mockResolvedValue(
        buildOrderRow({ productType: 'HEALTHCARE', provider: 'PLANETTALK', countryCode: 'NG', details: healthcareDetails }),
      )
      planetTalkHealthcareExecutor.execute.mockResolvedValue({
        transactionId: 108,
        referenceId: 'ref-pharm',
        status: 'SUCCESSFUL',
        meta: { isDelivery: true, providerStatus: 'completed' },
        timestamp: new Date().toISOString(),
        provider: 'planettalk',
      })
      txMock.$queryRaw.mockResolvedValue([{ id: 'fulfillment-1', status: 'PENDING' }])
    })

    it('hydrates the details from the order row and fulfils via the healthcare executor', async () => {
      const result = await service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)

      expect(result).toEqual({ status: 'fulfilled' })
      expect(planetTalkHealthcareExecutor.execute).toHaveBeenCalledWith(
        expect.objectContaining({ productType: 'healthcare', productId: 1951, details: healthcareDetails }),
        PAYMENT_INTENT_ID,
        ORDER_ROW_ID,
      )
      // Pricing sees the hydrated order, so it can re-check every line.
      expect(pricing.priceOrder).toHaveBeenCalledWith(
        expect.objectContaining({ details: healthcareDetails }),
        'gbp',
      )
      expect(executor.execute).not.toHaveBeenCalled()
      expect(customerEmail.sendPurchaseConfirmation).toHaveBeenCalledWith(
        expect.objectContaining({ to: 'buyer@example.com', recipient: 'Ada Obi', reference: 'ref-pharm' }),
      )
    })

    it('refuses (403, non-retryable) when the order row was edited after checkout', async () => {
      prisma.order.findUnique.mockResolvedValue(
        buildOrderRow({
          productType: 'HEALTHCARE',
          details: { ...healthcareDetails, drugs: [{ ...healthcareDetails.drugs[0], quantity: 10 }] },
        }),
      )

      await expect(service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)).rejects.toMatchObject({
        statusCode: 403,
        retryable: undefined,
      })
      expect(planetTalkHealthcareExecutor.execute).not.toHaveBeenCalled()
      expect(pricing.priceOrder).not.toHaveBeenCalled()
    })

    it('refuses when the order row has no details at all', async () => {
      prisma.order.findUnique.mockResolvedValue(buildOrderRow({ productType: 'HEALTHCARE', details: null }))

      await expect(service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)).rejects.toBeInstanceOf(FulfillmentError)
      expect(planetTalkHealthcareExecutor.execute).not.toHaveBeenCalled()
    })

    it('keeps patient and medication details out of Stripe metadata', () => {
      const metadata = buildFulfillmentMetadata(healthcareFulfillmentOrder)
      const serialized = JSON.stringify(metadata)

      expect(metadata.detailsHash).toMatch(/^[0-9a-f]{64}$/)
      expect(serialized).not.toContain('Ada')
      expect(serialized).not.toContain('PARACETAMOL')
      expect(serialized).not.toContain('Allen Avenue')
    })
  })
  describe('cancelled payment (released hold, expired authorisation, dashboard cancel)', () => {
    it('records the order as CANCELED and refuses to fulfil — there is no money to capture', async () => {
      stripe.client.paymentIntents.retrieve.mockResolvedValue(buildPi({ status: 'canceled', amount_received: 0, amount_capturable: 0 }))

      await expect(service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)).rejects.toMatchObject({
        statusCode: 410,
        retryable: undefined,
      })
      expect(prisma.order.updateMany).toHaveBeenCalledWith({
        where: { id: ORDER_ROW_ID, status: { in: ['CREATED', 'PAID', 'FAILED'] } },
        data: { status: 'CANCELED' },
      })
      expect(executor.execute).not.toHaveBeenCalled()
    })
  })

  // Promo discounts: the intent is minted for (server price - server discount), with the
  // discount bound into the HMAC. The webhook must accept exactly that charge and nothing less.
  describe('promo-discounted intents', () => {
    const discountedMetadata = (overrides: Record<string, string> = {}) => ({
      ...buildFulfillmentMetadata(fulfillmentOrder),
      chargeAmount: '11.7',
      chargeCurrency: 'GBP',
      discountAmount: '1.3',
      promoCode: 'WELCOME10',
      [FULFILLMENT_SIG_META]: 'good-sig',
      ...overrides,
    })

    let redemptionTx: {
      order: { updateMany: jest.Mock }
      $queryRaw: jest.Mock
      promoCode: { findUnique: jest.Mock }
      promoRedemption: { count: jest.Mock; create: jest.Mock }
    }

    beforeEach(() => {
      signature.hasSecret.mockReturnValue(true)
      signature.verify.mockReturnValue(true)
      stripe.client.paymentIntents.retrieve.mockResolvedValue(
        buildPi({ amount_received: 1170, metadata: discountedMetadata() })
      )
      prisma.order.findUnique.mockResolvedValue(
        buildOrderRow({ customerId: 'cust-1', promoCodeId: 'promo-1', discountAmount: 1.3, chargeAmount: 11.7 })
      )
      txMock.$queryRaw.mockResolvedValue([{ id: 'fulfillment-1', status: 'PENDING' }])

      // The PAID transition + redemption run in their own transaction (first $transaction
      // call); the claim keeps using txMock (second call).
      redemptionTx = {
        order: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        $queryRaw: jest.fn().mockResolvedValue([{ id: 'promo-1' }]),
        promoCode: {
          findUnique: jest.fn().mockResolvedValue({ id: 'promo-1', code: 'WELCOME10', maxRedemptions: null, perCustomerLimit: 1 }),
        },
        promoRedemption: { count: jest.fn().mockResolvedValue(0), create: jest.fn().mockResolvedValue({}) },
      }
      prisma.$transaction
        .mockImplementationOnce((cb: (tx: unknown) => unknown) => cb(redemptionTx))
        .mockImplementation((cb: (tx: unknown) => unknown) => cb(txMock))
    })

    it('fulfils a discounted intent whose signature binds the discount', async () => {
      const result = await service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)

      expect(result).toEqual({ status: 'fulfilled' })
      expect(signature.verify).toHaveBeenCalledWith(expect.anything(), '11.7', 'GBP', 'good-sig', '1.3')
      expect(executor.execute).toHaveBeenCalledTimes(1)
    })

    it('still refuses an underpaid intent: paid must cover server price - signed discount', async () => {
      stripe.client.paymentIntents.retrieve.mockResolvedValue(
        buildPi({ amount_received: 1000, metadata: discountedMetadata() })
      )

      await expect(service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)).rejects.toMatchObject({ statusCode: 402 })
      expect(executor.execute).not.toHaveBeenCalled()
    })

    it('refuses a discount whose signature does not verify (tampered discount/amount)', async () => {
      signature.verify.mockReturnValue(false)
      stripe.client.paymentIntents.retrieve.mockResolvedValue(
        buildPi({ amount_received: 300, metadata: discountedMetadata({ discountAmount: '10', chargeAmount: '3' }) })
      )

      await expect(service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)).rejects.toMatchObject({ statusCode: 403 })
      expect(executor.execute).not.toHaveBeenCalled()
    })

    it('refuses an unsigned discount — the pre-migration leniency never covers discounts', async () => {
      const { [FULFILLMENT_SIG_META]: _drop, ...unsigned } = discountedMetadata()
      stripe.client.paymentIntents.retrieve.mockResolvedValue(buildPi({ amount_received: 1170, metadata: unsigned }))

      await expect(service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)).rejects.toMatchObject({ statusCode: 403 })
      expect(executor.execute).not.toHaveBeenCalled()
    })

    it('refuses a discount when no signing secret is configured', async () => {
      signature.hasSecret.mockReturnValue(false)

      await expect(service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)).rejects.toMatchObject({ statusCode: 403 })
      expect(executor.execute).not.toHaveBeenCalled()
    })

    it('records the redemption once, in the same transaction as CREATED -> PAID', async () => {
      await service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)

      expect(redemptionTx.order.updateMany).toHaveBeenCalledWith({
        where: { id: ORDER_ROW_ID, status: 'CREATED' },
        data: { status: 'PAID' },
      })
      expect(redemptionTx.promoRedemption.create).toHaveBeenCalledWith({
        data: {
          promoCodeId: 'promo-1',
          customerId: 'cust-1',
          orderId: ORDER_ROW_ID,
          discountAmount: 1.3,
          currency: 'GBP',
        },
      })
      // The plain (non-transactional) PAID transition is not used for promo orders.
      expect(prisma.order.updateMany).not.toHaveBeenCalled()
    })

    it('does not record it again on a webhook replay (order already PAID)', async () => {
      redemptionTx.order.updateMany.mockResolvedValue({ count: 0 })

      await service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID)

      expect(redemptionTx.promoRedemption.create).not.toHaveBeenCalled()
    })

    it('refuses (non-retryably, before delivering) when the limit was used up since checkout', async () => {
      redemptionTx.promoRedemption.count.mockResolvedValue(1)

      const error = await service.fulfillByPaymentIntentId(PAYMENT_INTENT_ID).catch((e) => e)

      expect(error).toBeInstanceOf(FulfillmentError)
      expect(error.statusCode).toBe(422)
      expect(error.retryable).toBeFalsy()
      expect(redemptionTx.promoRedemption.create).not.toHaveBeenCalled()
      expect(executor.execute).not.toHaveBeenCalled()
    })
  })

  describe('free-checkout orders (100% promo, no Stripe)', () => {
    const FREE_REF = 'free_0b6a7c1e-1111-4222-8333-944455556666'
    let redemptionTx: {
      order: { updateMany: jest.Mock }
      $queryRaw: jest.Mock
      promoCode: { findUnique: jest.Mock }
      promoRedemption: { count: jest.Mock; create: jest.Mock }
    }

    const freeRow = (overrides: Record<string, unknown> = {}) =>
      buildOrderRow({
        paymentIntentId: FREE_REF,
        productType: 'VOUCHER',
        provider: 'PLANETTALK',
        countryCode: 'NG',
        freeCheckout: true,
        fulfillmentMetadata: buildFulfillmentMetadata(voucherFulfillmentOrder),
        chargeAmount: 0,
        chargeCurrency: 'GBP',
        subtotalAmount: 6.5,
        discountAmount: 6.5,
        customerId: 'cust-1',
        promoCodeId: 'promo-free',
        ...overrides,
      })

    beforeEach(() => {
      prisma.order.findUnique.mockResolvedValue(freeRow())
      txMock.$queryRaw.mockResolvedValue([{ id: 'fulfillment-1', status: 'PENDING' }])
      redemptionTx = {
        order: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        $queryRaw: jest.fn().mockResolvedValue([{ id: 'promo-free' }]),
        promoCode: {
          findUnique: jest.fn().mockResolvedValue({ id: 'promo-free', code: 'GIFT-7KQ2', maxRedemptions: 1, perCustomerLimit: 1 }),
        },
        promoRedemption: { count: jest.fn().mockResolvedValue(0), create: jest.fn().mockResolvedValue({}) },
      }
      prisma.$transaction
        .mockImplementationOnce((cb: (tx: unknown) => unknown) => cb(redemptionTx))
        .mockImplementation((cb: (tx: unknown) => unknown) => cb(txMock))
      planetTalkVoucherExecutor.execute.mockResolvedValue({
        transaction: {
          transactionId: '78',
          referenceId: 'ref-free-1',
          status: 'SUCCESSFUL',
          meta: { deliveredTo: 'friend@example.com' },
          timestamp: new Date().toISOString(),
          provider: 'planettalk',
        },
        giftCard: { cardCode: ISSUED_VOUCHER.code, cardPin: ISSUED_VOUCHER.pin },
        vouchers: [ISSUED_VOUCHER],
      })
    })

    it('delivers the voucher without touching Stripe', async () => {
      const result = await service.fulfillByPaymentIntentId(FREE_REF)

      expect(result).toEqual({ status: 'fulfilled' })
      expect(stripe.client.paymentIntents.retrieve).not.toHaveBeenCalled()
      expect(stripe.client.charges.retrieve).not.toHaveBeenCalled()
      expect(stripe.client.paymentIntents.capture).not.toHaveBeenCalled()
      expect(pricing.priceOrder).not.toHaveBeenCalled()
      expect(planetTalkVoucherExecutor.execute).toHaveBeenCalledWith(
        expect.objectContaining({ productType: 'voucher', productId: 1957 }),
        FREE_REF,
        ORDER_ROW_ID,
      )
      expect(customerEmail.sendVoucherDelivery).toHaveBeenCalledWith(expect.objectContaining({ to: 'friend@example.com' }))
    })

    it('records the redemption in the same transaction that marks it PAID', async () => {
      await service.fulfillByPaymentIntentId(FREE_REF)

      expect(redemptionTx.order.updateMany).toHaveBeenCalledWith({
        where: { id: ORDER_ROW_ID, status: 'CREATED' },
        data: { status: 'PAID' },
      })
      expect(redemptionTx.promoRedemption.create).toHaveBeenCalledWith({
        data: { promoCodeId: 'promo-free', customerId: 'cust-1', orderId: ORDER_ROW_ID, discountAmount: 6.5, currency: 'GBP' },
      })
    })

    it('applies the buyer-email daily cap (there is no card to fingerprint)', async () => {
      await service.fulfillByPaymentIntentId(FREE_REF)

      expect(prisma.order.update).toHaveBeenCalledWith({
        where: { id: ORDER_ROW_ID },
        data: { buyerEmail: 'buyer@example.com' },
      })
      expect(prisma.order.aggregate).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ OR: [{ buyerEmail: 'buyer@example.com' }] }) }),
      )
    })

    it('sends a £0 receipt', async () => {
      await service.fulfillByPaymentIntentId(FREE_REF)

      expect(customerEmail.sendPurchaseConfirmation).toHaveBeenCalledWith(
        expect.objectContaining({ amount: 0, currency: 'GBP' }),
      )
    })

    it('refuses a second use of a single-use code, before delivering anything', async () => {
      redemptionTx.promoRedemption.count.mockResolvedValue(1)

      await expect(service.fulfillByPaymentIntentId(FREE_REF)).rejects.toMatchObject({ statusCode: 422 })
      expect(planetTalkVoucherExecutor.execute).not.toHaveBeenCalled()
    })

    it.each([
      ['no promo code', { promoCodeId: null }],
      ['no customer', { customerId: null }],
      ['a non-zero charge', { chargeAmount: 6.5 }],
    ])('refuses a free order with %s', async (_label, overrides) => {
      prisma.order.findUnique.mockResolvedValue(freeRow(overrides))

      await expect(service.fulfillByPaymentIntentId(FREE_REF)).rejects.toMatchObject({ statusCode: 403 })
      expect(planetTalkVoucherExecutor.execute).not.toHaveBeenCalled()
    })

    it('refuses a cancelled free order', async () => {
      prisma.order.findUnique.mockResolvedValue(freeRow({ status: 'CANCELED' }))

      await expect(service.fulfillByPaymentIntentId(FREE_REF)).rejects.toMatchObject({ statusCode: 410 })
      expect(planetTalkVoucherExecutor.execute).not.toHaveBeenCalled()
    })

    it('refuses a free order with no stored order details', async () => {
      prisma.order.findUnique.mockResolvedValue(freeRow({ fulfillmentMetadata: null }))

      await expect(service.fulfillByPaymentIntentId(FREE_REF)).rejects.toMatchObject({ statusCode: 500 })
      expect(planetTalkVoucherExecutor.execute).not.toHaveBeenCalled()
    })
  })
})
