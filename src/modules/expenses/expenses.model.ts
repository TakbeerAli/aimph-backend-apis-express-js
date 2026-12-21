import mongoose, { Schema, type HydratedDocument } from 'mongoose';
import { newId } from '../../common/utils/ids.js';

/*
 * Income & Expense book (Admin only): money in and out other than fee collection, e.g. a
 * donation (income) or electricity bill (expense). Amounts are whole PKR. Online only.
 * Fee collection is added to the book's income totals from the receipts (expenses.service).
 * Deleted entries are kept with isDeleted (and left out of every list and total).
 */

export const ENTRY_TYPES = ['INCOME', 'EXPENSE'] as const;
export type EntryType = (typeof ENTRY_TYPES)[number];

export interface ExpenseEntryAttrs {
  _id: string;
  type: EntryType;
  amount: number;
  /** Short heading, e.g. "Electricity", "Salaries", "Donation". Optional. */
  category: string;
  comment: string;
  /** When the money came in or went out (date and time). */
  at: Date;
  createdBy: string;
  createdByName: string;
  isDeleted: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const entrySchema = new Schema<ExpenseEntryAttrs>(
  {
    _id: { type: String, default: newId },
    type: { type: String, enum: ENTRY_TYPES, required: true },
    amount: { type: Number, required: true, min: 1 },
    category: { type: String, trim: true, maxlength: 40, default: '' },
    comment: { type: String, trim: true, maxlength: 300, default: '' },
    at: { type: Date, required: true },
    createdBy: { type: String, required: true },
    createdByName: { type: String, required: true },
    isDeleted: { type: Boolean, default: false },
  },
  { collection: 'expense_entries', timestamps: true, versionKey: false },
);
entrySchema.index({ isDeleted: 1, at: -1 });

export const ExpenseEntry = mongoose.model<ExpenseEntryAttrs>('ExpenseEntry', entrySchema);
export type ExpenseEntryDoc = HydratedDocument<ExpenseEntryAttrs>;
