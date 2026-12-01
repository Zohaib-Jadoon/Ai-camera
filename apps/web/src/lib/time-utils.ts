/** Parses strict 24-hour "HH:mm" or "HH:mm:ss" timestamps into whole minutes since midnight. */
export function parseTimeMinutes(value: string | null | undefined): number {
  if (typeof value !== 'string') {
    throw new Error('Time value must be a string');
  }
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(value.trim());
  if (!match) {
    throw new Error(`Invalid time format: ${value}`);
  }
  const hours = Number(match[1]);
  const mins = Number(match[2]);
  const secs = match[3] !== undefined ? Number(match[3]) : 0;
  if (
    !Number.isInteger(hours) ||
    !Number.isInteger(mins) ||
    !Number.isInteger(secs) ||
    hours < 0 ||
    hours > 23 ||
    mins < 0 ||
    mins > 59 ||
    secs < 0 ||
    secs > 59
  ) {
    throw new Error(`Out-of-range time value: ${value}`);
  }
  return hours * 60 + mins;
}

export function tryParseTimeMinutes(value: string | null | undefined): number | null {
  try {
    return parseTimeMinutes(value);
  } catch {
    return null;
  }
}
