import { Module } from '@nestjs/common';
import { ActivityRecordsModule } from '../activity-records/activity-records.module';
import { AuditModule } from '../audit/audit.module';
import { StorageModule } from '../storage/storage.module';
import { BulkMappingsController, BulkUploadsController } from './bulk-uploads.controller';
import { BulkMappingsService } from './bulk-mappings.service';
import { BulkUploadsService } from './bulk-uploads.service';
import { BulkPackageFormationService } from './package-formation.service';

/**
 * The generic bulk upload (phase3 design D9–D11): a stored draft, its
 * columns, values, preview and send into `bulk_rows`, and the organisation's
 * saved choices (`bulk_mappings`), and package formation (task 9.6) from the
 * staged rows (`package-seam.ts`, `package-formation.service.ts`).
 */
@Module({
  imports: [AuditModule, StorageModule, ActivityRecordsModule],
  controllers: [BulkUploadsController, BulkMappingsController],
  providers: [BulkUploadsService, BulkMappingsService, BulkPackageFormationService],
  exports: [BulkUploadsService],
})
export class BulkUploadsModule {}
