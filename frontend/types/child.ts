import type { ISODateTime, UUID } from "@/types/profile";

export const CHILD_GRADES = [1, 2, 3, 4, 5] as const;

export interface ChildProfileDTO {
  readonly id: UUID;
  readonly parent_id: UUID;
  readonly alias: string;
  readonly grade: number;
  readonly settings: Record<string, unknown>;
  readonly created_at: ISODateTime;
  readonly avatar_url?: string | null;
}

export interface ChildProfileCreateDTO {
  alias: string;
  grade: number;
  settings?: Record<string, unknown>;
}

export interface ChildProfilePatchDTO {
  alias: string;
  grade: number;
  settings?: Record<string, unknown>;
}

export interface ChildVoiceSettingsPatchDTO {
  voice_id?: string | null;
  speed?: number;
  region?: "north" | "central" | "south";
  provider_mode?: "local_only" | "local_with_google_fallback";
  allow_google_tts?: boolean;
  allow_google_stt?: boolean;
}

export function isChildGrade(value: number): boolean {
  return CHILD_GRADES.some((grade) => grade === value);
}
