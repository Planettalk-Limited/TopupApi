# Healthcare (pharmacy) — frontend API contract

Nigeria-only. Fulfilled by WellaHealth through buhibab (product `1951`). The customer is
usually abroad and is buying medication for someone ("the beneficiary") in Nigeria.

The customer-facing text in this flow is still placeholder copy; the client will supply the final wording.

## Flow

All paths are under the API's global `/api` prefix.

There is no pharmacy or location step. Since 2026-10-16 an order names no pharmacy:
WellaHealth routes it to a pharmacy near `patient.address` and delivers it there.

```
1. GET  /api/planettalk/healthcare/drugs/search?query=paracetamol   (min 4 chars)
         -> [{ drugName, genericName, brandName, drugClass, dosageForm, strength, packSize,
               price, currency: "NGN" }]                       price = NGN per pack
2. POST /api/payments/healthcare/quote
         { currency: "gbp", drugs: [{ drugName, quantity }] }
         -> { lines: [{ drugName, quantity, unitPrice, lineTotal }], providerAmount,
              providerCurrency: "NGN", amount, currency, payable, message? }
3. POST /api/payments/create-intent   (body below)              -> { clientSecret, paymentIntentId, amount, currency }
4. Stripe Payment Element confirm with clientSecret, then poll
   GET  /api/payments/verify?paymentIntentId=...                -> orderStatus / fulfillmentStatus
```

## create-intent body

```json
{
  "currency": "gbp",
  "order": {
    "productType": "healthcare",
    "countryCode": "NG",
    "providerCurrency": "NGN",
    "providerAmount": 1824,
    "email": "buyer@example.com",
    "phone": "+447700900000",
    "isDelivery": true,
    "patient": {
      "firstName": "Ada",
      "lastName": "Obi",
      "gender": "Female",
      "phone": "08012345678",
      "email": "ada@example.com",
      "address": "1 Allen Avenue, Ikeja, Lagos"
    },
    "drugs": [
      { "drugName": "EMZOR PARACETAMOL SYRUP 60ML", "quantity": 2, "dose": "5ml three times daily" }
    ]
  }
}
```

| Field | Notes |
|---|---|
| `email`, `phone` | The **buyer's** details. The receipt goes to `email`. `phone` can be any international number. |
| `providerAmount` | Echo `providerAmount` from the quote. If prices have changed since, the API returns **409**. Call `quote` again and show the customer the new total. |
| `isDelivery` | Always treated as `true`: the order is delivered to `patient.address`. There is no pickup, because no pharmacy is chosen. |
| `patient` | The **beneficiary**. `gender` must be exactly `"Male"` or `"Female"` (the provider requires it). `phone` must be a valid Nigerian number. `email` is optional. |
| `drugs` | 1–5 lines. `quantity` is a whole number from 1 to 10 and counts **packs**. `dose` is optional and defaults to "As directed". Each `drugName` may appear only once. **Do not send a price.** The server looks every price up itself and rejects any price field. |

## Errors worth handling in the UI

| Status | When |
|---|---|
| 400 | Missing or invalid fields, or a beneficiary phone that isn't Nigerian. |
| 409 | `create-intent`: the total has changed. Re-quote. |
| 422 | A medication is no longer listed (in either `quote` or `create-intent`). Remove it. |
| 503 | buhibab is unreachable. Retry later. |

The quote's `payable: false` means the basket is below the card minimum for the
currency. Ask the customer to add items.

## What happens after payment

Same model as every other product. The card is **authorised, not charged**. When
buhibab accepts the pharmacy order, the payment is captured and the buyer receives the
PlanetTalk receipt. If the order is refused, for example because the pharmacy rejects
it or a price went up after checkout, the authorisation is released and the customer
is never charged.

## Privacy

Beneficiary and medication details never go to Stripe. They are stored in
`orders.details`, and Stripe carries only a SHA-256 of them, which the fulfilment
signature also covers. Stripe sees the product name as "Pharmacy order".

## Provider notes (verified 2026-10-03; docs at developers.buhibab.com)

- `GET /healthcare/drugs/search?query=` needs at least 4 characters. Drug records have no id, so the exact `drugName` is the key.
- `POST /products/1951/purchase` takes JSON: `email`, `phone`, `isDelivery`,
  `fulfilmentService` (`Acute`), `patient{first_name,last_name,gender,phone,address,email?}`,
  `drugs[{name,unitPrice,quantity,dose}]` and `metadata` (see below). A failed order returns
  400 with `data.status: "failed"`. `pharmacyCode` was dropped on 2026-10-16.
- Every buhibab purchase (all products, not just pharmacy) carries
  `metadata: [{ key: "stripe_payment_intent", value }, { key: "order_id", value }]`, so buhibab
  support can trace a transaction back to our Stripe payment and order.

---

# Health plans — frontend API contract

WellaHealth health plans sold through buhibab ("Healthcare > Health Plans", documented at
developers.buhibab.com from 2026-11-25). Nigeria-only. Off unless `HEALTH_PLANS_ENABLED=true`
**and** `HEALTHCARE_ENABLED=true` (frontend: `NEXT_PUBLIC_HEALTH_PLANS_ENABLED`). While off,
the routes below 404 and create-intent refuses `productType: "healthplan"`.

A member is identified by their Nigerian phone number, and **a number can hold only one
plan**. A new member is a *subscription*; extending an existing plan is a *renewal*, which
needs the phone and the policy number from the first purchase.

```
1. GET  /api/planettalk/healthcare/plans
         -> [{ id, name, planCode, price, currency: "NGN", paymentPlan, months, dependants, benefits[] }]
2. POST /api/payments/healthcare/plan-quote
         { currency: "gbp", planId, type: "subscription" | "renewal", memberPhone, policyNumber? }
         -> { plan, type, providerAmount, providerCurrency: "NGN", amount, currency, payable,
              currentEndDate? (renewal), message? }
3. POST /api/payments/create-intent   (body below)
4. Stripe confirm, then poll GET /api/payments/verify?paymentIntentId=...
         -> transaction.policyNumber, transaction.coverEndDate once FULFILLED
```

`plan-quote` also checks the purchase can go ahead, so the customer finds out before entering
card details: 422 "This phone number already has a health plan…" for a subscription, and
422 "We couldn't find a health plan with that phone number and policy number." for a
renewal. It never says whose plan a number holds. create-intent runs the same checks.

## create-intent body

```json
{
  "currency": "gbp",
  "order": {
    "productType": "healthplan",
    "countryCode": "NG",
    "providerCurrency": "NGN",
    "providerAmount": 2500,
    "productId": 1801,
    "email": "buyer@example.com",
    "phone": "+447700900000",
    "healthPlan": {
      "type": "subscription",
      "memberPhone": "08123456789",
      "member": {
        "firstName": "John",
        "lastName": "Doe",
        "gender": "Female",
        "dateOfBirth": "2000-02-02",
        "location": "Ikeja, Lagos",
        "email": "john@example.com"
      }
    }
  }
}
```

A renewal sends `"healthPlan": { "type": "renewal", "memberPhone": "08123456789", "policyNumber": "WHS-1000" }`
and no `member`.

| Field | Notes |
|---|---|
| `productId` | The plan's `id`. |
| `providerAmount` | Echo the plan quote's `providerAmount`. If the plan price changed, **409**: re-quote. |
| `email`, `phone` | The buyer. The receipt goes to `email`; buhibab also notifies it. |
| `member` | Subscription only. `gender` is `"Male"` or `"Female"`; `dateOfBirth` is `YYYY-MM-DD` and in the past. `email` is optional. |

## Pricing

Each plan is a buhibab product. Its NGN value and our cost come from `GET /products`
(`value_amount`, `price`), as for every buhibab product; a plan missing from either list is
not sold. Charge = cost × 1.18 (`VOUCHER_MARKUP`), capped at `HEALTH_PLAN_MAX_GBP` (default
£100). The pharmacy ₦5,500 minimum does not apply.

## Fulfilment

`PlanetTalkHealthPlanExecutor` buys the plan with `POST /products/{id}/purchase`
(`type: subscription|renewal`). The card is captured only once a policy is confirmed:

- `completed` with a policy number: delivered.
- `pending`, a 5xx, a network error, or `completed` without a policy number: the outcome is
  unclear, and the purchase carries nothing buhibab could dedupe on. It is **never retried**.
  The executor checks WellaHealth's record 3 times, 3s apart. A subscription is confirmed when
  the member's number now holds a plan. A renewal is confirmed when the cover end has moved
  later. If confirmed, the card is captured and ops gets a warning. If not, the hold is
  released and ops is paged (critical) to check buhibab by the order's metadata.
- 4xx or `failed` (plan withdrawn, number already subscribed, details rejected): nothing was
  bought, and the hold is released.

The policy number is stored in `fulfillment.meta`, used as the receipt reference, and
returned by `verify`.

## Privacy

Member details are kept in `orders.details`, the same as pharmacy patients. Stripe sees only
`productName: "Health plan"` and the SHA-256 of the details.

## buhibab answers (2026-11-26)

- **Pending purchases:** use the policy or phone lookup. The executor already does this.
- **Early renewal:** allowed, and the cover dates stack, so the expiry moves later. The
  executor confirms an unclear renewal by that move.
- **Dependants:** not in the API yet. buhibab asked whether we can collect them at purchase.
  That needs fields on the purchase endpoint first.
- **Does WellaHealth notify the member?** Unknown, as buhibab hasn't tested it in production.
  For now the success page tells the buyer to share the policy number.
- **Sandbox:** buhibab is setting up a staging API. Point `PLANETTALK_API_URL` at it to test.
- **Switching plans on renewal:** not answered yet.
