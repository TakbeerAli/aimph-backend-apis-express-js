/**
 * Adds demo students to the database the .env points at, through the normal admission code
 * (admission number, first class-history entry, admission voucher, audit, sync records).
 *
 *   npm run seed:demo-students -- --count 2000
 *
 * Students are spread evenly over the active sections of the current session. About one in
 * five shares a father and phone with the previous student (brothers and sisters), so family
 * parent logins can be tested. Ages fit each class. Nothing is deleted.
 */
import { parseArgs } from 'node:util';
import { env } from '../src/config/env.js';
import { staticScopes, type AuthUser } from '../src/common/middleware/auth.js';
import { connectDb, disconnectDb } from '../src/db/connect.js';
import { SchoolClass } from '../src/modules/classes/classes.model.js';
import { AcademicSession } from '../src/modules/sessions/sessions.model.js';
import { Student } from '../src/modules/students/students.model.js';
import { parsePhone } from '../src/common/utils/phone.js';
import { admitStudentBody } from '../src/modules/students/students.schemas.js';
import { admitStudent } from '../src/modules/students/students.service.js';
import { User } from '../src/modules/users/users.model.js';

/* eslint-disable no-console -- CLI output */

const BOYS = [
  'Muhammad Ali',
  'Ahmed',
  'Hamza',
  'Hassan',
  'Hussain',
  'Usman',
  'Bilal',
  'Abdullah',
  'Ibrahim',
  'Zain',
  'Hamid',
  'Saad',
  'Talha',
  'Umar',
  'Fahad',
  'Arham',
  'Rayyan',
  'Ayaan',
  'Shayan',
  'Haris',
  'Danish',
  'Faizan',
  'Junaid',
  'Kashif',
  'Moiz',
  'Noman',
  'Rehan',
  'Sameer',
  'Taha',
  'Waleed',
  'Yasir',
  'Zohaib',
  'Asad',
  'Huzaifa',
  'Imran',
  'Mustafa',
];
const GIRLS = [
  'Ayesha',
  'Fatima',
  'Zainab',
  'Maryam',
  'Hira',
  'Sana',
  'Iqra',
  'Amna',
  'Mahnoor',
  'Areeba',
  'Eman',
  'Hafsa',
  'Khadija',
  'Laiba',
  'Noor',
  'Rida',
  'Sidra',
  'Sobia',
  'Tooba',
  'Urooj',
  'Warda',
  'Zoya',
  'Alishba',
  'Anaya',
  'Dua',
  'Esha',
  'Hania',
  'Inaya',
  'Javeria',
  'Kinza',
  'Mehwish',
  'Nimra',
  'Rabia',
  'Saima',
  'Tehreem',
  'Umme Habiba',
];
const FATHERS = [
  'Muhammad Aslam',
  'Abdul Rashid',
  'Ghulam Mustafa',
  'Muhammad Iqbal',
  'Tariq Mehmood',
  'Shahid Hussain',
  'Khalid Mehmood',
  'Zahid Iqbal',
  'Naveed Akhtar',
  'Asif Ali',
  'Imran Khan',
  'Javed Iqbal',
  'Rashid Ahmed',
  'Sajid Ali',
  'Waqar Younis',
  'Nadeem Abbas',
  'Faisal Shah',
  'Amjad Ali',
  'Arshad Mehmood',
  'Babar Hussain',
  'Irfan Ullah',
  'Kamran Akmal',
  'Liaquat Ali',
  'Mumtaz Hussain',
  'Nasir Mehmood',
  'Qasim Ali',
  'Riaz Ahmed',
  'Sarfraz Ahmed',
  'Shakeel Ahmed',
  'Tanveer Hussain',
  'Yousaf Khan',
  'Zafar Iqbal',
  'Abid Hussain',
  'Ehsan Ullah',
  'Habib Ullah',
  'Mazhar Iqbal',
];
const FAMILY_NAMES = [
  'Khan',
  'Ahmed',
  'Ali',
  'Hussain',
  'Shah',
  'Malik',
  'Butt',
  'Chaudhry',
  'Qureshi',
  'Raza',
  'Abbasi',
  'Siddiqui',
  'Mirza',
  'Awan',
  'Rajput',
  'Bhatti',
  'Sheikh',
  'Javed',
  'Iqbal',
];
const AREAS = [
  'Satellite Town',
  'Saddar',
  'Model Town',
  'Gulshan Colony',
  'Railway Road',
  'Main Bazar',
  'College Road',
  'Shah Faisal Colony',
  'Officers Colony',
  'Mohallah Eidgah',
  'Jinnah Park',
  'Allama Iqbal Town',
  'Civil Lines',
  'Farooq Colony',
  'Gulberg',
  'Canal Road',
];

/** A small seeded random generator, so a run can be repeated with the same names. */
function makeRandom(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

/** Age in the current class: Playgroup ≈ 3, Nursery 4, Prep 5, Class 1 = 6 … Class 10 = 15. */
function ageFor(className: string, sortOrder: number): number {
  const n = /\d+/.exec(className)?.[0];
  if (n) return Number(n) + 5;
  const lower = className.toLowerCase();
  if (lower.includes('play')) return 3;
  if (lower.includes('nurs')) return 4;
  if (lower.includes('prep') || lower.includes('kg')) return 5;
  return Math.max(3, Math.min(17, sortOrder + 2));
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: { count: { type: 'string', default: '2000' }, seed: { type: 'string', default: '7' } },
  });
  const count = Number(values.count);
  if (!Number.isInteger(count) || count < 1 || count > 5000) {
    throw new Error('--count must be a whole number from 1 to 5000.');
  }

  await connectDb(env.MONGODB_URI);
  try {
    const admin = await User.findOne({ role: 'ADMIN', isActive: true }).sort({ createdAt: 1 });
    if (!admin) throw new Error('No active Admin user found.');
    const actor: AuthUser = {
      id: admin._id,
      username: admin.username,
      fullName: admin.fullName,
      role: admin.role,
      deviceCode: admin.deviceCode,
      assignedSectionIds: [],
      studentIds: [],
      ...staticScopes({ role: admin.role, assignedSectionIds: [] }),
    };
    const session = await AcademicSession.findOne({ isCurrent: true }).lean();
    if (!session) throw new Error('There is no current session.');

    const classes = await SchoolClass.find({ isActive: true }).sort({ sortOrder: 1 }).lean();
    const sections = classes.flatMap((c) =>
      c.sections
        .filter((s) => s.isActive)
        .map((s) => ({
          classId: c._id,
          sectionId: s._id,
          label: `${c.name}-${s.name}`,
          age: ageFor(c.name, c.sortOrder),
        })),
    );
    if (sections.length === 0) throw new Error('No active class sections.');

    // Roll numbers continue after the highest one already in each section.
    const nextRoll = new Map<string, number>();
    for (const s of sections) {
      const top = await Student.findOne(
        { 'current.sectionId': s.sectionId, 'current.rollNo': { $ne: null } },
        { current: 1 },
      )
        .sort({ 'current.rollNo': -1 })
        .lean();
      nextRoll.set(s.sectionId, (top?.current.rollNo ?? 0) + 1);
    }

    console.log(
      `Adding ${count} students to ${sections.length} sections (${session.name}) as ${admin.username}…`,
    );

    const rand = makeRandom(Number(values.seed));
    const pick = <T>(list: readonly T[]): T => list[Math.floor(rand() * list.length)] as T;
    const year = new Date().getFullYear();
    let family = { father: '', surname: '', phone: '', address: '' };
    let added = 0;
    let vouchers = 0;
    const started = Date.now();

    for (let i = 0; i < count; i++) {
      const section = sections[i % sections.length]!;
      // About one in five is a brother or sister of the student before.
      if (i === 0 || rand() > 0.2) {
        // A Pakistani mobile number the phone check accepts (some 03xx prefixes are unused).
        let phone = '';
        do {
          const prefix = 300 + Math.floor(rand() * 46); // 0300–0345
          const rest = String(Math.floor(rand() * 10_000_000)).padStart(7, '0');
          phone = `0${prefix}-${rest}`;
        } while (!parsePhone(phone));
        family = {
          father: pick(FATHERS),
          surname: pick(FAMILY_NAMES),
          phone,
          address: `House ${1 + Math.floor(rand() * 400)}, Street ${1 + Math.floor(rand() * 30)}, ${pick(AREAS)}`,
        };
      }
      const female = rand() < 0.48;
      const first = female ? pick(GIRLS) : pick(BOYS);
      const birthYear = year - section.age - (rand() < 0.3 ? 1 : 0);
      const month = 1 + Math.floor(rand() * 12);
      const day = 1 + Math.floor(rand() * 28);
      const roll = nextRoll.get(section.sectionId) ?? 1;
      nextRoll.set(section.sectionId, roll + 1);

      const parsed = admitStudentBody.safeParse({
        fullName: `${first} ${family.surname}`,
        dateOfBirth: `${birthYear}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
        gender: female ? 'FEMALE' : 'MALE',
        address: family.address,
        guardian: {
          fatherName: `${family.father} ${family.surname}`,
          relation: 'FATHER',
          phone: family.phone,
        },
        classId: section.classId,
        sectionId: section.sectionId,
        ...(roll <= 999 && { rollNo: roll }),
      });
      if (!parsed.success) {
        console.error(`  #${i + 1} skipped: ${parsed.error.issues[0]?.message ?? 'invalid'}`);
        continue;
      }
      const input = parsed.data;

      try {
        const result = await admitStudent(actor, input);
        added++;
        if (result.voucher) vouchers++;
      } catch (error) {
        console.error(
          `  #${i + 1} ${input.fullName} (${section.label}): ${(error as Error).message}`,
        );
      }
      if ((i + 1) % 100 === 0 || i + 1 === count) {
        const secs = Math.round((Date.now() - started) / 1000);
        console.log(`  ${i + 1}/${count} done · ${added} added · ${vouchers} vouchers · ${secs}s`);
      }
    }
    console.log(`Finished: ${added} students and ${vouchers} admission vouchers added.`);
  } finally {
    await disconnectDb();
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
