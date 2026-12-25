import { ADMIN_FEATURES, CLASS_PERMISSIONS, PERMISSIONS } from '../../common/permissions.js';
import { z } from 'zod';
import { pageQuery } from '../../common/utils/pagination.js';
import { phoneSchema } from '../../common/utils/phone.js';
import { DEVICE_CODE_REGEX } from './users.model.js';

/** bcrypt only uses the first 72 bytes, so longer passwords are rejected rather than truncated. */
export const newPassword = z
  .string()
  .min(8, 'Password must be at least 8 characters.')
  .refine((p) => Buffer.byteLength(p, 'utf8') <= 72, 'Password is too long.');

export const username = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9._]{3,30}$/, 'Use 3–30 letters, numbers, dots or underscores.');

export const fullName = z.string().trim().min(1).max(80);

export const deviceCode = z
  .string()
  .trim()
  .toUpperCase()
  .regex(DEVICE_CODE_REGEX, 'Use a short code like S1 (letters and numbers, max 5).');

const id = z.string().min(1).max(64);
const assignedSectionIds = z
  .array(id)
  .max(100)
  .transform((ids) => [...new Set(ids)]);

/** Permissions the Admin gives a teacher (attendance and fees: all classes or chosen ones). */
const permissions = z
  .array(
    z.object({
      key: z.enum(PERMISSIONS),
      allClasses: z.boolean().default(false),
      classIds: z
        .array(id)
        .max(50)
        .default([])
        .transform((ids) => [...new Set(ids)]),
    }),
  )
  .max(PERMISSIONS.length)
  .refine((list) => new Set(list.map((g) => g.key)).size === list.length, {
    message: 'Give each permission only once.',
  })
  .refine(
    (list) =>
      list.every(
        (g) => !CLASS_PERMISSIONS.includes(g.key) || g.allClasses || g.classIds.length > 0,
      ),
    { message: 'For attendance and fee collection choose all classes or at least one class.' },
  )
  // Classes only matter for attendance and fees.
  .transform((list) =>
    list.map((g) =>
      CLASS_PERMISSIONS.includes(g.key)
        ? { ...g, classIds: g.allClasses ? [] : g.classIds }
        : { ...g, allClasses: false, classIds: [] },
    ),
  );

export const userIdParams = z.object({ id });

export const listUsersQuery = pageQuery(['fullName', 'username', 'createdAt'], 'fullName');

/** Optional mobile number, e.g. 0300-0000000. */
const phone = phoneSchema;

/** POST /teachers. The phone code (T01, T02 …) is given by the server. */
export const createTeacherBody = z.object({
  fullName,
  username,
  password: newPassword,
  phone: phone.optional(),
  assignedSectionIds: assignedSectionIds.default([]),
  permissions: permissions.default([]),
});

export const updateTeacherBody = z
  .object({
    fullName,
    isActive: z.boolean(),
    assignedSectionIds,
    phone: phone.nullable(),
    permissions,
  })
  .partial()
  .refine((body) => Object.keys(body).length > 0, { message: 'Nothing to update.' });

/** null: every feature, also those added later. Otherwise at least one. */
const features = z
  .array(z.enum(ADMIN_FEATURES))
  .min(1, 'Choose at least one feature.')
  .max(ADMIN_FEATURES.length)
  .transform((list) => ADMIN_FEATURES.filter((f) => list.includes(f)))
  .nullable();

/** POST /admins (Super Admin). The phone code (A2, A3 …) is given by the server. */
export const createAdminBody = z.object({
  fullName,
  username,
  password: newPassword,
  phone: phone.optional(),
  features,
});

export const updateAdminBody = z
  .object({ fullName, isActive: z.boolean(), phone: phone.nullable(), features })
  .partial()
  .refine((body) => Object.keys(body).length > 0, { message: 'Nothing to update.' });

export const resetPasswordBody = z.object({ newPassword });

export type ListUsersQuery = z.infer<typeof listUsersQuery>;
export type CreateTeacherInput = z.infer<typeof createTeacherBody>;
export type UpdateTeacherInput = z.infer<typeof updateTeacherBody>;
export type CreateAdminInput = z.infer<typeof createAdminBody>;
export type UpdateAdminInput = z.infer<typeof updateAdminBody>;
