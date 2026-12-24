import { writeAudit } from '../../common/audit.js';
import { dateOnly, toYmd } from '../../common/utils/dates.js';
import { newId } from '../../common/utils/ids.js';
import { raiseCounterTo } from '../../db/counters.js';
import { insertManySynced } from '../../db/syncPlugin.js';
import { withTransaction } from '../../db/transaction.js';
import { Student } from './students.model.js';

/*
 * The school's old Admission & Withdrawal Register (Excel) as School Records.
 *
 * The register has only: admission number, name, father's name, date of birth, class admitted,
 * admission date and address. What it does not say (gender, phone, section, leaving date) stays
 * empty (`fromRegister` allows that). Every student is added as WITHDRAWN ("Left"), so none of
 * them gets vouchers, appears in attendance or counts as an active student.
 */

/** A cell as Excel stores it: text, or a number for a real date. */
export type Cell = string | number | undefined;

export interface RegisterRow {
  row: number;
  admissionNo: Cell;
  name: Cell;
  father: Cell;
  dateOfBirth: Cell;
  classAdmitted: Cell;
  admissionDate: Cell;
  address: Cell;
}

const clean = (cell: Cell): string =>
  String(cell ?? '')
    .replace(/\s+/g, ' ')
    .trim();

const EXCEL_DAY_0 = Date.UTC(1899, 11, 30);
const DAY_MS = 86_400_000;

/**
 * A register date as "YYYY-MM-DD", or null when it is empty or cannot be read.
 *
 * The dates were typed day first ("15/3/2001") in an Excel set to month first. Excel kept
 * those with a day above 12 as text, but turned "3/4/2023" (3 April) into the date 4 March.
 * So text is read day first, and real dates get their day and month swapped back.
 */
export function registerDate(cell: Cell): string | null {
  let year: number, month: number, day: number;
  if (typeof cell === 'number') {
    const stored = new Date(EXCEL_DAY_0 + Math.floor(cell) * DAY_MS);
    [year, month, day] = [stored.getUTCFullYear(), stored.getUTCDate(), stored.getUTCMonth() + 1];
  } else {
    // A stray letter ("12/3/1998f") does not change the date.
    const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(clean(cell).replace(/[a-z]/gi, ''));
    if (!m) return null;
    [day, month, year] = [Number(m[1]), Number(m[2]), Number(m[3])];
  }
  const pad = (n: number) => String(n).padStart(2, '0');
  const ymd = `${year}-${pad(month)}-${pad(day)}`;
  const date = dateOnly(ymd);
  return !Number.isNaN(date.getTime()) && toYmd(date) === ymd ? ymd : null;
}

/** "P.G", "Two", "1st", "9th" … → the name of the class in the app; null when empty or unknown. */
export function registerClassName(cell: Cell): string | null {
  const text = clean(cell)
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
  if (['pg', 'playgroup'].includes(text)) return 'Playgroup';
  if (text === 'nursery') return 'Nursery';
  if (text === 'prep') return 'Prep';
  const words = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
  const n = words.indexOf(text) + 1 || Number(/^(\d{1,2})(st|nd|rd|th)?$/.exec(text)?.[1] ?? 0);
  return n >= 1 && n <= 10 ? `Class ${n}` : null;
}

export interface RegisterPlan {
  docs: Record<string, unknown>[];
  highestNo: number;
  /** Things to check in the register, by admission number. */
  notes: string[];
}

/** Turns the rows into student documents. Throws when a row cannot be used at all. */
export function planRegister(
  rows: RegisterRow[],
  classIdByName: ReadonlyMap<string, string>,
  createdBy: string,
): RegisterPlan {
  const notes: string[] = [];
  const seen = new Set<number>();
  const docs = rows.map((r) => {
    const admissionNo = Number(/(\d+)\s*$/.exec(clean(r.admissionNo))?.[1]);
    const fullName = clean(r.name);
    const fatherName = clean(r.father);
    if (!admissionNo || !fullName || !fatherName) {
      throw new Error(`Row ${r.row}: admission number, name or father's name is missing.`);
    }
    if (seen.has(admissionNo)) throw new Error(`Row ${r.row}: number ${admissionNo} is repeated.`);
    seen.add(admissionNo);

    const born = registerDate(r.dateOfBirth);
    const admitted = registerDate(r.admissionDate);
    const className = registerClassName(r.classAdmitted);
    const note = (text: string) => notes.push(`${clean(r.admissionNo)} (row ${r.row}): ${text}`);
    if (!born && clean(r.dateOfBirth)) note(`date of birth "${clean(r.dateOfBirth)}" not clear`);
    if (!admitted && clean(r.admissionDate)) {
      note(`admission date "${clean(r.admissionDate)}" not clear`);
    }
    if (!className && clean(r.classAdmitted)) note(`class "${clean(r.classAdmitted)}" not known`);
    if (born && admitted) {
      const age = (dateOnly(admitted).getTime() - dateOnly(born).getTime()) / (365.25 * DAY_MS);
      if (age < 2) note(`born ${born}, admitted ${admitted}: one of the dates looks wrong`);
    }
    const classId = className ? classIdByName.get(className) : undefined;
    if (className && !classId) throw new Error(`The app has no class called "${className}".`);
    const address = clean(r.address);

    return {
      _id: newId(),
      admissionNo,
      fromRegister: true,
      fullName,
      ...(born && { dateOfBirth: dateOnly(born) }),
      ...(admitted && { admissionDate: dateOnly(admitted) }),
      address: address.length > 1 ? address : '',
      ...(classId && { admissionClassId: classId }),
      guardian: { fatherName, relation: 'FATHER', phone: '' },
      status: 'WITHDRAWN',
      current: { sessionId: '', classId: '', sectionId: '' },
      classHistory: [],
      withdrawal: null,
      createdBy,
    };
  });
  return { docs, highestNo: Math.max(0, ...seen), notes };
}

/**
 * Adds the planned students in one transaction (all or none). Numbers already in the database
 * are left alone, so it is safe to run again. New admissions continue after the register.
 */
export async function importRegister(
  plan: RegisterPlan,
  admin: { id: string; deviceCode: string },
): Promise<{ added: number; skipped: number[] }> {
  return withTransaction(async (session) => {
    const numbers = plan.docs.map((d) => d.admissionNo as number);
    const taken = new Set(
      (
        await Student.find({ admissionNo: { $in: numbers } }, { admissionNo: 1 })
          .session(session)
          .lean()
      ).map((s) => s.admissionNo),
    );
    const docs = plan.docs.filter((d) => !taken.has(d.admissionNo as number));
    if (docs.length > 0) {
      await insertManySynced(Student, docs, session);
      await raiseCounterTo('counters.admissionNo', plan.highestNo, session);
      await writeAudit(session, {
        action: 'STUDENTS_IMPORT',
        userId: admin.id,
        deviceCode: admin.deviceCode,
        entity: 'student',
        entityId: 'register',
        after: { source: 'Admission & Withdrawal Register', added: docs.length },
      });
    }
    return { added: docs.length, skipped: [...taken] };
  });
}
