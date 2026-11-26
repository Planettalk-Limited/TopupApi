// The order-preparation + server-pricing path shared by POST /payments/create-intent and
// POST /promo/validate, so a promo quote is computed from exactly the subtotal the
// customer will then be charged against. Extracted verbatim from PaymentsController.
import {
  BadRequestException,
  ConflictException,
  HttpException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common'
import { isHealthcareEnabled, isHealthPlansEnabled } from '../common/healthcare-enabled'
import { isVouchersEnabled } from '../common/vouchers-enabled'
import type { HealthcareService } from '../providers/buhibab/healthcare.service'
import { sameNigerianPhone, type HealthPlanService } from '../providers/buhibab/health-plan.service'
import type { VoucherService } from '../providers/buhibab/voucher.service'
import { resolveChargeCurrency } from './charge-currency'
import type { FulfillmentOrderDto } from './dto/create-intent.dto'
import { healthcareProductName, healthcareProviderTotal } from './healthcare-order'
import { healthPlanProductName } from './health-plan-order'
import { validateFulfillmentOrder } from './order-metadata'
import { PricingError, type PricingService } from './pricing.service'
import { voucherProductName } from './voucher-order'
import type {
  FulfillmentOrder,
  HealthcareDetails,
  HealthcareFulfillmentOrder,
  HealthPlanDetails,
  HealthPlanFulfillmentOrder,
  TopupFulfillmentOrder,
  VoucherFulfillmentOrder,
} from './payments.types'

/**
 * Turn the client's pharmacy order into the authoritative one. The client names the
 * medications and quantities; the server looks up every price itself. `providerAmount`
 * from the client is only an echo of what the UI displayed — if it no longer matches, the
 * customer is sent back to review rather than charged a figure they never saw.
 */
export async function buildHealthcareOrder(
  healthcare: HealthcareService,
  input: FulfillmentOrderDto,
): Promise<HealthcareFulfillmentOrder> {
  if (!input.phone?.trim() || !input.patient || !input.drugs?.length) {
    throw new BadRequestException('phone, patient and drugs are required for pharmacy orders')
  }

  let drugs: HealthcareDetails['drugs']
  try {
    drugs = await healthcare.resolveDrugLines(
      input.drugs.map((d) => ({
        drugName: d.drugName,
        quantity: d.quantity,
        ...(d.dose?.trim() ? { dose: d.dose.trim() } : {}),
      })),
    )
  } catch (error) {
    if (error instanceof NotFoundException) {
      throw new UnprocessableEntityException(error.message)
    }
    throw error
  }

  const p = input.patient
  const details: HealthcareDetails = {
    // No pharmacy is chosen (buhibab 2026-10-16): WellaHealth routes the order and
    // delivers it, so there is nowhere to collect from — pickup is not offered.
    isDelivery: true,
    buyerPhone: input.phone.trim(),
    patient: {
      firstName: p.firstName.trim(),
      lastName: p.lastName.trim(),
      gender: p.gender,
      phone: p.phone.trim(),
      ...(p.email?.trim() ? { email: p.email.trim() } : {}),
      address: p.address.trim(),
    },
    drugs,
  }

  const providerAmount = healthcareProviderTotal(details)
  // The global exception filter reduces errors to a message, so the client re-quotes
  // (POST /payments/healthcare/quote) to get the current total rather than reading it here.
  if (Math.abs(providerAmount - input.providerAmount) > 0.01) {
    throw new ConflictException('Medication prices have changed. Please review your order.')
  }

  return {
    productType: 'healthcare',
    countryCode: input.countryCode,
    providerAmount,
    providerCurrency: input.providerCurrency,
    productName: healthcareProductName(details),
    email: input.email?.trim(),
    // Looked up, not configured: buhibab renumbers products without notice.
    productId: (await healthcare.getPharmacyProduct()).id,
    details,
  }
}

/** Shown when a renewal's phone and policy number do not belong together. */
export const HEALTH_PLAN_NOT_FOUND = "We couldn't find a health plan with that phone number and policy number."
/** Shown when a new subscription names a number that already has a plan. */
export const HEALTH_PLAN_ALREADY_SUBSCRIBED =
  'This phone number already has a health plan. Renew it with its policy number, or use a different number.'

/**
 * Check a health plan purchase against WellaHealth before any money is held: a number can
 * hold only one plan, and a renewal's phone and policy number must belong together. buhibab
 * refuses both cases at purchase too, but by then the customer has entered card details.
 * Returns the current cover end date for a renewal.
 */
export async function assertHealthPlanEligible(
  healthPlans: HealthPlanService,
  input: { type: HealthPlanDetails['type']; memberPhone: string; policyNumber?: string },
): Promise<{ currentEndDate: string | null }> {
  if (input.type === 'renewal') {
    const policy = input.policyNumber?.trim()
    const sub = policy ? await healthPlans.findSubscriptionByPolicy(policy) : null
    if (!sub || !sameNigerianPhone(sub.phoneNumber, input.memberPhone)) {
      throw new UnprocessableEntityException(HEALTH_PLAN_NOT_FOUND)
    }
    return { currentEndDate: sub.endDate }
  }
  if (await healthPlans.findSubscriptionByPhone(input.memberPhone)) {
    throw new UnprocessableEntityException(HEALTH_PLAN_ALREADY_SUBSCRIBED)
  }
  return { currentEndDate: null }
}

/**
 * Turn the client's health plan order into the authoritative one. The plan's price and
 * name come from buhibab; `providerAmount` from the client is only an echo of what the UI
 * showed, and a mismatch sends the customer back to review.
 */
export async function buildHealthPlanOrder(
  healthPlans: HealthPlanService,
  input: FulfillmentOrderDto,
): Promise<HealthPlanFulfillmentOrder> {
  const hp = input.healthPlan
  if (!input.productId || !input.phone?.trim() || !hp) {
    throw new BadRequestException('productId, phone and healthPlan are required for health plans')
  }
  const found = await healthPlans.findPlanProduct(input.productId)
  if (!found) {
    throw new UnprocessableEntityException('This health plan is no longer available')
  }
  if (Math.abs(found.plan.price - input.providerAmount) > 0.01) {
    throw new ConflictException('The plan price has changed. Please review your order.')
  }

  const details: HealthPlanDetails = {
    type: hp.type,
    buyerPhone: input.phone.trim(),
    memberPhone: hp.memberPhone.trim(),
    planName: found.plan.name,
    ...(hp.type === 'renewal' && hp.policyNumber?.trim() ? { policyNumber: hp.policyNumber.trim() } : {}),
    ...(hp.type === 'subscription' && hp.member
      ? {
          member: {
            firstName: hp.member.firstName.trim(),
            lastName: hp.member.lastName.trim(),
            gender: hp.member.gender,
            dateOfBirth: hp.member.dateOfBirth.trim(),
            location: hp.member.location.trim(),
            ...(hp.member.email?.trim() ? { email: hp.member.email.trim() } : {}),
          },
        }
      : {}),
  }

  return {
    productType: 'healthplan',
    countryCode: input.countryCode,
    providerAmount: found.plan.price,
    providerCurrency: input.providerCurrency,
    productName: healthPlanProductName(details),
    email: input.email?.trim(),
    productId: found.plan.id,
    details,
  }
}

/**
 * Turn the client's voucher order into the authoritative one: the brand must still be in
 * buhibab's catalog, and its name comes from there, not from the client. The amount is
 * checked against the brand's bounds by PricingService.
 */
export async function buildVoucherOrder(
  vouchers: VoucherService,
  input: FulfillmentOrderDto,
): Promise<VoucherFulfillmentOrder> {
  if (!input.productId) {
    throw new BadRequestException('productId is required')
  }
  const voucher = await vouchers.findVoucher(input.productId)
  if (!voucher) {
    throw new UnprocessableEntityException('This gift voucher is no longer available')
  }
  return {
    productType: 'voucher',
    countryCode: input.countryCode,
    providerAmount: input.providerAmount,
    providerCurrency: input.providerCurrency,
    productName: voucherProductName(voucher.name),
    email: input.email?.trim(),
    productId: voucher.id,
    ...(input.recipientEmail?.trim() ? { recipientEmail: input.recipientEmail.trim() } : {}),
  }
}

export interface PricedCheckout {
  order: FulfillmentOrder
  /** Lower-case charge currency, e.g. 'gbp'. */
  currency: string
  /** Server price BEFORE any promo discount — the global £3–£20 band applies to this. */
  subtotal: number
}

/**
 * Validate and normalise the client's order, then price it server-side. Throws the same
 * HTTP errors create-intent always has.
 */
export async function prepareAndPriceOrder(
  deps: {
    pricing: PricingService
    healthcare: HealthcareService
    vouchers?: VoucherService
    healthPlans?: HealthPlanService
  },
  input: FulfillmentOrderDto,
  rawCurrency: string | undefined,
): Promise<PricedCheckout> {
  if (input.productType === 'healthcare' && !isHealthcareEnabled()) {
    throw new BadRequestException('Healthcare orders are not available')
  }
  if (input.productType === 'healthplan' && (!isHealthPlansEnabled() || !deps.healthPlans)) {
    throw new BadRequestException('Health plans are not available')
  }
  if (input.productType === 'voucher' && (!isVouchersEnabled() || !deps.vouchers)) {
    throw new BadRequestException('Gift vouchers are not available')
  }

  // Healthcare keeps charging in the customer's local currency for now; every other
  // product is limited to the supported display currencies.
  const currency =
    input.productType === 'healthcare' || input.productType === 'healthplan'
      ? (rawCurrency || 'usd').toLowerCase()
      : resolveChargeCurrency(rawCurrency)
  // NOTE: any client-supplied `amount` is intentionally not accepted anywhere in
  // this DTO. The charge is computed server-side from the order below so it can
  // never be lower than the value delivered to the provider.
  const order: FulfillmentOrder =
    input.productType === 'healthcare'
      ? await buildHealthcareOrder(deps.healthcare, input)
      : input.productType === 'healthplan' && deps.healthPlans
        ? await buildHealthPlanOrder(deps.healthPlans, input)
        : input.productType === 'voucher' && deps.vouchers
        ? await buildVoucherOrder(deps.vouchers, input)
        : (input as unknown as FulfillmentOrder)

  const orderError = validateFulfillmentOrder(order)
  if (orderError) {
    throw new BadRequestException(orderError)
  }

  // After validation, so a malformed phone or policy never reaches WellaHealth.
  if (order.productType === 'healthplan' && deps.healthPlans && order.details) {
    await assertHealthPlanEligible(deps.healthPlans, order.details)
  }

  // Normalize once, up front, before pricing/signing/metadata all read this field.
  // If a topup/data order omits `useLocalAmount`, `canonicalize` would sign it as ''
  // but `parseFulfillmentOrder` later coerces the empty metadata value back to `true`
  // — an HMAC mismatch on the webhook's recompute (403 charged-not-delivered). Pricing
  // and the executor already default to `?? true`, so making it explicit here changes
  // no behavior for well-formed orders; it just makes the signed value match reality.
  if (order.productType === 'topup' || order.productType === 'data') {
    ;(order as TopupFulfillmentOrder).useLocalAmount = (order as TopupFulfillmentOrder).useLocalAmount ?? true
  }

  // Server computes the authoritative charge from the order + the provider's real
  // product data (validating limits and denominations). See pricing.service.ts.
  try {
    const subtotal = await deps.pricing.priceOrder(order, currency)
    return { order, currency, subtotal }
  } catch (error) {
    if (error instanceof PricingError) {
      throw new HttpException(error.message, error.statusCode)
    }
    throw error
  }
}
