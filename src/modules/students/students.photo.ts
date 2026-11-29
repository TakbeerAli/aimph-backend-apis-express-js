import { writeAudit } from '../../common/audit.js';
import { AppError } from '../../common/errors.js';
import type { AuthUser } from '../../common/middleware/auth.js';
import { processStudentPhoto } from '../../common/storage/imageProcessing.js';
import { newImageKey, uploadImage } from '../../common/storage/storage.js';
import { withTransaction } from '../../db/transaction.js';
import { Student, type StudentDoc } from './students.model.js';

/** POST /students/:id/photo: square 480 px JPEG on the image storage; photoUrl points at it. */
export async function setStudentPhoto(
  admin: AuthUser,
  studentId: string,
  file: Buffer,
): Promise<StudentDoc> {
  if (!(await Student.exists({ _id: studentId }))) {
    throw new AppError('NOT_FOUND', 'Student not found.');
  }
  const photo = await processStudentPhoto(file);
  const url = await uploadImage(photo, newImageKey('student'), 'jpg');

  return withTransaction(async (session) => {
    const student = await Student.findById(studentId).session(session);
    if (!student) throw new AppError('NOT_FOUND', 'Student not found.');
    const before = student.photoUrl ?? null;
    student.photoUrl = url;
    await student.save({ session });
    await writeAudit(session, {
      action: 'STUDENT_PHOTO_CHANGE',
      userId: admin.id,
      deviceCode: admin.deviceCode,
      entity: 'student',
      entityId: student._id,
      before: { photoUrl: before },
      after: { photoUrl: url },
    });
    return student;
  });
}
