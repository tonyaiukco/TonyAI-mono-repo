import { HttpException, Injectable, type CallHandler, type ExecutionContext, type NestInterceptor } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { can } from '@tonyai/shared-types';
import { concatMap, type Observable } from 'rxjs';
import { isBulkChoicesPost, routeGroup } from '../common/runtime-limits';
import { PrismaService } from '../prisma/prisma.service';
import { AccessChangedError } from './access-errors';
import { membershipKey, resolveAccess, type ResolvedAccess } from './auth.guard';
import type { RequestUser } from './auth.types';
import { readAuthoritySnapshot } from './company-authority';
import { ALLOW_UNSELECTED_KEY, IS_PUBLIC_KEY, STAFF_ONLY_KEY } from './public.decorator';

/** Whether `now` still holds everything `then` gave: the role, the companies and the open categories. */
function stillHolds(now: ResolvedAccess, then: RequestUser): boolean {
  if (now.role !== then.role || membershipKey(now.membership) !== membershipKey(then.membership)) return false;
  // The organisation is the scope: a company deleted meanwhile is no loss of it.
  if (can(then.role, 'scope.organisation')) return true;
  const companies = new Set(now.accessibleSubsidiaryIds);
  return then.accessibleSubsidiaryIds.every((id) => companies.has(id)
    && (then.categoryGrants?.[id] ?? []).every((category) => now.categoryGrants?.[id]?.includes(category)));
}

/**
 * A read is answered only while the scope it was let in on still stands
 * (LP4-10, change 01; Codex review round 3, F26). The guard resolves the scope
 * first and the reads come later: a company that left the scope in between —
 * moved, the assignment withdrawn, a category closed — would be answered with
 * what it was renamed to or recorded since, which the person could at no
 * moment read. The scope is resolved once more when the answer is ready, and
 * one that lost anything refuses the read with 409 `access_changed`; asked
 * again, the read is of the scope that is left. One that grew answers.
 *
 * Here rather than in each read: every scoped read takes its scope from the
 * request, and a read added later is covered with the rest. Writes are not
 * covered here: the record writes and the bulk steps judge their scope under
 * their own locks; the account's own
 * routes (`AllowUnselected`) read their scope themselves.
 *
 * Registered last of the global interceptors (`configureApp`): the request
 * keeps its capacity permit while this reads, and is logged as answered only
 * once it is.
 */
@Injectable()
export class ScopeStandsInterceptor implements NestInterceptor {
  constructor(private readonly reflector: Reflector, private readonly prisma: PrismaService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const { method, path, user } = context.switchToHttp().getRequest<{ method: string; path: string; user?: RequestUser }>();
    const reads = ['GET', 'HEAD'].includes(method) || (routeGroup(method, path) === 'READ' && !isBulkChoicesPost(method, path));
    const own = [IS_PUBLIC_KEY, STAFF_ONLY_KEY, ALLOW_UNSELECTED_KEY].some((key) => this.reflector.getAllAndOverride<boolean>(key, [context.getHandler(), context.getClass()]));
    if (!reads || own || !user) return next.handle();
    return next.handle().pipe(concatMap(async (answer: unknown) => {
      await this.confirm(user);
      return answer;
    }));
  }

  private async confirm(user: RequestUser): Promise<void> {
    if (!user.organisationId) return; // no scope to lose
    const snapshot = await readAuthoritySnapshot(this.prisma, user.id, user.organisationId);
    // The membership itself ended: a person with no company is let in by it alone.
    if (snapshot.role === null) throw new AccessChangedError();
    let now: ResolvedAccess;
    try {
      now = resolveAccess(snapshot, membershipKey(user.membership), { allowUnselected: true });
    } catch (error) {
      if (error instanceof HttpException) throw new AccessChangedError();
      throw error;
    }
    if (!stillHolds(now, user)) throw new AccessChangedError();
  }
}
