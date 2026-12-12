import { BadRequestException, ConflictException, GoneException } from '@nestjs/common'
import { GiftOpenRegistrationService } from './gift-open-registration.service'
import { readGiftCampaignConfig } from './gift-campaign.config'
import { SUBMISSION_RECEIVED_MESSAGE } from './gift-campaign.service'

const ON = { GIFT_CAMPAIGN_ENABLED: 'true', GIFT_CAMPAIGN_OPEN_LINK: 'true', GIFT_CAMPAIGN_TERMS_VERSION: 'v1' }

const body = {
  senderName: 'Ada Obi',
  senderEmail: 'Ada@Example.com',
  senderPhone: '+447400123456',
  recipientName: 'Chinedu Obi',
  recipientPhone: '+2348031234567',
  declarationAccepted: true,
  termsAccepted: true,
  termsVersion: 'v1',
}

function setup(env: Record<string, string> = ON, createError?: unknown) {
  const config = readGiftCampaignConfig(env)
  const tx = {
    giftCampaignSubmission: {
      create: createError
        ? jest.fn().mockRejectedValue(createError)
        : jest.fn().mockImplementation(({ data }) => Promise.resolve({ id: 'sub-1', ...data })),
    },
    giftCampaignEvent: { create: jest.fn().mockResolvedValue({}) },
  }
  const prisma = {
    giftCampaignSubmission: { count: jest.fn().mockResolvedValue(0) },
    giftCampaignEvent: { create: jest.fn().mockResolvedValue({}) },
    $transaction: jest.fn().mockImplementation((fn: (t: typeof tx) => unknown) => fn(tx)),
  }
  const email = { sendGiftCampaignEmail: jest.fn().mockResolvedValue(true) }
  const svc = new GiftOpenRegistrationService(prisma as never, { config: () => config } as never, email as never)
  return { svc, prisma, tx, email, config }
}

describe('GiftOpenRegistrationService', () => {
  it('is open only when the campaign and the open link are both on', () => {
    expect(setup().svc.view().state).toBe('open')
    expect(setup({ ...ON, GIFT_CAMPAIGN_OPEN_LINK: 'false' }).svc.view().state).toBe('closed')
    expect(setup({ ...ON, GIFT_CAMPAIGN_ENABLED: 'false' }).svc.view().state).toBe('closed')
  })

  it('closes after the campaign end date', async () => {
    const { svc } = setup({ ...ON, GIFT_CAMPAIGN_ENDS_AT: '2020-01-01T00:00:00Z' })
    expect(svc.view().state).toBe('closed')
    await expect(svc.submit(body)).rejects.toBeInstanceOf(GoneException)
  })

  it('returns the page details without any customer data', () => {
    const v = setup().svc.view()
    expect(v).toMatchObject({ rewardNgn: 10000, termsVersion: 'v1', supportEmail: 'care@planettalk.com' })
    expect(v).not.toHaveProperty('sender')
  })

  it('creates an OPEN submission keyed on the sender phone, always waiting for review', async () => {
    const { svc, tx, email, config } = setup()
    const res = await svc.submit(body)
    expect(res).toEqual({ reference: expect.stringMatching(/^GFT-/), status: 'received', message: SUBMISSION_RECEIVED_MESSAGE })
    const data = tx.giftCampaignSubmission.create.mock.calls[0][0].data
    expect(data).toMatchObject({
      source: 'OPEN',
      openKey: `${config.campaignKey}:+447400123456`,
      senderEmail: 'ada@example.com',
      status: 'PENDING_VALIDATION',
      eligibilityResult: 'NEEDS_REVIEW',
      flags: ['APP_TOPUP_UNVERIFIED'],
    })
    expect(data).not.toHaveProperty('customerId')
    expect(data).not.toHaveProperty('entitlementId')
    expect(email.sendGiftCampaignEmail).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'submission_received', to: 'ada@example.com', firstName: 'Ada' }),
    )
  })

  it('flags duplicate recipients and repeat sender emails for the reviewer', async () => {
    const { svc, prisma, tx } = setup()
    prisma.giftCampaignSubmission.count.mockResolvedValue(1)
    await svc.submit({ ...body, recipientEmail: 'c@example.com' })
    expect(tx.giftCampaignSubmission.create.mock.calls[0][0].data.flags).toEqual([
      'APP_TOPUP_UNVERIFIED',
      'DUPLICATE_RECIPIENT_PHONE',
      'DUPLICATE_RECIPIENT_EMAIL',
      'REPEAT_SENDER',
    ])
  })

  it('refuses a second registration from the same phone (unique openKey)', async () => {
    const { svc, email } = setup(ON, Object.assign(new Error('unique'), { code: 'P2002' }))
    await expect(svc.submit(body)).rejects.toBeInstanceOf(ConflictException)
    expect(email.sendGiftCampaignEmail).not.toHaveBeenCalled()
  })

  it('rejects invalid input and stale terms', async () => {
    const { svc } = setup()
    await expect(svc.submit({ ...body, recipientPhone: '+447400000000' })).rejects.toBeInstanceOf(BadRequestException)
    await expect(svc.submit({ ...body, termsVersion: 'old' })).rejects.toBeInstanceOf(ConflictException)
  })
})
