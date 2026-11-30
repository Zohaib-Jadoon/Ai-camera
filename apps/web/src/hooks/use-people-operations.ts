'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';

export interface IntelligenceCamera {
  group_id: string | null; movement_role: string;
  id: string; name: string; status: string; updatedAt: string;
  face_enabled: boolean; face_det_size: number; face_min_pixels: number; face_match_threshold: number;
  attendance_role: string; reid_enabled: boolean; reid_group: string; count_enabled: boolean;
}
export interface AttendancePerson {
  room_entry_alerts: boolean; room_exit_alerts: boolean; room_camera_ids: string[]; room_cooldown_sec: number;
  id: string; name: string; updatedAt: string; attendance_enabled: boolean; attendance_timezone: string;
  shift_start_minute: number; shift_end_minute: number; _count?: { faceEmbeddings: number };
}
export interface AttendanceRow {
  id: string; day: string; mode: string; person: { name: string }; timezone: string;
  shift_start_minute: number; shift_end_minute: number; first_seen: string; last_seen: string;
  entry_at: string | null; exit_at: string | null; observations: number; review_status: string;
  review_note: string | null; revision: number;
}
export interface CountRow {
  id: string; name: string; status: string; stale: boolean; sample: { count: number; timestamp: string } | null;
}
export interface JourneyRow {
  id: string; global_id: string; camera_name: string; previous_camera_name: string;
  similarity: number; timestamp: string; model: string;
}
export interface RoomMovementRow {
  id: string; person_id: string; person: { name: string }; action: string; message: string;
  room_name: string; camera_name: string; timestamp: string; evidence: string; alert_id: string | null;
}

export function usePeopleQuery<T>(path: string, enabled = true, interval?: number) {
  return useQuery({ queryKey: ['people-operations', path], enabled,
    queryFn: async () => (await api.get<T>(path)).data, refetchInterval: interval, retry: false });
}
export function usePeopleUpdate() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async ({ path, body }: { path: string; body: Record<string, unknown> }) => (await api.patch(path, body)).data,
    onSuccess: async () => {
      await Promise.all(['people-operations', 'persons', 'cameras'].map((key) => client.invalidateQueries({ queryKey: [key] })));
    },
  });
}
