import { AnnualWaterController } from './annual-water';
import { CurrentDeclarationController } from './current-declaration';
import { DeclarationCellsController } from './declaration-cells';
import { YearClosureController } from './year-closure';
import { CalculationsModule } from '../calculations/calculations.module';
import { Module } from '@nestjs/common';
import { InventoryBoundariesController } from './inventory-boundaries.controller';
import { InventoryBoundariesService } from './inventory-boundaries.service';

/** LP3-04's write path: the boundary routes (W1, W13; E1–E9). */
@Module({
  imports: [CalculationsModule],
  controllers: [AnnualWaterController, InventoryBoundariesController, CurrentDeclarationController, DeclarationCellsController, YearClosureController],
  providers: [InventoryBoundariesService],
})
export class InventoryBoundaryModule {}
