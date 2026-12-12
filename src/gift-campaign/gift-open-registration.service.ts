// Open registration page for the gift campaign: customers who topped up in the PlanetTalk
// app (which this API never sees) register their nominee at /gift, with no emailed link.
// Nothing here proves a top-up happened, so every case is flagged APP_TOPUP_UNVERIFIED and
// waits for a reviewer, who checks the sender's app number against app top-ups before
// approving. The voucher is only ever bought by an admin (GiftVoucherIssuerService).
import { BadRequestException, ConflictException, GoneException, Injectable } from '@nestjs/common'
import { Prisma } from '@prisma/client'
import { PrismaService } from '../common/prisma.service'
import { CustomerEmailService } from '../common/customer-email.service'
import { GiftEntitlementService } from './gift-entitlement.service'
import { newSubmissionReference } from './gift-token'
import { validateSubmission, type GiftFlag, type SubmissionInput } from './gift-submission'
import { SUBMISSION_RECEIVED_MESSAGE } from './gift-campaign.service'

export type OpenPageState = 'open' | 'closed'

const ALREADY_REGISTERED = 'This phone number has already been registered for the gift campaign'

@Injectable()
export class GiftOpenRegistrationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly entitlements: GiftEntitlementService,
    private readonly email: CustomerEmailService,
  ) {}

  stateNow(now = new Date()): OpenPageState {
    const c = this.entitlements.config()
    if (!c.enabled || !c.openLinkEnabled) return 'closed'
    if (c.startsAt && now < c.startsAt) return 'closed'
    if (c.endsAt && now > c.endsAt) return 'closed'
    return 'open'
  }

  /** GET /gift-campaign/open — the same shape as a link view, minus link-only fields. */
  view() {
    const c = this.entitlements.config()
    return {
      state: this.stateNow(),
      campaignEndsAt: c.endsAt?.toISOString() ?? null,
      rewardGbp: c.rewardGbp,
      rewardNgn: c.voucherAmountNgn,
      termsVersion: c.termsVersion,
      termsUrl: c.termsUrl,
      privacyUrl: c.privacyUrl,
      supportEmail: c.supportEmail,
    }
  }

  /** POST /gift-campaign/open/submission */
  async submit(input: SubmissionInput) {
    if (this.stateNow() !== 'open') throw new GoneException('This campaign is no longer available')
    const config = this.entitlements.config()

    const checked = validateSubmission(input)
    if (!checked.ok) throw new BadRequestException(checked.errors)
    const s = checked.value
    if (s.termsVersion !== config.termsVersion) {
      throw new ConflictException('The campaign terms have been updated. Please reload the page and review them.')
    }

    const openKey = `${config.campaignKey}:${s.senderPhone}`
    const sameCampaign = { campaignKey: config.campaignKey }
    const [samePhone, sameEmail, sameSenderEmail] = await Promise.all([
      this.prisma.giftCampaignSubmission.count({ where: { ...sameCampaign, recipientPhone: s.recipientPhone } }),
      s.recipientEmail
        ? this.prisma.giftCampaignSubmission.count({ where: { ...sameCampaign, recipientEmail: s.recipientEmail } })
        : Promise.resolve(0),
      this.prisma.giftCampaignSubmission.count({ where: { ...sameCampaign, senderEmail: s.senderEmail } }),
    ])
    const flags: GiftFlag[] = ['APP_TOPUP_UNVERIFIED']
    if (samePhone > 0) flags.push('DUPLICATE_RECIPIENT_PHONE')
    if (sameEmail > 0) flags.push('DUPLICATE_RECIPIENT_EMAIL')
    if (sameSenderEmail > 0) flags.push('REPEAT_SENDER')
    if (s.recipientPhone === s.senderPhone) flags.push('RECIPIENT_IS_SENDER')

    const now = new Date()
    let created: { id: string; reference: string }
    try {
      created = await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
        const submission = await tx.giftCampaignSubmission.create({
          data: {
            reference: newSubmissionReference(),
            campaignKey: config.campaignKey,
            source: 'OPEN',
            openKey,
            senderName: s.senderName,
            senderEmail: s.senderEmail,
            senderPhone: s.senderPhone,
            recipientName: s.recipientName,
            recipientPhone: s.recipientPhone,
            recipientEmail: s.recipientEmail,
            relationship: s.relationship,
            preferredContact: s.preferredContact,
            declarationAcceptedAt: now,
            termsVersion: config.termsVersion,
            termsAcceptedAt: now,
            status: 'PENDING_VALIDATION',
            flags,
            eligibilityResult: 'NEEDS_REVIEW',
          },
        })
        await tx.giftCampaignEvent.create({
          data: {
            submissionId: submission.id,
            type: 'SUBMITTED',
            toStatus: 'SUBMITTED',
            note: 'Open registration page (PlanetTalk app top-up)',
            actorType: 'CUSTOMER',
          },
        })
        await tx.giftCampaignEvent.create({
          data: {
            submissionId: submission.id,
            type: 'STATUS_CHANGED',
            fromStatus: 'SUBMITTED',
            toStatus: 'PENDING_VALIDATION',
            note: `Automated checks flagged: ${flags.join(', ')}`,
            actorType: 'SYSTEM',
          },
        })
        return { id: submission.id, reference: submission.reference }
      })
    } catch (err) {
      if ((err as { code?: string })?.code === 'P2002') throw new ConflictException(ALREADY_REGISTERED)
      throw err
    }

    const sent = await this.email.sendGiftCampaignEmail({
      kind: 'submission_received',
      to: s.senderEmail,
      firstName: s.senderName.split(' ')[0],
      reference: created.reference,
      rewardNgn: config.voucherAmountNgn,
    })
    try {
      await this.prisma.giftCampaignEvent.create({
        data: {
          submissionId: created.id,
          type: sent ? 'NOTIFICATION_SENT' : 'NOTIFICATION_FAILED',
          channel: 'email',
          note: 'submission_received',
          actorType: 'SYSTEM',
        },
      })
    } catch {
      // best effort, as in GiftCampaignService
    }

    return { reference: created.reference, status: 'received' as const, message: SUBMISSION_RECEIVED_MESSAGE }
  }
}
