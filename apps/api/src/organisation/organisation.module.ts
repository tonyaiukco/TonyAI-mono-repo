import { StaffOrganisationsService } from './staff-organisations.service';
import { StaffOrganisationsController } from './staff-organisations.controller';
import { UsersModule } from '../users/users.module';
import { Module } from '@nestjs/common';
import { OrganisationController } from './organisation.controller';
import { OrganisationCreationService } from './organisation-creation.service';
import { OrganisationService } from './organisation.service';
import { OrganisationsController } from './organisations.controller';

@Module({
  imports: [UsersModule],
  controllers: [StaffOrganisationsController, OrganisationController, OrganisationsController],
  providers: [StaffOrganisationsService, OrganisationService, OrganisationCreationService],
  // Exported for the live reports' methodology text (the stored approach).
  exports: [OrganisationService],
})
export class OrganisationModule {}
