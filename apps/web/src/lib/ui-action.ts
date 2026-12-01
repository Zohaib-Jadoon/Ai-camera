/** Handle expected request failures at event boundaries, never globally suppress errors. */
export async function runUiAction(work: () => unknown, report: () => void = () => {
  window.dispatchEvent(new Event('madad:action-error'));
}): Promise<void> {
  try { await work(); }
  catch { report(); }
}

/** Extracts a safe user-facing error message from Axios/Fetch/Error failures without using `any`. */
export function getApiErrorMessage(err: unknown, fallback: string): string {
  if (err && typeof err === 'object') {
    const response = (err as { response?: { data?: { message?: unknown } } }).response;
    const message = response?.data?.message;
    if (typeof message === 'string' && message.trim()) return message;
    if (Array.isArray(message)) {
      const joined = message.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).join(', ');
      if (joined) return joined;
    }
    if (err instanceof Error && err.message) return err.message;
  }
  return fallback;
}
