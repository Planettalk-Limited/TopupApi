import { Global, Module } from '@nestjs/common'
import { PrismaService } from './prisma.service'
import { AlertService } from './alert.service'
import { CustomerEmailService } from './customer-email.service'
import { GaMeasurementProtocolService } from './ga-measurement-protocol.service'
import { RedisService } from './redis.service'
import { LoginLockoutService } from './login-lockout.service'

@Global()
@Module({
  providers: [PrismaService, AlertService, CustomerEmailService, RedisService, GaMeasurementProtocolService, LoginLockoutService],
  exports: [PrismaService, AlertService, CustomerEmailService, RedisService, GaMeasurementProtocolService, LoginLockoutService],
})
export class CommonModule {}
