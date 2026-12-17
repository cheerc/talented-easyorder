import type { StudentAccount } from '../student';

export const FIXTURE_BUSINESS_DATE = '2026-05-07';

export const STUDENT_001: StudentAccount = {
  studentId: '001',
  displayName: '王柏翰',
  status: 'active',
  currentBalance: 1250,
  aliases: [],
  faceEnrollmentStatus: 'none',
  createdAt: '2026-01-10T08:00:00Z',
  updatedAt: '2026-01-10T08:00:00Z',
  revision: 1,
};

export const STUDENT_004: StudentAccount = {
  studentId: '004',
  displayName: '張哲瑋',
  status: 'active',
  currentBalance: -90,
  aliases: [],
  faceEnrollmentStatus: 'none',
  createdAt: '2026-01-10T08:00:00Z',
  updatedAt: '2026-01-10T08:00:00Z',
  revision: 1,
};
