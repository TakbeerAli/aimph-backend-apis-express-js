/**
 * Adds the school's old Admission & Withdrawal Register (.xlsx, sheet "Register") to School
 * Records, in the database MONGODB_URI points at. See students.register.ts for the rules.
 *
 *   npm run import:register -- --file "../Admission_Withdrawal_Register 2027.xlsx"
 *   npm run import:register -- --file "…" --apply
 *
 * Without --apply it only reads and reports. With --apply it first saves a copy of every
 * collection to --backup (default ../backup-<today>-register), then adds the students in one
 * transaction. Numbers already in the database are skipped, so it is safe to run again.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { inflateRawSync } from 'node:zlib';
import mongoose from 'mongoose';
import { todayString } from '../src/common/utils/dates.js';
import { env } from '../src/config/env.js';
import { connectDb, disconnectDb } from '../src/db/connect.js';
import { SchoolClass } from '../src/modules/classes/classes.model.js';
import { Student } from '../src/modules/students/students.model.js';
import {
  importRegister,
  planRegister,
  type Cell,
  type RegisterRow,
} from '../src/modules/students/students.register.js';
import { User } from '../src/modules/users/users.model.js';

/* eslint-disable no-console -- CLI output */

const FIRST_ROW = 6; // Row 5 is the example.

/** The files inside a .zip/.xlsx by name (read from its central directory). */
function unzip(file: string): Map<string, string> {
  const buf = fs.readFileSync(file);
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
  if (end < 0) throw new Error('This is not an .xlsx file.');
  const files = new Map<string, string>();
  let at = buf.readUInt32LE(end + 16);
  for (let i = buf.readUInt16LE(end + 10); i > 0; i--) {
    const method = buf.readUInt16LE(at + 10);
    const size = buf.readUInt32LE(at + 20);
    const nameLength = buf.readUInt16LE(at + 28);
    const local = buf.readUInt32LE(at + 42);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + size);
    files.set(
      buf.toString('utf8', at + 46, at + 46 + nameLength),
      (method === 8 ? inflateRawSync(data) : data).toString('utf8'),
    );
    at += 46 + nameLength + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
  }
  return files;
}

const plain = (xml: string): string =>
  xml
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, '&');

function readRegister(file: string): RegisterRow[] {
  const files = unzip(file);
  const part = (name: string) => files.get(name) ?? '';
  const sheet = /<sheet [^>]*name="Register"[^>]*r:id="([^"]+)"/.exec(part('xl/workbook.xml'))?.[1];
  const target = [...part('xl/_rels/workbook.xml.rels').matchAll(/<Relationship [^>]*>/g)]
    .map((m) => m[0])
    .find((r) => r.includes(`Id="${sheet}"`));
  const xml = part(`xl/${/Target="([^"]+)"/.exec(target ?? '')?.[1] ?? ''}`);
  if (!xml) throw new Error('The file has no sheet called "Register".');
  const shared = [...part('xl/sharedStrings.xml').matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) =>
    [...m[1]!.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => plain(t[1]!)).join(''),
  );

  const rows: RegisterRow[] = [];
  for (const r of xml.matchAll(/<row [^>]*?r="(\d+)"[^>]*?>([\s\S]*?)<\/row>/g)) {
    const row = Number(r[1]);
    if (row < FIRST_ROW) continue;
    const cells: Record<string, Cell> = {};
    for (const c of r[2]!.matchAll(/<c r="([A-Z]+)\d+"([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const value = /<v[^>]*>([\s\S]*?)<\/v>/.exec(c[3] ?? '')?.[1];
      if (value === undefined) continue;
      if (/t="s"/.test(c[2]!)) cells[c[1]!] = shared[Number(value)];
      else cells[c[1]!] = /t="/.test(c[2]!) ? plain(value) : Number(value);
    }
    const { B, C, D, E, F, G, H } = cells;
    // Numbered rows without a student are the empty part of the sheet.
    if (![C, D, E, G].some((v) => String(v ?? '').trim())) continue;
    rows.push({
      row,
      admissionNo: B,
      name: C,
      father: D,
      dateOfBirth: E,
      classAdmitted: F,
      admissionDate: G,
      address: H,
    });
  }
  return rows;
}

/** Every collection as one JSON file (dates and ids keep their type). */
async function backup(dir: string): Promise<number> {
  if (fs.existsSync(dir)) throw new Error(`Backup folder already exists: ${dir}`);
  fs.mkdirSync(dir, { recursive: true });
  const { EJSON } = mongoose.mongo.BSON;
  let total = 0;
  for (const c of await mongoose.connection.db!.collections()) {
    const docs = await c.find().toArray();
    const file = path.join(dir, `${c.collectionName}.json`);
    fs.writeFileSync(file, EJSON.stringify(docs, { relaxed: false }));
    const back = EJSON.parse(fs.readFileSync(file, 'utf8')) as unknown[];
    if (back.length !== docs.length) throw new Error(`Backup of ${c.collectionName} is wrong.`);
    total += docs.length;
  }
  return total;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      file: { type: 'string' },
      apply: { type: 'boolean', default: false },
      backup: { type: 'string', default: `../backup-${todayString()}-register` },
    },
  });
  if (!values.file) throw new Error('Give the Excel file: --file "…/Register.xlsx"');
  const rows = readRegister(values.file);

  await connectDb(env.MONGODB_URI);
  try {
    const { host, name } = mongoose.connection;
    console.log(`Database: ${name} on ${host.replace(/^.*?\./, '…')}`);
    const admin = await User.findOne({ role: 'ADMIN', isActive: true }).sort({ createdAt: 1 });
    if (!admin) throw new Error('No active Admin user found.');
    const classes = await SchoolClass.find({}, { name: 1 }).lean();
    const plan = planRegister(rows, new Map(classes.map((c) => [c.name, c._id])), admin._id);
    await Promise.all(plan.docs.map((d) => new Student(d).validate()));

    const without = (key: string) => plan.docs.filter((d) => !d[key]).length;
    console.log(`Students in the register: ${plan.docs.length}`);
    console.log(
      `Empty: date of birth ${without('dateOfBirth')}, admission date ${without('admissionDate')}, ` +
        `class ${without('admissionClassId')}, address ${without('address')}`,
    );
    console.log(`To check (${plan.notes.length}):`);
    for (const note of plan.notes) console.log(`  ${note}`);
    console.log(`Students in the database now: ${await Student.countDocuments()}`);

    if (!values.apply) {
      console.log('Dry run: nothing was written. Add --apply to add them.');
      return;
    }
    const saved = await backup(values.backup);
    console.log(`Backup: ${saved} documents in ${path.resolve(values.backup)}`);
    const result = await importRegister(plan, { id: admin._id, deviceCode: admin.deviceCode });
    console.log(`Added ${result.added}, already there ${result.skipped.length}.`);
    console.log(`Students in the database now: ${await Student.countDocuments()}`);
  } finally {
    await disconnectDb();
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
