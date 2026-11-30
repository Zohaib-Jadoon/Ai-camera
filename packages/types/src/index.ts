export type UserRole = 'ADMIN' | 'SECURITY_OPERATOR' | 'VIEWER';
export type CameraStatus = 'ONLINE' | 'OFFLINE' | 'ERROR';
export type AlertStatus = 'PENDING' | 'ACKNOWLEDGED' | 'RESOLVED';
export type AlertSeverity = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
export type AlertReviewStatus = 'PENDING' | 'CONFIRMED' | 'DISMISSED';

export interface User {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  isActive?: boolean;
  avatar_url?: string | null;
  oauth_provider?: string | null;
  createdAt?: string;
}

export interface Camera {
  id: string;
  name: string;
  rtsp_url: string;
  detect_url?: string | null;
  record_url?: string | null;
  location?: string | null;
  snapshot_url?: string | null;
  last_seen?: string | null;
  sop_name?: string | null;
  group_id?: string | null;
  status: CameraStatus;
  face_enabled?: boolean;
  face_det_size?: number;
  face_min_pixels?: number;
  face_match_threshold?: number;
  attendance_role?: string;
  movement_role?: string;
  reid_enabled?: boolean;
  reid_group?: string;
  count_enabled?: boolean;
}

export interface Detection {
  id: string;
  camera_id: string;
  object_type: string;
  confidence: number;
  timestamp: string;
  snapshot_url?: string | null;
  bbox?: [number, number, number, number];
  track_id?: number | string;
}

export interface FaceEvent {
  id: string;
  camera_id: string;
  person_id?: string | null;
  person_name?: string;
  is_known: boolean;
  confidence: number;
  timestamp: string;
}

export interface Alert {
  id: string;
  event_id?: string;
  alert_type: string;
  message?: string | null;
  status: AlertStatus;
  severity?: AlertSeverity;
  camera_id?: string | null;
  zone_id?: string | null;
  assignee_id?: string | null;
  review_status?: AlertReviewStatus;
  reviewed_by?: string | null;
  reviewed_at?: string | null;
  review_note?: string | null;
  sent_at?: string;
}

export interface ZonePoint {
  x: number;
  y: number;
}

export interface Zone {
  id: string;
  camera_id: string;
  name?: string | null;
  polygon_points: ZonePoint[] | number[][];
  rule_type: string;
}

export interface PrivacyMask {
  id: string;
  camera_id: string;
  label?: string | null;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface NotificationItem {
  id: string;
  user_id: string;
  title: string;
  message: string;
  type: string;
  read: boolean;
  resource_id?: string | null;
  createdAt: string;
}
