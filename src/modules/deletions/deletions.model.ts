import mongoose, { Schema } from 'mongoose';
import { newId } from '../../common/utils/ids.js';
import { syncPlugin, type SyncFields } from '../../db/syncPlugin.js';

/**
 * One row for every document the Super Admin really removed. Phones pull `entity` and
 * `recordId` and drop their copy; `data` is the removed document, kept on the server only, so
 * a mistake can be put right by hand.
 */
export interface DeletedRecordAttrs extends SyncFields {
  _id: string;
  /** The MongoDB collection it was in, e.g. "students". */
  entity: string;
  recordId: string;
  data: Record<string, unknown>;
}

const deletedRecordSchema = new Schema<DeletedRecordAttrs>(
  {
    _id: { type: String, default: newId },
    entity: { type: String, required: true },
    recordId: { type: String, required: true },
    data: { type: Schema.Types.Mixed, required: true },
  },
  { collection: 'deleted_records', timestamps: true, versionKey: false },
);
deletedRecordSchema.plugin(syncPlugin);
deletedRecordSchema.index({ entity: 1, recordId: 1 });

export const DeletedRecord = mongoose.model<DeletedRecordAttrs>(
  'DeletedRecord',
  deletedRecordSchema,
);
