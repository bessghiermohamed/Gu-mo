/**
 * Study-group write authorization (POST / PATCH / DELETE on /api/groups).
 *
 * The group is expressed as a virtual lowest-rank scope and checked with
 * scopeContains(), so institution / specialty / track / year / group /
 * sub-group limits follow the single source of truth in scope.ts.
 * The target MUST be built from server-side data for existing groups,
 * never from the request body.
 */
import { canManageRoles } from "@/lib/auth/permissions";
import { scopeChainOf, scopeContains, type ScopeContext, type ScopedUserLike } from "@/lib/auth/scope";

export type GroupWriteAction = "create" | "update" | "delete";

export interface GroupTarget {
  /** null for a group that does not exist yet */
  id: number | null;
  specialtyId: number;
  academicYearId: number;
  trackId: number | null;
}

export function canWriteGroup(
  user: ScopedUserLike,
  action: GroupWriteAction,
  target: GroupTarget,
  ctx: ScopeContext
): boolean {
  if (user.role === "OWNER") return true;
  // A representative with no scope field at all has no authority (fail closed).
  if (!canManageRoles(user)) return false;
  // Unknown specialty (bad id or degraded context) → deny.
  const specialty = ctx.specialties.get(target.specialtyId);
  if (!specialty) return false;

  // Deleting requires a scope ABOVE the group: DELETE clears scope_group_id,
  // which would widen a group-scoped supervisor to their whole year.
  if (action === "delete" && scopeChainOf(user, ctx).groupId != null) return false;

  return scopeContains(
    user,
    {
      id: -1,
      role: "STUDENT",
      assignedSpecialtyId: target.specialtyId,
      scopeInstitutionId: specialty.institutionId,
      scopeSpecialtyId: target.specialtyId,
      scopeAcademicYearId: target.academicYearId,
      scopeTrackId: target.trackId,
      scopeGroupId: target.id,
    },
    ctx
  );
}
