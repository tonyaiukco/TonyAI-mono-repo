import { Module } from '@nestjs/common';
import { OrganisationController } from './organisation.controller';
import { OrganisationCreationService } from './organisation-creation.service';
import { OrganisationService } from './organisation.service';
import { OrganisationsController } from './organisations.controller';

@Module({
  controllers: [OrganisationController, OrganisationsController],
  providers: [OrganisationService, OrganisationCreationService],
  // Exported for the live reports' methodology text (the stored approach).
  exports: [OrganisationService],
})
export class OrganisationModule {}
