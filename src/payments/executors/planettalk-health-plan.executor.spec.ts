import { PlanetTalkHealthPlanExecutor } from './planettalk-health-plan.executor'
import type { HealthPlanFulfillmentOrder } from '../payments.types'

function respond(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as Response
}

function subscription(): HealthPlanFulfillmentOrder {
  return {
    productType: 'healthplan',
    countryCode: 'NG',
    providerAmount: 2500,
    providerCurrency: 'NGN',
    productName: 'Health plan: Easy Plus Plan – Monthly',
    email: 'buyer@example.com',
    productId: 1801,
    details: {
      type: 'subscription',
      buyerPhone: '+447700900000',
      memberPhone: '+2348123456789',
      planName: 'Easy Plus Plan – Monthly',
      member: {
        firstName: 'John',
        lastName: 'Doe',
        gender: 'Female',
        dateOfBirth: '2000-02-02',
        location: 'Lagos, Nigeria',
        email: 'john@example.com',
      },
    },
  }
}

function renewal(): HealthPlanFulfillmentOrder {
  return {
    ...subscription(),
    details: {
      type: 'renewal',
      buyerPhone: '+447700900000',
      memberPhone: '08123456789',
      planName: 'Easy Plus Plan – Monthly',
      policyNumber: 'WHS-1000',
    },
  }
}

/** The documented success body (developers.buhibab.com, 2026-11-25). */
const COMPLETED = {
  data: {
    id: 91,
    amount: 2500,
    currency: 'NGN',
    status: 'completed',
    provider_reference: 'WHS-1000',
    meta: {
      type: 'subscription',
      policy_number: 'WHS-1000',
      status: 'Active',
      start_date: '2026-01-13',
      end_date: '2026-02-13',
    },
  },
}

const SUB = (endDate: string) => ({
  phoneNumber: '2348123456789',
  policyNumber: 'WHS-1000',
  status: 'Active',
  startDate: '2026-01-13',
  endDate,
})

function build(fetchImpl: jest.Mock, lookups: { byPhone?: jest.Mock; byPolicy?: jest.Mock } = {}) {
  const planetTalk = { hasCredentials: () => true, fetch: fetchImpl }
  const healthPlans = {
    findSubscriptionByPhone: lookups.byPhone ?? jest.fn().mockResolvedValue(null),
    findSubscriptionByPolicy: lookups.byPolicy ?? jest.fn().mockResolvedValue(SUB('2026-02-13')),
  }
  const alert = { notify: jest.fn().mockResolvedValue(undefined) }
  const executor = new PlanetTalkHealthPlanExecutor(planetTalk as any, healthPlans as any, alert as any)
  executor.sleep = jest.fn().mockResolvedValue(undefined)
  return { executor, planetTalk, healthPlans, alert }
}

describe('PlanetTalkHealthPlanExecutor', () => {
  it('subscribes with the member details, local phone and metadata', async () => {
    const { executor, planetTalk } = build(jest.fn().mockResolvedValue(respond(200, COMPLETED)))
    const txn = await executor.execute(subscription(), 'pi_1', 'ord_1')

    const [url, init] = planetTalk.fetch.mock.calls[0]
    expect(url).toMatch(/\/products\/1801\/purchase$/)
    const body = JSON.parse(init.body)
    expect(body).toMatchObject({
      email: 'buyer@example.com',
      type: 'subscription',
      phone: '08123456789',
      first_name: 'John',
      last_name: 'Doe',
      gender: 'Female',
      date_of_birth: '2000-02-02',
      location: 'Lagos, Nigeria',
      member_email: 'john@example.com',
    })
    expect(body.metadata).toEqual(
      expect.arrayContaining([
        { key: 'stripe_payment_intent', value: 'pi_1' },
        { key: 'order_id', value: 'ord_1' },
      ]),
    )
    expect(txn).toMatchObject({ status: 'SUCCESSFUL', referenceId: 'WHS-1000', transactionId: '91', currency: 'NGN' })
    expect(txn.meta).toMatchObject({ policyNumber: 'WHS-1000', endDate: '2026-02-13', confirmedBy: 'purchase' })
  })

  it('renews with only phone and policy number, after checking they belong together', async () => {
    const renewed = { data: { ...COMPLETED.data, meta: { ...COMPLETED.data.meta, type: 'renewal' } } }
    const { executor, planetTalk, healthPlans } = build(jest.fn().mockResolvedValue(respond(200, renewed)))
    await executor.execute(renewal(), 'pi_1')
    expect(healthPlans.findSubscriptionByPolicy).toHaveBeenCalledWith('WHS-1000')
    const body = JSON.parse(planetTalk.fetch.mock.calls[0][1].body)
    expect(body).toMatchObject({ type: 'renewal', phone: '08123456789', policy_number: 'WHS-1000' })
    expect(body.first_name).toBeUndefined()
  })

  it('refuses a renewal whose phone does not match the policy, without buying', async () => {
    const fetch = jest.fn()
    const { executor } = build(fetch, {
      byPolicy: jest.fn().mockResolvedValue({ ...SUB('2026-02-13'), phoneNumber: '2348000000000' }),
    })
    await expect(executor.execute(renewal(), 'pi_1')).rejects.toMatchObject({ retryable: false, statusCode: 422 })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('treats a buhibab refusal as final, with nothing bought', async () => {
    const refused = { message: 'This phone number already has a WellaHealth health plan', data: { status: 'failed' } }
    const { executor } = build(jest.fn().mockResolvedValue(respond(400, refused)))
    await expect(executor.execute(subscription(), 'pi_1')).rejects.toMatchObject({
      retryable: false,
      statusCode: 400,
      message: expect.stringMatching(/already has/),
    })
  })

  it('confirms a pending subscription from the phone lookup', async () => {
    const byPhone = jest.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(SUB('2026-02-13'))
    const { executor, alert } = build(jest.fn().mockResolvedValue(respond(200, { data: { id: 5, status: 'pending' } })), {
      byPhone,
    })
    const txn = await executor.execute(subscription(), 'pi_1')
    expect(byPhone).toHaveBeenCalledTimes(2)
    expect(txn).toMatchObject({ status: 'SUCCESSFUL', referenceId: 'WHS-1000', transactionId: '5' })
    expect(txn.meta).toMatchObject({ confirmedBy: 'lookup' })
    expect(alert.notify).toHaveBeenCalledWith(expect.any(String), 'warning')
  })

  it('confirms an unclear renewal only once the cover end has moved', async () => {
    const byPolicy = jest
      .fn()
      .mockResolvedValueOnce(SUB('2026-02-13')) // before purchase
      .mockResolvedValueOnce(SUB('2026-02-13')) // not yet
      .mockResolvedValueOnce(SUB('2026-03-13')) // renewed
    const { executor } = build(jest.fn().mockRejectedValue(new Error('socket hang up')), { byPolicy })
    const txn = await executor.execute(renewal(), 'pi_1')
    expect(txn.meta).toMatchObject({ endDate: '2026-03-13', confirmedBy: 'lookup' })
  })

  it('never retries an outcome it cannot confirm: pages ops and releases the hold', async () => {
    const { executor, alert, planetTalk } = build(jest.fn().mockResolvedValue(respond(502, { message: 'Bad gateway' })))
    await expect(executor.execute(subscription(), 'pi_1', 'ord_1')).rejects.toMatchObject({
      retryable: false,
      exhaustAttempts: true,
      statusCode: 502,
    })
    expect(planetTalk.fetch).toHaveBeenCalledTimes(1)
    expect(alert.notify).toHaveBeenCalledWith(expect.stringMatching(/outcome unknown.*ord_1/), 'critical')
  })

  it('does not count a completed response without a policy number as delivered unless confirmed', async () => {
    const { executor } = build(jest.fn().mockResolvedValue(respond(200, { data: { id: 6, status: 'completed' } })))
    await expect(executor.execute(subscription(), 'pi_1')).rejects.toMatchObject({ exhaustAttempts: true })
  })
})
