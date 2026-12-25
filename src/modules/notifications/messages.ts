import { formatPkr } from '../../common/utils/money.js';
import type { PushLanguage } from './devices.model.js';

/*
 * The words of every notification, in English and Urdu. They show on the lock screen, so they
 * stay short and never carry the text of a complaint or marks.
 */

export type Text = (lang: PushLanguage) => { title: string; body: string };

const format = (lang: PushLanguage, date: Date, options: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat(lang === 'ur' ? 'ur-PK' : 'en-GB', {
    timeZone: 'UTC',
    numberingSystem: 'latn',
    ...options,
  }).format(date);

const monthName = (lang: PushLanguage, feeMonth: string) =>
  format(lang, new Date(`${feeMonth}-01T00:00:00Z`), { month: 'long', year: 'numeric' });
const dayName = (lang: PushLanguage, date: Date) =>
  format(lang, date, { day: 'numeric', month: 'long' });
const ymd = (value: string) => new Date(`${value}T00:00:00Z`);

const both =
  (en: [string, string], ur: [string, string]): Text =>
  (lang) => {
    const [title, body] = lang === 'ur' ? ur : en;
    return { title, body };
  };

export const messages = {
  voucherMade: (name: string, feeMonth: string, amount: number, due: Date) =>
    both(
      [
        'New fee voucher',
        `${name}: ${monthName('en', feeMonth)} fee is ${formatPkr(amount)}, due ${dayName('en', due)}.`,
      ],
      [
        'نیا فیس واؤچر',
        `${name}: ${monthName('ur', feeMonth)} کی فیس ${formatPkr(amount)} ہے، آخری تاریخ ${dayName('ur', due)}۔`,
      ],
    ),
  feeDueSoon: (name: string, amount: number, due: Date) =>
    both(
      ['Fee due soon', `${name}: please pay ${formatPkr(amount)} by ${dayName('en', due)}.`],
      [
        'فیس کی آخری تاریخ قریب ہے',
        `${name}: براہِ کرم ${dayName('ur', due)} تک ${formatPkr(amount)} ادا کریں۔`,
      ],
    ),
  feeOverdue: (name: string, amount: number) =>
    both(
      ['Fee overdue', `${name}: ${formatPkr(amount)} was due yesterday. Please pay at the school.`],
      [
        'فیس کی تاریخ گزر گئی',
        `${name}: ${formatPkr(amount)} کی آخری تاریخ کل تھی۔ براہِ کرم سکول میں ادا کریں۔`,
      ],
    ),
  paymentReceived: (name: string, amount: number, receiptNo: string) =>
    both(
      ['Payment received', `${name}: ${formatPkr(amount)} received. Receipt ${receiptNo}.`],
      ['ادائیگی موصول ہوئی', `${name}: ${formatPkr(amount)} موصول ہوئے۔ رسید ${receiptNo}۔`],
    ),
  absent: (name: string) =>
    both(
      ['Absent today', `${name} was marked absent today.`],
      ['آج غیر حاضر', `${name} آج غیر حاضر ہے۔`],
    ),
  notAbsent: (name: string) =>
    both(
      ['Attendance corrected', `${name} is not absent today. The earlier message was a mistake.`],
      ['حاضری درست کر دی گئی', `${name} آج غیر حاضر نہیں ہے۔ پہلا پیغام غلطی سے گیا تھا۔`],
    ),
  resultPublished: (name: string, exam: string) =>
    both(
      ['Result announced', `${name}'s result for ${exam} is ready. Ask the school for the card.`],
      ['نتیجہ آ گیا', `${name} کا ${exam} کا نتیجہ تیار ہے۔ رزلٹ کارڈ سکول سے حاصل کریں۔`],
    ),
  complaintNew: (student: string, className: string) =>
    both(
      ['New complaint', `From the parent of ${student} (${className}).`],
      ['نئی شکایت', `${student} (${className}) کے والدین کی طرف سے۔`],
    ),
  complaintParentReply: (student: string, className: string) =>
    both(
      ['Parent replied to a complaint', `${student} (${className})`],
      ['والدین نے شکایت پر جواب دیا', `${student} (${className})`],
    ),
  complaintReply: (student: string) =>
    both(
      ['The school replied', `There is a reply to your complaint about ${student}.`],
      ['سکول کا جواب', `${student} کے بارے میں آپ کی شکایت کا جواب آ گیا ہے۔`],
    ),
  complaintResolved: (student: string) =>
    both(
      ['Complaint resolved', `Your complaint about ${student} was marked resolved.`],
      ['شکایت حل ہو گئی', `${student} کے بارے میں آپ کی شکایت حل شدہ ہے۔`],
    ),
  holiday: (name: string, start: string, end: string) =>
    both(
      [
        'School closed',
        start === end
          ? `${name}: ${dayName('en', ymd(start))}.`
          : `${name}: ${dayName('en', ymd(start))} to ${dayName('en', ymd(end))}.`,
      ],
      [
        'سکول بند رہے گا',
        start === end
          ? `${name}: ${dayName('ur', ymd(start))}۔`
          : `${name}: ${dayName('ur', ymd(start))} سے ${dayName('ur', ymd(end))} تک۔`,
      ],
    ),
  attendanceNotMarked: (sections: string) =>
    both(
      ['Attendance not marked', `Please mark today's attendance for ${sections}.`],
      ['حاضری نہیں لگی', `براہِ کرم ${sections} کی آج کی حاضری لگائیں۔`],
    ),
  paymentReview: (receiptNo: string) =>
    both(
      ['Payment needs review', `Receipt ${receiptNo} is more than the dues. Please check it.`],
      ['ادائیگی کا جائزہ لیں', `رسید ${receiptNo} بقایا سے زیادہ ہے۔ براہِ کرم دیکھیں۔`],
    ),
};
