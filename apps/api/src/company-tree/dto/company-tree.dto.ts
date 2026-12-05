import { Type } from 'class-transformer';
import { IsIn, IsUUID, ValidateNested } from 'class-validator';
import type { MoveTreeNodeRequest, RetireTreeNodeRequest } from '@tonyai/shared-types';

class TreeTargetDto {
  @IsIn(['company', 'location'])
  kind!: 'company' | 'location';

  @IsUUID()
  id!: string;
}

/** POST /api/v1/company-tree/move (PR2). */
export class MoveTreeNodeDto implements MoveTreeNodeRequest {
  @ValidateNested()
  @Type(() => TreeTargetDto)
  target!: TreeTargetDto;

  @IsUUID()
  newParentId!: string;
}

/** POST /api/v1/company-tree/retire (PR2). */
export class RetireTreeNodeDto implements RetireTreeNodeRequest {
  @ValidateNested()
  @Type(() => TreeTargetDto)
  target!: TreeTargetDto;
}
