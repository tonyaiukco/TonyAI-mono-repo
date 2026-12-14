import { DashboardController } from './dashboard.controller';
import { DashboardService } from './dashboard.service';
import { DashboardClock } from './dashboard-evaluation';
import { Module } from '@nestjs/common';
import { EmissionsController } from './emissions.controller';
import { EmissionsService } from './emissions.service';

@Module({
  controllers: [EmissionsController, DashboardController],
  providers: [EmissionsService, DashboardService, DashboardClock],
  exports: [EmissionsService], // reused by TargetsModule for progress computation
})
export class EmissionsModule {}
