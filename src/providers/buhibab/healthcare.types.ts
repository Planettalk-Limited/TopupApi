// buhibab Healthcare (WellaHealth) API shapes — undocumented upstream; captured from
// the live API on 2026-10-03.

export interface RawHealthcareDrug {
  genericName?: string
  brandName?: string
  drugClass?: string
  dosageForm?: string
  strength?: string
  packSize?: number
  drugName: string
  /** NGN per pack. */
  drugPrice: number
  /** NGN per single unit (tablet etc.). */
  unitPrice: number
  notes?: string
  dateUpdated?: string
}

/** What our catalog endpoint returns to the frontend. */
export interface HealthcareDrug {
  drugName: string
  genericName: string | null
  brandName: string | null
  drugClass: string | null
  dosageForm: string | null
  strength: string | null
  packSize: number | null
  /** NGN per pack. */
  price: number
  currency: 'NGN'
}

// ---------------------------------------------------------------------------
// Health Plans (WellaHealth insurance-style plans via buhibab). Documented at
// developers.buhibab.com > Healthcare (added 2026-11-25).
// ---------------------------------------------------------------------------

/** One entry of `GET /healthcare/plans`. `id` is the buhibab product the plan is bought as. */
export interface RawHealthPlan {
  id: number
  name: string
  plan_code?: string | null
  /** Per the docs: "in your company's currency, with your markup applied". */
  price: number
  payment_plan?: string | null
  number_of_months?: number | null
  dependants?: number | null
  benefits?: string[] | null
}

/** What our catalog endpoint returns to the frontend. */
export interface HealthPlan {
  id: number
  name: string
  planCode: string | null
  /** NGN value of the plan (buhibab product `value_amount`). */
  price: number
  currency: 'NGN'
  paymentPlan: string | null
  months: number | null
  dependants: number | null
  benefits: string[]
}

/** `GET /healthcare/plans/subscriptions[...]` -> `data`. */
export interface RawHealthPlanSubscription {
  phone_number?: string
  policy_number?: string
  status?: string
  start_date?: string
  end_date?: string
}

export interface HealthPlanSubscription {
  phoneNumber: string | null
  policyNumber: string
  status: string | null
  startDate: string | null
  endDate: string | null
}
