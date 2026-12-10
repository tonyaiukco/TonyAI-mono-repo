import { ForbiddenException } from '@nestjs/common';
import { Prisma } from '@tonyai/db';
import { errorBody } from '../common/api-error';
import { triggerRaise } from '../common/trigger-raise';
import { EmailUnavailableError } from '../auth/access-errors';

/** Keep a concurrent personnel revocation ordered with a staff operation. */
export async function requireStaff(tx: Prisma.TransactionClient, actorId: string): Promise<void> {
  try {
    await tx.$executeRaw`SELECT public.require_enabled_staff(${actorId}::uuid)`;
  } catch (err) {
    if (triggerRaise(err, ['P0001'])?.message === 'staff_required') {
      throw new ForbiddenException(errorBody('staff_required', 'TonyAI personnel access is required.'));
    }
    throw err;
  }
}

/** FOR UPDATE serializes personnel enrolment's profile FK with the customer invitation. */
export async function lockCustomerRecipient(tx: Prisma.TransactionClient, email: string, creatingStaffId?: string): Promise<string | null> {
  const [profile] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM profiles WHERE email = ${email} FOR UPDATE`;
  if (!profile) return null;
  if (profile.id === creatingStaffId) {
    throw new ForbiddenException(errorBody('first_customer_self_invitation_forbidden', 'Choose a separate customer account for the invitation.'));
  }
  if (await tx.platformStaff.findUnique({ where: { userId: profile.id }, select: { userId: true } })) {
    throw new EmailUnavailableError();
  }
  return profile.id;
}
