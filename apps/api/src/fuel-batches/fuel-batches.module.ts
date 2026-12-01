import { Module } from '@nestjs/common';
import { ActivityRecordsModule } from '../activity-records/activity-records.module';
import { AuditModule } from '../audit/audit.module';
import { EvidenceModule } from '../evidence/evidence.module';
import { EvidenceAssistantModule } from '../evidence-assistant/evidence-assistant.module';
import { FuelBatchAuditTrailService } from './fuel-batch-audit-trail.service';
import { FuelBatchesController } from './fuel-batches.controller';
import { FuelBatchesService } from './fuel-batches.service';

/**
 * Fuel batches: the review unit — an upload's package (phase3 design D9) and a
 * provider batch formed before the provider upload was retired (phase3 task
 * 9.8), read, decided and withdrawn alike, with its history and its rows.
 */
@Module({
  imports: [AuditModule, ActivityRecordsModule, EvidenceModule, EvidenceAssistantModule],
  controllers: [FuelBatchesController],
  providers: [FuelBatchesService, FuelBatchAuditTrailService],
})
export class FuelBatchesModule {}
