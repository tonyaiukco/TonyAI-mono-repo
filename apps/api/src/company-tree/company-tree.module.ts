import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { AuthModule } from '../auth/auth.module';
import { SubsidiariesModule } from '../subsidiaries/subsidiaries.module';
import { UsersModule } from '../users/users.module';
import { CompanyTreeController } from './company-tree.controller';
import { CompanyTreeService } from './company-tree.service';

/** PR2 (items 23, 26): the shared Companies/Users tree. */
@Module({
  imports: [AuditModule, AuthModule, SubsidiariesModule, UsersModule],
  controllers: [CompanyTreeController],
  providers: [CompanyTreeService],
})
export class CompanyTreeModule {}
