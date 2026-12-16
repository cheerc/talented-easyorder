import { describe, expect, it } from 'vitest';
import { filterStudents, STUDENT_SEARCH_LIMIT } from '../studentSearch';

const student = (
  studentCode: string,
  displayName: string,
  aliases: string[] = [],
  status: 'active' | 'inactive' | 'deleted' = 'active',
) => ({
  studentId: `id-${studentCode}-${status}`,
  studentCode,
  displayName,
  aliases,
  status,
});

const roster = [
  student('012', 'Amy Lin', ['小艾']),
  student('001', 'Bob'),
  student('120', 'Cathy'),
  student('021', 'Dora'),
];

describe('filterStudents', () => {
  it('returns nothing for a blank query', () => {
    expect(filterStudents(roster, '')).toEqual([]);
    expect(filterStudents(roster, '   ')).toEqual([]);
  });

  it('puts the normalized exact code first, then other code substrings (full-width input only matches exactly)', () => {
    expect(filterStudents(roster, '12').map(s => s.studentCode)).toEqual(['012', '120']);
    expect(filterStudents(roster, '１２').map(s => s.studentCode)).toEqual(['012']);
  });

  it('matches names and aliases case-insensitively', () => {
    expect(filterStudents(roster, 'amy').map(s => s.studentCode)).toEqual(['012']);
    expect(filterStudents(roster, '小艾').map(s => s.studentCode)).toEqual(['012']);
  });

  it('is not capped by the limit constant (callers slice for display)', () => {
    const many = Array.from({ length: STUDENT_SEARCH_LIMIT + 5 }, (_, i) => student(String(100 + i), `Stu ${i}`));
    expect(filterStudents(many, 'stu')).toHaveLength(many.length);
  });

  it('never offers a deleted account (P2): the freed code finds only the new account, and the old name finds nothing', () => {
    const withTombstone = [
      student('005', '合成舊生', ['舊別名'], 'deleted'),
      student('005', '合成新生'),
      student('006', '合成停用', [], 'inactive'),
    ];
    expect(filterStudents(withTombstone, '005').map(s => s.displayName)).toEqual(['合成新生']);
    expect(filterStudents(withTombstone, '合成舊生')).toEqual([]);
    expect(filterStudents(withTombstone, '舊別名')).toEqual([]);
    // an inactive account is still offered (it can pay), only the tombstone is hidden
    expect(filterStudents(withTombstone, '006').map(s => s.displayName)).toEqual(['合成停用']);
  });
});
