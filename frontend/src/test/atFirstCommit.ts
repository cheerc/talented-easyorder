import { waitFor } from '@testing-library/react';
import { expect } from 'vitest';

/**
 * Runs `act` in the DOM mutation callback of the first commit where `shown()` is true, i.e. before React's passive
 * effects of that commit: the moment a user can already see the form and press a key. Start it while `shown()` is false.
 */
export function atFirstCommit<T>(shown: () => boolean, act: () => T): () => Promise<T> {
  let seen: { value: T } | null = null;
  const observer = new MutationObserver(() => {
    if (seen || !shown()) return;
    seen = { value: act() };
  });
  observer.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
  return async () => {
    await waitFor(() => expect(seen).not.toBeNull());
    observer.disconnect();
    return seen!.value;
  };
}
