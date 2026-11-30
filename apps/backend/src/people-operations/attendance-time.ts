/** Calendar dates are evaluated in the participant's configured IANA timezone. */
export function attendanceDays(
  timestamp: Date,
  timezone: string,
  start: number,
  end: number,
) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(timestamp);
  const part = (type: string) => parts.find((p) => p.type === type)!.value;
  const day = `${part('year')}-${part('month')}-${part('day')}`;
  const minute = Number(part('hour')) * 60 + Number(part('minute'));
  const previous = new Date(`${day}T12:00:00Z`);
  previous.setUTCDate(previous.getUTCDate() - 1);
  return {
    daily: day,
    shift:
      start > end && minute < end ? previous.toISOString().slice(0, 10) : day,
  };
}
