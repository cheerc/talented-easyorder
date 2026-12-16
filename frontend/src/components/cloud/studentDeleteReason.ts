/** Same cap as every other reason the Rules take (spec §6.1). Shared by the delete dialog and the page that sends the commands. */
export const DELETE_REASON_MAX_LENGTH = 500;

export function isValidDeleteReason(reason: string): boolean {
  const trimmed = reason.trim();
  return trimmed.length >= 1 && trimmed.length <= DELETE_REASON_MAX_LENGTH;
}
