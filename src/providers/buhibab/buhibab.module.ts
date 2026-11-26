import { Module } from '@nestjs/common'
import { PlanetTalkService } from './planettalk.service'
import { PlanetTalkCatalogController } from './planettalk-catalog.controller'
import { HealthcareService } from './healthcare.service'
import { HealthPlanService } from './health-plan.service'
import { HealthcareCatalogController } from './healthcare-catalog.controller'
import { VoucherService } from './voucher.service'
import { VoucherCatalogController } from './voucher-catalog.controller'

@Module({
  controllers: [PlanetTalkCatalogController, HealthcareCatalogController, VoucherCatalogController],
  providers: [PlanetTalkService, HealthcareService, HealthPlanService, VoucherService],
  exports: [PlanetTalkService, HealthcareService, HealthPlanService, VoucherService],
})
export class BuhibabModule {}
