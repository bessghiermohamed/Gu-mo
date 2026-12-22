/// <reference types="bun-types" />
/**
 * Authorization tests for POST / PATCH / DELETE /api/groups.
 * All I/O is mocked — no database or network is touched.
 *
 *   bun test tests/groups-scope.test.ts                      (Prisma branch)
 *   TEST_BACKEND=supabase bun test tests/groups-scope.test.ts (Supabase branch)
 */
import { beforeEach, describe, expect, mock, test } from "bun:test";

const SUPABASE = process.env.TEST_BACKEND === "supabase";
if (SUPABASE) process.env.NEXT_PUBLIC_SUPABASE_URL = "http://supabase.invalid";
else delete process.env.NEXT_PUBLIC_SUPABASE_URL;

type Row = Record<string, any>;

// Institution 1: specialty 10 (tracks 100, 101), specialty 11. Institution 2: specialty 20.
const fixtures = (): Record<string, Row[]> => ({
  institution: [{ id: 1, nameAr: "A" }, { id: 2, nameAr: "B" }],
  specialty: [
    { id: 10, institutionId: 1, nameAr: "s10" },
    { id: 11, institutionId: 1, nameAr: "s11" },
    { id: 20, institutionId: 2, nameAr: "s20" },
  ],
  academicTrack: [{ id: 100, specialtyId: 10 }, { id: 101, specialtyId: 10 }, { id: 200, specialtyId: 20 }],
  academicYear: [
    { id: 1000, specialtyId: 10, trackId: 100, yearName: "y1" },
    { id: 1001, specialtyId: 10, trackId: 101, yearName: "y1-t101" },
    { id: 1002, specialtyId: 10, trackId: 100, yearName: "y2" },
    { id: 1100, specialtyId: 11, trackId: null, yearName: "y1-s11" },
    { id: 2000, specialtyId: 20, trackId: null, yearName: "y1-s20" },
  ],
  studyGroup: [
    { id: 1, specialtyId: 10, academicYearId: 1000, trackId: 100, groupName: "g1" },
    { id: 2, specialtyId: 10, academicYearId: 1000, trackId: 100, groupName: "g2" },
    { id: 3, specialtyId: 10, academicYearId: 1001, trackId: 101, groupName: "g3" },
    { id: 4, specialtyId: 10, academicYearId: 1002, trackId: 100, groupName: "g4" },
    { id: 5, specialtyId: 11, academicYearId: 1100, trackId: null, groupName: "g5" },
    { id: 6, specialtyId: 20, academicYearId: 2000, trackId: null, groupName: "g6" },
  ],
  cohortGroup: [{ id: 500, specialtyId: 10, academicYearId: 1000, groupId: 1, trackId: 100, groupName: "c1" }],
  appUser: [],
});

let data = fixtures();
let writes: { op: string; table: string }[] = [];
let currentUser: Row | null = null;

// ---- fake Prisma ----
const model = (name: string) => ({
  findMany: async () => data[name],
  findUnique: async ({ where }: Row) => data[name].find((r) => r.id === where.id) ?? null,
  findFirst: async () => null,
  count: async ({ where }: Row) => data[name].filter((r) => r.groupId === where.groupId).length,
  create: async ({ data: d }: Row) => (writes.push({ op: "create", table: name }), d),
  update: async ({ data: d }: Row) => (writes.push({ op: "update", table: name }), d),
  updateMany: async () => (writes.push({ op: "updateMany", table: name }), { count: 0 }),
  delete: async () => (writes.push({ op: "delete", table: name }), {}),
});
const db = Object.fromEntries(Object.keys(fixtures()).map((n) => [n, model(n)]));

// ---- fake Supabase (only the query shapes the route and scope.ts use) ----
const TABLES: Record<string, string> = {
  institutions: "institution", specialties: "specialty", academic_tracks: "academicTrack",
  academic_years: "academicYear", study_groups: "studyGroup", cohort_groups: "cohortGroup", app_users: "appUser",
};
const snake = (r: Row) =>
  Object.fromEntries(Object.entries(r).map(([k, v]) => [k.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase()), v]));

function from(table: string) {
  const name = TABLES[table];
  const filters: ((r: Row) => boolean)[] = [];
  let op = "select";
  const rows = () => data[name].map(snake).filter((r) => filters.every((f) => f(r)));
  const run = (single: boolean) => {
    if (op === "select") return { data: single ? rows()[0] ?? null : rows(), error: null };
    writes.push({ op, table: name });
    return { data: {}, error: null };
  };
  const q: Row = {
    select: () => q,
    eq: (k: string, v: unknown) => (filters.push((r) => r[k] === v), q),
    neq: (k: string, v: unknown) => (filters.push((r) => r[k] !== v), q),
    insert: () => ((op = "create"), q),
    update: () => ((op = "update"), q),
    delete: () => ((op = "delete"), q),
    maybeSingle: async () => run(true),
    single: async () => run(true),
    then: (ok: any, fail: any) => Promise.resolve(run(false)).then(ok, fail),
  };
  return q;
}

mock.module("@/lib/db", () => ({ db }));
mock.module("@/lib/supabase/server", () => ({ createSupabaseServerClient: async () => ({ from }) }));
mock.module("@/lib/auth/service", () => ({ getCurrentUser: async () => currentUser }));
mock.module("@/lib/data-layer", () => ({ fetchStudyGroups: async () => [] }));

const { POST, PATCH, DELETE } = await import("@/app/api/groups/route");

const user = (role: string, extra: Row = {}): Row => ({
  id: 7, role, assignedSpecialtyId: 10,
  scopeInstitutionId: null, scopeSpecialtyId: null, scopeAcademicYearId: null,
  scopeTrackId: null, scopeGroupId: null, scopeCohortGroupId: null, ...extra,
});

const OWNER = user("OWNER");
const ADMIN = user("SPECIALTY_ADMIN", { scopeInstitutionId: 1, scopeSpecialtyId: 10 });
const TRACK_ADMIN = user("SPECIALTY_ADMIN", { scopeSpecialtyId: 10, scopeTrackId: 100 });
const INSTITUTION_REP = user("REPRESENTATIVE", { scopeInstitutionId: 1 });
const YEAR_REP = user("REPRESENTATIVE", { scopeSpecialtyId: 10, scopeAcademicYearId: 1000 });
const GROUP_REP = user("REPRESENTATIVE", { scopeSpecialtyId: 10, scopeAcademicYearId: 1000, scopeGroupId: 1 });
const COHORT_REP = user("REPRESENTATIVE", { scopeCohortGroupId: 500 });
const UNSCOPED_REP = user("REPRESENTATIVE");

const req = (method: string, body?: Row, query = "") =>
  new Request(`http://test/api/groups${query}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) }) as any;

const create = (specialtyId: unknown, academicYearId: unknown, trackId: unknown = null) =>
  POST(req("POST", { specialtyId, academicYearId, trackId, groupName: "new" }));
const rename = (id: number, extra: Row = {}) => PATCH(req("PATCH", { id, groupName: "renamed", ...extra }));
const remove = (id: number) => DELETE(req("DELETE", undefined, `?id=${id}`));

async function allowed(u: Row, call: () => Promise<Response>) {
  currentUser = u;
  expect((await call()).status).toBe(200);
  expect(writes.length).toBeGreaterThan(0);
}
async function denied(u: Row | null, call: () => Promise<Response>, status = 403) {
  currentUser = u;
  expect((await call()).status).toBe(status);
  expect(writes).toEqual([]);
}

beforeEach(() => { data = fixtures(); writes = []; currentUser = null; });

describe(`/api/groups scope (${SUPABASE ? "supabase" : "prisma"})`, () => {
  test("anonymous and students are rejected", async () => {
    for (const u of [null, user("STUDENT")]) {
      await denied(u, () => create(10, 1000));
      await denied(u, () => rename(1));
      await denied(u, () => remove(2));
    }
  });

  test("owner keeps global access", async () => {
    await allowed(OWNER, () => create(20, 2000));
    await allowed(OWNER, () => rename(6));
    await allowed(OWNER, () => remove(6));
  });

  test("specialty admin: inside specialty", async () => {
    await allowed(ADMIN, () => create(10, 1001, 101));
    await allowed(ADMIN, () => create("10", "1000"));
    await allowed(ADMIN, () => rename(3));
    await allowed(ADMIN, () => remove(2));
  });

  test("specialty admin: other specialty / institution", async () => {
    for (const [s, y] of [[11, 1100], [20, 2000]]) await denied(ADMIN, () => create(s, y));
    for (const id of [5, 6]) {
      await denied(ADMIN, () => rename(id));
      await denied(ADMIN, () => remove(id));
    }
  });

  test("track-scoped admin cannot touch another track", async () => {
    await allowed(TRACK_ADMIN, () => create(10, 1002));
    await denied((writes = [], TRACK_ADMIN), () => create(10, 1001));
    await denied(TRACK_ADMIN, () => rename(3));
    await denied(TRACK_ADMIN, () => remove(3));
  });

  test("forged ids in create are rejected", async () => {
    await denied(ADMIN, () => create(10, 2000));       // foreign year
    await denied(ADMIN, () => create(10, 1000, 200));  // foreign track
    await denied(ADMIN, () => create(10, 1000, 101));  // track != year's track
    await denied(TRACK_ADMIN, () => create(10, 1001, 100)); // own track, other track's year
    await denied(ADMIN, () => create(10, 9999));       // unknown year
    await denied(ADMIN, () => create("10abc", 1000), 400);
  });

  test("extra scope fields in PATCH body are ignored", async () => {
    await denied(ADMIN, () => rename(6, { specialtyId: 10, academicYearId: 1000 }));
  });

  test("institution representative stays inside the institution", async () => {
    await allowed(INSTITUTION_REP, () => create(11, 1100));
    await allowed(INSTITUTION_REP, () => rename(5));
    writes = [];
    await denied(INSTITUTION_REP, () => create(20, 2000));
    await denied(INSTITUTION_REP, () => rename(6));
    await denied(INSTITUTION_REP, () => remove(6));
  });

  test("year representative stays inside the year", async () => {
    await allowed(YEAR_REP, () => create(10, 1000, 100));
    await allowed(YEAR_REP, () => rename(2));
    await allowed(YEAR_REP, () => remove(2));
    writes = [];
    await denied(YEAR_REP, () => create(10, 1002));
    await denied(YEAR_REP, () => rename(4));
    await denied(YEAR_REP, () => remove(4));
  });

  test("group representative may only rename their own group", async () => {
    await allowed(GROUP_REP, () => rename(1));
    writes = [];
    await denied(GROUP_REP, () => rename(2));
    await denied(GROUP_REP, () => create(10, 1000));
    await denied(GROUP_REP, () => remove(1));
    await denied(GROUP_REP, () => remove(2));
  });

  test("cohort and unscoped representatives cannot write groups", async () => {
    for (const u of [COHORT_REP, UNSCOPED_REP]) {
      await denied(u, () => create(10, 1000));
      await denied(u, () => rename(1));
      await denied(u, () => remove(2));
    }
  });
});
