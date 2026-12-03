import { ConflictException } from '@nestjs/common';
import { errorBody } from '../common/api-error';

export class HandoverRevisionConflict extends ConflictException {
  constructor(currentRevision?: number) {
    super(errorBody('handover_revision_conflict', 'The work assignment has changed.', currentRevision === undefined ? undefined : { currentRevision }));
  }
}

export class HandoverRecipientIneligible extends ConflictException {
  constructor() {
    super(errorBody('handover_recipient_ineligible', 'The selected operator cannot complete this work.'));
  }
}
