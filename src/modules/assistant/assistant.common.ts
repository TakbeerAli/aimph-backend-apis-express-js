import { z } from 'zod';
import type { AuthUser } from '../../common/middleware/auth.js';
import { formatAdmissionNo } from '../../common/utils/schoolCodes.js';
import { SchoolClass } from '../classes/classes.model.js';
import { Student } from '../students/students.model.js';
import { listStudents } from '../students/students.service.js';

/* Shared by the assistant's tools: reading arguments, class names and finding one student. */

export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export type Args = Record<string, unknown>;

export const str = (description: string) => ({ type: 'string', description });
export const ymd = z.iso.date();
export const ym = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
export const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

/** One of the allowed values; undefined for anything else (models send "", "all" …). */
export function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  const wanted = text(value).toUpperCase();
  return allowed.find((a) => a === wanted);
}

/** from/to dates; an empty one becomes the default. */
export function periodArg(
  args: Args,
  defaults: { from: string; to: string },
): { from: string; to: string } | { error: string } {
  const from = text(args.from) || defaults.from;
  const to = text(args.to) || (from > defaults.to ? from : defaults.to);
  if (!ymd.safeParse(from).success || !ymd.safeParse(to).success) {
    return { error: 'from and to must be YYYY-MM-DD' };
  }
  return from > to ? { error: 'from must not be after to' } : { from, to };
}

/* ---------- Class / section names ---------- */

export interface Place {
  label: string;
  classId: string;
  sectionId?: string;
}

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/\bclass\b|\bgrade\b|\bsection\b/g, '')
    .replace(/[\s_-]+/g, '');

/** "Class 5", "5-A", "5a", "Nursery A" → a class or one of its sections. */
async function findPlace(name: string): Promise<Place | null> {
  const wanted = norm(name);
  if (!wanted) return null;
  const classes = await SchoolClass.find({ isActive: true }, { name: 1, shortName: 1, sections: 1 })
    .sort({ sortOrder: 1 })
    .lean();
  for (const c of classes) {
    const names = [c.name, c.shortName].filter(Boolean).map((n) => norm(n as string));
    if (names.includes(wanted)) return { label: c.name, classId: c._id };
    for (const s of c.sections.filter((x) => x.isActive)) {
      if (names.some((n) => n + norm(s.name) === wanted)) {
        return { label: `${c.name}-${s.name}`, classId: c._id, sectionId: s._id };
      }
    }
  }
  return null;
}

/** The class or section in `args.class`: none named, found, or an error for the model. */
export async function placeArg(args: Args): Promise<{ place: Place | null } | { error: string }> {
  const name = text(args.class);
  if (!name) return { place: null };
  const place = await findPlace(name);
  return place
    ? { place }
    : { error: `No class or section called "${name}". Ask the user to check the class name.` };
}

/** The filter the services take for a class or one of its sections. */
export const placeFilter = (place: Place | null): { classId?: string; sectionId?: string } =>
  !place ? {} : place.sectionId ? { sectionId: place.sectionId } : { classId: place.classId };

/* ---------- One student ---------- */

/** "APS&C-1046", "AMPH-1046" or "1046" → 1046. */
const admissionNumber = (query: string): number | null => {
  const digits = /^(?:aps&c|amph)?\s*-?\s*(\d{1,6})$/i.exec(query)?.[1];
  return digits ? Number(digits) : null;
};

/**
 * The one student the model means. Current students come before those who left. When a name
 * fits several, they are returned so that the user can choose.
 */
export async function findOneStudent(
  user: AuthUser,
  query: string,
): Promise<{ id: string } | { error: string; matches?: object[] }> {
  if (!query) return { error: 'Give the student name or admission no.' };
  const no = admissionNumber(query);
  if (no !== null) {
    const student = await Student.findOne({ admissionNo: no }, { _id: 1 }).lean();
    if (student) return { id: student._id };
  }
  const search = { page: 1, limit: 8, sort: 'admissionNo', q: query };
  let page = await listStudents(user, { ...search, status: 'ACTIVE' });
  if (page.total === 0) page = await listStudents(user, search);
  if (page.total === 0) return { error: `No student found for "${query}".` };
  const exact = page.items.filter((s) => s.fullName.toLowerCase() === query.toLowerCase());
  const only = page.total === 1 ? page.items[0] : undefined;
  const byName = page.total <= search.limit && exact.length === 1 ? exact[0] : undefined;
  const found = only ?? byName;
  if (found) return { id: found._id };
  return {
    error: `${page.total} students match. Ask the user which one (by father name or admission no.).`,
    matches: page.items.map((s) => ({
      name: s.fullName,
      father: s.guardian.fatherName,
      admissionNo: formatAdmissionNo(s.admissionNo),
      status: s.status,
    })),
  };
}
