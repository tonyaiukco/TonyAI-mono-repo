import type { HandoverTransferRefusal } from '@tonyai/shared-types';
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

export class HandoverTransferRefused extends ConflictException {
  constructor(cause: HandoverTransferRefusal) {
    super(errorBody('handover_transfer_refused', 'This work does not qualify for a reasoned transfer.', { cause }));
  }
}
