import { Module } from '@nestjs/common';
import { SubsidiariesController } from './subsidiaries.controller';
import { SubsidiariesService } from './subsidiaries.service';
import { NetworkGasCompositionsController } from './network-gas-compositions.controller';
import { NetworkGasCompositionsService } from './network-gas-compositions.service';
import { LocationsModule } from '../locations/locations.module';
import { AuthModule } from '../auth/auth.module';
import { CalculationsModule } from '../calculations/calculations.module';
import { StorageModule } from '../storage/storage.module';
import { CompanyLogosController } from './company-logos.controller';
import { CompanyLogosService } from './company-logos.service';

@Module({
  // AuthModule: `AccessAdminService`, the only writer of grants (a child
  // company's creator is granted it). CalculationsModule: the factor library's
  // coverage, for the geography rule (inc26-group-tree).
  // StorageModule: the company logo's bucket (Phase 3, item 08).
  imports: [LocationsModule, AuthModule, CalculationsModule, StorageModule],
  // calc-engine-v2-1-conformance: a company's network gas composition.
  controllers: [SubsidiariesController, NetworkGasCompositionsController, CompanyLogosController],
  providers: [SubsidiariesService, NetworkGasCompositionsService, CompanyLogosService],
  // PR2: the company tree moves a company through the same placement rules.
  exports: [SubsidiariesService],
})
export class SubsidiariesModule {}
