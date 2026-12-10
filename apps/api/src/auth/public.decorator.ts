import { SetMetadata } from '@nestjs/common';

export const IS_PUBLIC_KEY = 'isPublic';
export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);

/**
 * A route a person with several memberships may call before choosing one
 * (phase3 design D3): the account read and the caller's own preferences. It is
 * answered with no company scope at all; every other route refuses such a
 * request with `company_selection_required`.
 */
export const ALLOW_UNSELECTED_KEY = 'allowUnselectedMembership';
export const AllowUnselected = () => SetMetadata(ALLOW_UNSELECTED_KEY, true);

export const NOTICE_BOOTSTRAP_KEY = 'allowPendingNotice';
export const NoticeBootstrap = () => SetMetadata(NOTICE_BOOTSTRAP_KEY, true);

export const STAFF_ONLY_KEY = 'staffOnly';
export const StaffOnly = () => SetMetadata(STAFF_ONLY_KEY, true);
