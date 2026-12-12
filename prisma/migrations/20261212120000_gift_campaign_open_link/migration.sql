-- Gift campaign: open registration page for top-ups made in the PlanetTalk app.
-- Such submissions have no emailed link (entitlement) and no website customer.
ALTER TABLE "gift_campaign_submissions" ALTER COLUMN "entitlementId" DROP NOT NULL;
ALTER TABLE "gift_campaign_submissions" ALTER COLUMN "customerId" DROP NOT NULL;
ALTER TABLE "gift_campaign_submissions" ADD COLUMN "source" TEXT NOT NULL DEFAULT 'LINK';
ALTER TABLE "gift_campaign_submissions" ADD COLUMN "openKey" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "gift_campaign_submissions_openKey_key" ON "gift_campaign_submissions"("openKey");
