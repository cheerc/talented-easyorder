import { normalizeStudentCode } from '../../domain/student';

/** How many matches a search list shows; callers slice the filtered list with it. */
export const STUDENT_SEARCH_LIMIT = 10;

export interface SearchableStudent {
  studentId: string;
  studentCode: string;
  displayName: string;
  aliases: readonly string[];
  status: 'active' | 'inactive' | 'deleted';
}

/**
 * Counter lookup shared by F1 ordering and face binding: a blank query matches nothing; otherwise code, name or alias
 * substring, with the account whose code equals the normalized query ranked first (input order kept otherwise).
 * A deleted account (tombstone) is never offered: its code may already belong to a new account (P2).
 */
export function filterStudents<T extends SearchableStudent>(students: readonly T[], query: string): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const norm = normalizeStudentCode(q);
  const normCode = norm.ok ? norm.code : '';
  const matches = students.filter(student => student.status !== 'deleted' && (
    (normCode && student.studentCode === normCode)
    || student.studentCode.includes(q)
    || student.displayName.toLowerCase().includes(q)
    || student.aliases.some(alias => alias.toLowerCase().includes(q))));
  return matches.sort((a, b) => Number(b.studentCode === normCode) - Number(a.studentCode === normCode));
}
