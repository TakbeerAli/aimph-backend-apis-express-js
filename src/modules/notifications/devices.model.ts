import mongoose, { Schema } from 'mongoose';

export const PUSH_LANGUAGES = ['en', 'ur'] as const;
export type PushLanguage = (typeof PUSH_LANGUAGES)[number];

/** A phone that may receive push notifications. The Firebase token itself is the id. */
export interface PushDeviceAttrs {
  _id: string;
  userId: string;
  /** The language chosen in the app on that phone. */
  language: PushLanguage;
}

const schema = new Schema<PushDeviceAttrs>(
  {
    _id: { type: String, required: true },
    userId: { type: String, required: true, index: true },
    language: { type: String, enum: PUSH_LANGUAGES, default: 'en' },
  },
  { collection: 'push_devices', timestamps: true, versionKey: false },
);

export const PushDevice = mongoose.model<PushDeviceAttrs>('PushDevice', schema);
