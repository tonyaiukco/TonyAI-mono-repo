import { Transform, Type } from 'class-transformer';
import { IsIn, IsString, Matches, ValidateNested } from 'class-validator';
import { ID_SHAPE_MESSAGE, lowercaseUuid, UUID_SHAPE } from '../../common/parse-uuid-param.pipe';
import type { MoveTreeNodeRequest, RetireTreeNodeRequest } from '@tonyai/shared-types';

class TreeTargetDto {
  @IsIn(['company', 'location'])
  kind!: 'company' | 'location';

  // The shape, not RFC 4122's version bits: the seed's fixed ids are not
  // version-conformant (`ParseUuidParamPipe` says why).
  @Transform(lowercaseUuid)
  @IsString()
  @Matches(UUID_SHAPE, { message: ID_SHAPE_MESSAGE })
  id!: string;
}

/** POST /api/v1/company-tree/move (PR2). */
export class MoveTreeNodeDto implements MoveTreeNodeRequest {
  @ValidateNested()
  @Type(() => TreeTargetDto)
  target!: TreeTargetDto;

  // The shape, not RFC 4122's version bits: the seed's fixed ids are not
  // version-conformant (`ParseUuidParamPipe` says why).
  @Transform(lowercaseUuid)
  @IsString()
  @Matches(UUID_SHAPE, { message: ID_SHAPE_MESSAGE })
  newParentId!: string;
}

/** POST /api/v1/company-tree/retire (PR2). */
export class RetireTreeNodeDto implements RetireTreeNodeRequest {
  @ValidateNested()
  @Type(() => TreeTargetDto)
  target!: TreeTargetDto;
}
