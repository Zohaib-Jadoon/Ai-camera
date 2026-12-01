export interface AlertRuleScheduleDto {
  day_of_week: number;
  start_time: string;
  end_time: string;
}

export interface AlertRuleFormState {
  name: string;
  camera_id: string;
  zone_id: string;
  object_type: string;
  alert_type: string;
  severity: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
  schedule_mode: 'ALWAYS' | 'SCHEDULED';
  cooldown_sec: number;
  actions: Record<string, boolean>;
  schedule_days: number[];
  schedule_start_time: string;
  schedule_end_time: string;
  enabled: boolean;
}

export interface AlertRuleApiPayload {
  name: string;
  camera_id?: string;
  zone_id?: string;
  object_type?: string;
  alert_type: string;
  severity: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
  schedule_mode: 'ALWAYS' | 'SCHEDULED';
  cooldown_sec: number;
  actions: Record<string, boolean>;
  schedules?: AlertRuleScheduleDto[];
  enabled: boolean;
}

export const WEEKDAY_OPTIONS: ReadonlyArray<{ value: number; label: string }> = [
  { value: 0, label: 'Sun' },
  { value: 1, label: 'Mon' },
  { value: 2, label: 'Tue' },
  { value: 3, label: 'Wed' },
  { value: 4, label: 'Thu' },
  { value: 5, label: 'Fri' },
  { value: 6, label: 'Sat' },
];

export const ACTION_KEYS = ['notify', 'email', 'webhook', 'record', 'escalate'] as const;

export function alertRuleToApi(form: AlertRuleFormState): AlertRuleApiPayload {
  const cooldown = Number.isFinite(form.cooldown_sec) ? Math.max(0, Math.round(form.cooldown_sec)) : 60;
  const normalizedActions: Record<string, boolean> = {};
  for (const [key, enabled] of Object.entries(form.actions)) {
    if (enabled) normalizedActions[key] = true;
  }

  const schedules =
    form.schedule_mode === 'SCHEDULED'
      ? form.schedule_days
          .filter((day) => Number.isInteger(day) && day >= 0 && day <= 6)
          .map((day_of_week) => ({
            day_of_week,
            start_time: form.schedule_start_time || '09:00',
            end_time: form.schedule_end_time || '17:00',
          }))
      : undefined;

  return {
    name: form.name.trim(),
    ...(form.camera_id ? { camera_id: form.camera_id } : {}),
    ...(form.zone_id ? { zone_id: form.zone_id } : {}),
    ...(form.object_type.trim() ? { object_type: form.object_type.trim() } : {}),
    alert_type: form.alert_type.trim(),
    severity: form.severity,
    schedule_mode: form.schedule_mode,
    cooldown_sec: cooldown,
    actions: normalizedActions,
    ...(schedules !== undefined ? { schedules } : {}),
    enabled: Boolean(form.enabled),
  };
}

export function alertRuleFromApi(rule: {
  name: string;
  camera_id?: string | null;
  zone_id?: string | null;
  object_type?: string | null;
  alert_type: string;
  severity: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
  schedule_mode: 'ALWAYS' | 'SCHEDULED';
  cooldown_sec?: number;
  actions?: Record<string, boolean> | null;
  schedules?: AlertRuleScheduleDto[] | null;
  enabled: boolean;
}): AlertRuleFormState {
  const schedules = Array.isArray(rule.schedules) ? rule.schedules : [];
  const actions: Record<string, boolean> = {};
  if (rule.actions && typeof rule.actions === 'object') {
    for (const [key, value] of Object.entries(rule.actions)) {
      actions[key] = Boolean(value);
    }
  }
  return {
    name: rule.name,
    camera_id: rule.camera_id ?? '',
    zone_id: rule.zone_id ?? '',
    object_type: rule.object_type ?? '',
    alert_type: rule.alert_type,
    severity: rule.severity,
    schedule_mode: rule.schedule_mode,
    cooldown_sec: typeof rule.cooldown_sec === 'number' ? rule.cooldown_sec : 60,
    actions,
    schedule_days: schedules.map((s) => s.day_of_week),
    schedule_start_time: schedules[0]?.start_time ?? '09:00',
    schedule_end_time: schedules[0]?.end_time ?? '17:00',
    enabled: Boolean(rule.enabled),
  };
}
