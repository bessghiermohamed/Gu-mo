import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { getCurrentUser } from "@/lib/auth/service";
import { canCreateGroups } from "@/lib/auth/permissions";
import { fetchStudyGroups } from "@/lib/data-layer";
import { loadScopeContext } from "@/lib/auth/scope";
import { canWriteGroup } from "@/lib/auth/group-scope";

const isVercel = !!process.env.NEXT_PUBLIC_SUPABASE_URL;

const OUT_OF_SCOPE = "هذه المجموعة خارج نطاق صلاحياتك";

const isId = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;

/**
 * Server-side lookup of the year (and track) named by a create request, so a
 * forged body cannot pair an allowed specialty/track with a foreign year.
 * Returns the group's effective track, or null if the ids don't belong together.
 */
async function resolveNewGroupPlacement(
  specialtyId: number,
  academicYearId: number,
  trackId: number | null
): Promise<{ trackId: number | null } | null> {
  let year: { specialtyId: number; trackId: number | null } | null = null;
  let trackSpecialtyId: number | null = null;
  if (isVercel) {
    const supabase = await createSupabaseServerClient();
    const { data } = await supabase
      .from("academic_years").select("specialty_id, track_id").eq("id", academicYearId).maybeSingle();
    if (data) {
      year = { specialtyId: Number(data.specialty_id), trackId: data.track_id != null ? Number(data.track_id) : null };
    }
    if (trackId != null) {
      const { data: track } = await supabase
        .from("academic_tracks").select("specialty_id").eq("id", trackId).maybeSingle();
      trackSpecialtyId = track ? Number(track.specialty_id) : null;
    }
  } else {
    year = await db.academicYear.findUnique({
      where: { id: academicYearId }, select: { specialtyId: true, trackId: true },
    });
    if (trackId != null) {
      const track = await db.academicTrack.findUnique({ where: { id: trackId }, select: { specialtyId: true } });
      trackSpecialtyId = track?.specialtyId ?? null;
    }
  }
  if (!year || year.specialtyId !== specialtyId) return null;
  if (trackId != null && trackSpecialtyId !== specialtyId) return null;
  if (trackId != null && year.trackId != null && trackId !== year.trackId) return null;
  return { trackId: trackId ?? year.trackId };
}

export async function GET(req: NextRequest) {
  // fix أ.3/أ.4 (round 3): this endpoint used to trust the client's
  // specialtyId/yearId/trackId with NO auth — any logged-in student could
  // forge the URL and see every other specialty's groups. Now the scope is
  // derived SERVER-SIDE from the session:
  //   STUDENT  → always their own (specialty + year + track); if onboarding
  //              isn't complete they get an empty list + a hint flag.
  //   REPRESENTATIVE → their own specialty (and year if scoped).
  //   SPECIALTY_ADMIN → their own specialty only.
  //   OWNER → free browsing (manages everything).
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ error: "يجب تسجيل الدخول" }, { status: 401 });
  }
  const url = new URL(req.url);
  let specialtyId = url.searchParams.get("specialtyId");
  let academicYearId = url.searchParams.get("academicYearId");
  let trackId = url.searchParams.get("trackId");

  if (user.role === "STUDENT") {
    if (user.scopeAcademicYearId == null) {
      return NextResponse.json({ groups: [], needsOnboarding: true });
    }
    specialtyId = String(user.assignedSpecialtyId);
    academicYearId = String(user.scopeAcademicYearId);
    trackId = user.scopeTrackId != null ? String(user.scopeTrackId) : null;
  } else if (user.role === "REPRESENTATIVE" || user.role === "SPECIALTY_ADMIN") {
    specialtyId = String(user.assignedSpecialtyId);
    if (user.role === "REPRESENTATIVE" && user.scopeAcademicYearId != null) {
      academicYearId = String(user.scopeAcademicYearId);
    }
  }

  if (!specialtyId) return NextResponse.json({ groups: [] });
  try {
    const groups = await fetchStudyGroups(
      parseInt(specialtyId),
      academicYearId ? parseInt(academicYearId) : undefined,
      trackId ? parseInt(trackId) : undefined
    );
    return NextResponse.json({ groups });
  } catch (e) {
    return NextResponse.json({ groups: [] });
  }
}

export async function POST(req: NextRequest) {
  const user = await getCurrentUser();
  if (!user || !canCreateGroups(user)) {
    return NextResponse.json({ error: "غير مصرّح" }, { status: 403 });
  }
  try {
    const body = await req.json();
    let { specialtyId, academicYearId, trackId } = body;
    const { groupName, description } = body;
    if (!specialtyId || !academicYearId || !groupName?.trim()) {
      return NextResponse.json({ error: "specialtyId, academicYearId, groupName مطلوبة" }, { status: 400 });
    }
    if (user.role !== "OWNER") {
      // validate and write the SAME normalized values
      specialtyId = Number(specialtyId);
      academicYearId = Number(academicYearId);
      trackId = trackId == null ? null : Number(trackId);
      if (!isId(specialtyId) || !isId(academicYearId) || (trackId !== null && !isId(trackId))) {
        return NextResponse.json({ error: "معرّفات غير صالحة" }, { status: 400 });
      }
      const placement = await resolveNewGroupPlacement(specialtyId, academicYearId, trackId);
      const allowed = placement != null && canWriteGroup(
        user, "create",
        { id: null, specialtyId, academicYearId, trackId: placement.trackId },
        await loadScopeContext()
      );
      if (!allowed) return NextResponse.json({ error: OUT_OF_SCOPE }, { status: 403 });
    }
    if (isVercel) {
      const supabase = await createSupabaseServerClient();
      const { data, error } = await supabase.from("study_groups").insert({
        specialty_id: specialtyId, academic_year_id: academicYearId,
        track_id: trackId ?? null, group_name: groupName.trim(),
        description: description?.trim() ?? "",
      }).select().single();
      if (error) return NextResponse.json({ error: error.message }, { status: 500 });
      return NextResponse.json({ group: data });
    }
    const group = await db.studyGroup.create({
      data: {
        specialtyId, academicYearId, trackId: trackId ?? null,
        groupName: groupName.trim(), description: description?.trim() ?? "",
      },
    } as never);
    return NextResponse.json({ group });
  } catch (e) {
    return NextResponse.json({ error: `خطأ: ${(e as Error).message}` }, { status: 500 });
  }
}

export async function PATCH(req: NextRequest) {
  const user = await getCurrentUser();
  if (!user || !canCreateGroups(user)) {
    return NextResponse.json({ error: "غير مصرّح" }, { status: 403 });
  }
  try {
    const body = await req.json();
    const { id, groupName, description } = body;
    if (!id) return NextResponse.json({ error: "id مطلوب" }, { status: 400 });
    const name = groupName?.trim();
    if (groupName !== undefined && !name) {
      return NextResponse.json({ error: "اسم المجموعة لا يمكن أن يكون فارغاً" }, { status: 400 });
    }
    if (isVercel) {
      const supabase = await createSupabaseServerClient();
      const { data: group } = await supabase
        .from("study_groups")
        .select("id, specialty_id, academic_year_id, track_id, group_name, description")
        .eq("id", Number(id))
        .maybeSingle();
      if (!group) return NextResponse.json({ error: "المجموعة غير موجودة" }, { status: 404 });
      // scope check against the STORED row (request only supplies the id)
      if (user.role !== "OWNER" && !canWriteGroup(user, "update", {
        id: Number(group.id),
        specialtyId: Number(group.specialty_id),
        academicYearId: Number(group.academic_year_id),
        trackId: group.track_id != null ? Number(group.track_id) : null,
      }, await loadScopeContext())) {
        return NextResponse.json({ error: OUT_OF_SCOPE }, { status: 403 });
      }
      // duplicate guard (same specialty + same name, excluding this row)
      if (name && name !== group.group_name) {
        const { data: dup } = await supabase
          .from("study_groups")
          .select("id")
          .eq("specialty_id", group.specialty_id)
          .eq("group_name", name)
          .neq("id", Number(id))
          .maybeSingle();
        if (dup) {
          return NextResponse.json({ error: `المجموعة "${name}" موجودة مسبقاً في هذا التخصص` }, { status: 409 });
        }
      }
      const patch: Record<string, unknown> = {};
      if (name) patch.group_name = name;
      if (description !== undefined) patch.description = description.trim();
      const { data, error } = await supabase
        .from("study_groups")
        .update(patch)
        .eq("id", Number(id))
        .select()
        .single();
      if (error || !data) {
        return NextResponse.json({ error: `فشل التحديث: ${error?.message ?? "خطأ"}` }, { status: 500 });
      }
      return NextResponse.json({ group: data });
    }
    const group = await db.studyGroup.findUnique({ where: { id: Number(id) } });
    if (!group) return NextResponse.json({ error: "المجموعة غير موجودة" }, { status: 404 });
    if (user.role !== "OWNER" && !canWriteGroup(user, "update", group, await loadScopeContext())) {
      return NextResponse.json({ error: OUT_OF_SCOPE }, { status: 403 });
    }
    if (name && name !== group.groupName) {
      const dup = await db.studyGroup.findFirst({
        where: { specialtyId: group.specialtyId, academicYearId: group.academicYearId, groupName: name, id: { not: Number(id) } },
      });
      if (dup) {
        return NextResponse.json({ error: `المجموعة "${name}" موجودة مسبقاً في هذا التخصص` }, { status: 409 });
      }
    }
    const updated = await db.studyGroup.update({
      where: { id: Number(id) },
      data: { ...(name ? { groupName: name } : {}), ...(description !== undefined ? { description: description.trim() } : {}) },
    } as never);
    return NextResponse.json({ group: updated });
  } catch (e) {
    return NextResponse.json({ error: `خطأ: ${(e as Error).message}` }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  const user = await getCurrentUser();
  if (!user || !canCreateGroups(user)) {
    return NextResponse.json({ error: "غير مصرّح" }, { status: 403 });
  }
  const url = new URL(req.url);
  const id = url.searchParams.get("id");
  if (!id) return NextResponse.json({ error: "id مطلوب" }, { status: 400 });
  try {
    if (isVercel) {
      const supabase = await createSupabaseServerClient();
      const { data: grp } = await supabase.from("study_groups").select("id, specialty_id, academic_year_id, track_id").eq("id", parseInt(id)).maybeSingle();
      if (!grp) return NextResponse.json({ error: "المجموعة غير موجودة" }, { status: 404 });
      if (user.role !== "OWNER" && !canWriteGroup(user, "delete", {
        id: Number(grp.id),
        specialtyId: Number(grp.specialty_id),
        academicYearId: Number(grp.academic_year_id),
        trackId: grp.track_id != null ? Number(grp.track_id) : null,
      }, await loadScopeContext())) {
        return NextResponse.json({ error: OUT_OF_SCOPE }, { status: 403 });
      }
      const { data: cohortsInGroup } = await supabase.from("cohort_groups").select("id").eq("group_id", parseInt(id));
      if (cohortsInGroup && cohortsInGroup.length > 0) {
        return NextResponse.json({ error: `لا يمكن حذف المجموعة: ${cohortsInGroup.length} فوج بداخلها.` }, { status: 400 });
      }
      // round 5: clear dangling representative scopes pointing at this group
      await supabase.from("app_users").update({ scope_group_id: null }).eq("scope_group_id", parseInt(id));
      const { error } = await supabase.from("study_groups").delete().eq("id", parseInt(id));
      if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    } else {
      // round 5: local branch parity — it previously skipped the cohort guard
      // AND the scope check that the Supabase branch had.
      const grp = await db.studyGroup.findUnique({ where: { id: parseInt(id) }, select: { id: true, specialtyId: true, academicYearId: true, trackId: true } });
      if (!grp) return NextResponse.json({ error: "المجموعة غير موجودة" }, { status: 404 });
      if (user.role !== "OWNER" && !canWriteGroup(user, "delete", grp, await loadScopeContext())) {
        return NextResponse.json({ error: OUT_OF_SCOPE }, { status: 403 });
      }
      const inside = await db.cohortGroup.count({ where: { groupId: parseInt(id) } } as never);
      if (inside > 0) {
        return NextResponse.json({ error: `لا يمكن حذف المجموعة: ${inside} فوج بداخلها.` }, { status: 400 });
      }
      await db.appUser.updateMany({ where: { scopeGroupId: parseInt(id) } as never, data: { scopeGroupId: null } } as never);
      await db.studyGroup.delete({ where: { id: parseInt(id) } } as never);
    }
    return NextResponse.json({ ok: true, message: "تم حذف المجموعة" });
  } catch (e) {
    return NextResponse.json({ error: `خطأ: ${(e as Error).message}` }, { status: 500 });
  }
}
