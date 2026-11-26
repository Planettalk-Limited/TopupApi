// Pure helpers for the Health Plan product type (WellaHealth plans via buhibab).
//
// Like a pharmacy order, the member's personal details stay out of Stripe: they live on
// `orders.details`, Stripe carries only their SHA-256 (`detailsHash`), the HMAC binding
// signature covers that hash, and fulfilment re-hashes the row it loads. See
// healthcare-order.ts for the pharmacy original.
import { isValidRecipientPhone } from '../common/phone'
import { HealthcareIntegrityError, hashOrderDetails } from './healthcare-order'
import type { HealthPlanDetails, HealthPlanFulfillmentOrder } from './payments.types'

/** What Stripe sees as the product name. */
export const HEALTH_PLAN_METADATA_PRODUCT_NAME = 'Health plan'

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const LOOSE_PHONE_RE = /^\+?\d{7,15}$/
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
/** WellaHealth policy numbers look like "WHS-1000"; this only bounds what we forward. */
const POLICY_RE = /^[A-Za-z0-9][A-Za-z0-9\-/]{1,49}$/

export function hashHealthPlanDetails(details: HealthPlanDetails): string {
  return hashOrderDetails(details)
}

/** e.g. "Health plan renewal: Easy Plus Plan – Monthly". */
export function healthPlanProductName(details: Pick<HealthPlanDetails, 'type' | 'planName'>): string {
  const label = details.type === 'renewal' ? 'Health plan renewal' : 'Health plan'
  return `${label}: ${details.planName}`.slice(0, 255)
}

/** A real calendar date, after 1900 and strictly before today (UTC). */
export function isValidDateOfBirth(value: string, now = new Date()): boolean {
  if (!DATE_RE.test(value)) return false
  const d = new Date(`${value}T00:00:00Z`)
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== value) return false
  const today = now.toISOString().slice(0, 10)
  return value < today && value >= '1900-01-01'
}

export function isValidPolicyNumber(value: string): boolean {
  return POLICY_RE.test(value.trim())
}

export function validateHealthPlanOrder(order: HealthPlanFulfillmentOrder): string | null {
  if (order.countryCode.toUpperCase() !== 'NG') return 'Health plans are only available in Nigeria (NG)'
  if (order.providerCurrency.toUpperCase() !== 'NGN') return 'providerCurrency must be NGN'
  if (!order.productId) return 'productId is required'
  if (!order.email?.trim() || !EMAIL_RE.test(order.email.trim())) return 'A valid email is required'

  const d = order.details
  if (!d) return 'Order details are required'
  if (!d.buyerPhone?.trim() || !LOOSE_PHONE_RE.test(d.buyerPhone.replace(/[\s\-()]/g, ''))) {
    return 'A valid phone number is required'
  }
  if (!d.memberPhone?.trim() || !isValidRecipientPhone(d.memberPhone, 'NG')) {
    return 'The member phone must be a valid Nigerian number'
  }
  if (!d.planName?.trim()) return 'Plan name is missing'

  if (d.type === 'renewal') {
    if (!d.policyNumber || !isValidPolicyNumber(d.policyNumber)) return 'A valid policy number is required'
    if (d.member) return 'A renewal takes no member details'
    return null
  }
  if (d.type !== 'subscription') return 'type must be subscription or renewal'
  if (d.policyNumber) return 'A new subscription takes no policy number'

  const m = d.member
  if (!m) return 'Member details are required'
  if (!m.firstName?.trim() || !m.lastName?.trim()) return 'Member first and last name are required'
  if (m.gender !== 'Male' && m.gender !== 'Female') return 'Member gender must be Male or Female'
  if (!m.dateOfBirth || !isValidDateOfBirth(m.dateOfBirth)) return 'Member date of birth must be a past date (YYYY-MM-DD)'
  if (!m.location?.trim()) return 'Member location is required'
  if (m.email && !EMAIL_RE.test(m.email.trim())) return 'Member email is not valid'
  return null
}

/**
 * Re-attach the persisted details to an order parsed from Stripe metadata, refusing if they
 * no longer hash to the value the intent was minted with.
 */
export function hydrateHealthPlanOrder(
  order: HealthPlanFulfillmentOrder,
  rowDetails: unknown,
): HealthPlanFulfillmentOrder {
  if (!rowDetails || typeof rowDetails !== 'object' || Array.isArray(rowDetails)) {
    throw new HealthcareIntegrityError('Health plan order details are missing')
  }
  const details = rowDetails as HealthPlanDetails
  if (!order.detailsHash || hashHealthPlanDetails(details) !== order.detailsHash) {
    throw new HealthcareIntegrityError('Health plan order details do not match the payment')
  }
  return { ...order, details, productName: healthPlanProductName(details) }
}
