// Ported from TopupApp src/types/planettalk.ts — buhibab.com ("PlanetTalk"
// provider) API shapes. Nigeria-only utility & telecom bill payment.

export interface PlanetTalkAuthResponse {
  token: string
  expires_at: string
}

export interface PlanetTalkCountry {
  id: number
  sortname: string
  name: string
  currency_code: string
  currency_symbol: string
}

export interface PlanetTalkAdditionalField {
  name: string
  label: string
  required: boolean
  description: string
}

export interface PlanetTalkProduct {
  id: number
  name: string
  operator_name: string
  operator_logo?: string | null
  /** The product's own image; sent on every product since 2026-10-21. */
  image_url?: string | null
  value_amount: number
  price: number
  value_amount_max: number | null
  price_max: number | null
  fixed_price: boolean
  destination_country: PlanetTalkCountry
  additional_fields: PlanetTalkAdditionalField[]
  /** Provider categories, e.g. ["Groceries"]; sent for gift vouchers since 2026-10-19. */
  operator_categories?: string[]
  /**
   * Where a gift card can be redeemed, in the merchant's own wording (an `address` can be a
   * website or contact instructions; `state` can be null). Sent since 2026-12-10. Empty for
   * other products and for cards with no listed locations, which does not mean "anywhere".
   */
  redemption_locations?: { address: string; state: string | null }[]
}

export interface PlanetTalkSubService {
  id: number
  app_service_id: number
  name: string
  created_at: string | null
  updated_at: string | null
}

export interface PlanetTalkProductGroup {
  sub_service: PlanetTalkSubService
  products: PlanetTalkProduct[]
}

export interface PlanetTalkProductsResponse {
  message: string
  data: PlanetTalkProductGroup[]
}
