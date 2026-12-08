import { useEffect, useState, type ReactNode, type Ref } from 'react';
import { isCompositionKey } from '../navigationKeys';
import { filterStudents, STUDENT_SEARCH_LIMIT, type SearchableStudent } from './studentSearch';
import './StudentSearchBox.css';

interface StudentSearchBoxProps<T extends SearchableStudent> {
  students: readonly T[];
  query: string;
  onQueryChange: (query: string) => void;
  onSelect: (student: T) => void;
  /** Unique per page instance: listbox id is `${idPrefix}-results`, option ids `${idPrefix}-option-N`. */
  idPrefix: string;
  inputId?: string;
  inputRef?: Ref<HTMLInputElement>;
  ariaLabel: string;
  placeholder?: string;
  disabled?: boolean;
  /** Extra text on the right of a result row (F1 shows the balance). */
  renderMeta?: (student: T) => ReactNode;
  /** When set, each option gets `data-testid={testIdPrefix + studentCode}`. */
  testIdPrefix?: string;
  /** Slots inside the input field, before and after the input. */
  fieldPrefix?: ReactNode;
  fieldSuffix?: ReactNode;
  fieldClassName?: string;
  inputClassName?: string;
}

/**
 * Search-as-you-type account picker used by F1 ordering and the face-tablet binding page: ArrowUp/Down move,
 * Enter selects (stopped from reaching global shortcuts), IME composition is ignored. The nearest positioned
 * ancestor anchors the dropdown. Renders a fragment so the caller owns the surrounding layout.
 */
export function StudentSearchBox<T extends SearchableStudent>({
  students, query, onQueryChange, onSelect, idPrefix, inputId, inputRef, ariaLabel, placeholder, disabled,
  renderMeta, testIdPrefix, fieldPrefix, fieldSuffix, fieldClassName = '', inputClassName = '',
}: StudentSearchBoxProps<T>) {
  // Any change of the query (typed here, or set or cleared by a page shortcut) puts the highlight back on the first result.
  const [highlight, setHighlight] = useState(0);
  const [highlightedQuery, setHighlightedQuery] = useState(query);
  if (highlightedQuery !== query) {
    setHighlightedQuery(query);
    setHighlight(0);
  }
  const filtered = filterStudents(students, query);
  const visible = filtered.slice(0, STUDENT_SEARCH_LIMIT);
  const activeIndex = Math.min(highlight, Math.max(visible.length - 1, 0));
  const listboxId = `${idPrefix}-results`;

  useEffect(() => {
    document.getElementById(`${idPrefix}-option-${activeIndex}`)?.scrollIntoView?.({ block: 'nearest' });
  }, [idPrefix, activeIndex, query]);

  return (
    <>
      <div className={`student-search__field ${fieldClassName}`}>
        {fieldPrefix}
        <input
          id={inputId}
          ref={inputRef}
          className={`student-search__input ${inputClassName}`}
          type="text"
          placeholder={placeholder}
          value={query}
          onChange={event => onQueryChange(event.target.value)}
          aria-label={ariaLabel}
          autoComplete="off"
          role="combobox"
          aria-expanded={visible.length > 0}
          aria-controls={listboxId}
          aria-activedescendant={visible.length ? `${idPrefix}-option-${activeIndex}` : undefined}
          onKeyDown={event => {
            if (event.defaultPrevented || event.repeat || isCompositionKey(event.nativeEvent)
              || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
            if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && visible.length) {
              event.preventDefault();
              const next = Math.max(0, Math.min(visible.length - 1, activeIndex + (event.key === 'ArrowDown' ? 1 : -1)));
              setHighlight(next);
            } else if (event.key === 'Enter' && visible.length) {
              event.preventDefault(); event.stopPropagation(); onSelect(visible[activeIndex]);
            }
          }}
          disabled={disabled}
        />
        {fieldSuffix}
      </div>
      {filtered.length > 0 && (
        <ul id={listboxId} className="student-search__dropdown" role="listbox">
          {visible.map((student, index) => (
            <li
              key={student.studentId}
              id={`${idPrefix}-option-${index}`}
              data-highlighted={index === activeIndex}
              className={`student-search__item ${student.status === 'inactive' ? 'student-search__item--inactive' : ''}`}
              onClick={() => onSelect(student)}
              data-testid={testIdPrefix === undefined ? undefined : `${testIdPrefix}${student.studentCode}`}
              role="option"
              aria-selected={index === activeIndex}
            >
              <span className="student-search__name">
                <strong className="mono">{student.studentCode}</strong> {student.displayName}
                {student.status === 'inactive' && <span className="student-search__badge">已停用</span>}
              </span>
              {renderMeta?.(student)}
            </li>
          ))}
        </ul>
      )}
      {query.trim() && visible.length === 0 && (
        <p className="student-search__hint" role="status">沒有符合的帳戶</p>
      )}
    </>
  );
}
