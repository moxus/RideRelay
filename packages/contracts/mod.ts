export type Language = "auto" | "de" | "en";
export interface Settings {
  language: Language;
  sourceDir: string;
  backupDir: string;
  autoSync: boolean;
  notifySuccess: boolean;
  notifyFailure: boolean;
}
export type ActivityStatus =
  | "ready"
  | "syncing"
  | "synced"
  | "duplicate"
  | "failed"
  | "uncertain";
export interface Activity {
  id: string;
  hash: string;
  name: string;
  sourcePath: string;
  backupPath: string | null;
  startedAt: string;
  duration: number;
  distance: number;
  avgPower: number | null;
  avgHeartRate: number | null;
  avgCadence: number | null;
  status: ActivityStatus;
  attempts: number;
  error: string | null;
  garminId: string | null;
  syncedAt: string | null;
}
export interface SessionTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  clientId: string;
}
export interface TokenStore {
  load(): Promise<SessionTokens | null>;
  save(tokens: SessionTokens): Promise<void>;
  clear(): Promise<void>;
}
export interface GarminAdapter {
  findActivity?(
    activity: Pick<Activity, "startedAt" | "duration" | "distance">,
  ): Promise<string | null>;
  connected(): Promise<boolean>;
  login(
    email: string,
    password: string,
    mfa: () => Promise<string>,
  ): Promise<void>;
  profile(): Promise<{ displayName: string }>;
  logout(): Promise<void>;
  /**
   * Rejects with `definite: true` when the file was certainly not accepted and
   * additionally `account: true` when sign-in, network or quota is the cause.
   * Every other rejection counts as an unknown outcome. Messages are public.
   */
  upload(
    bytes: Uint8Array,
    filename: string,
  ): Promise<{ duplicate: boolean; activityId: string | null }>;
}
/** A disturbance that belongs to no single activity; retried in the background. */
export interface Problem {
  /** Public German message, also the translation ID. */
  message: string;
  detail: string | null;
  /** The source folder or one of its files could not be read. */
  unreadable?: true;
}
export interface Snapshot {
  settings: Settings;
  activities: Activity[];
  connected: boolean;
  sourceExists: boolean;
  /** FIT files currently in the source folder. */
  sourceFiles: number;
  scanning: boolean;
  problems: Problem[];
  demo: boolean;
}
export interface SyncService {
  snapshot(): Promise<Snapshot>;
  scan(): Promise<Activity[]>;
  reconcile(id?: string): Promise<Activity[]>;
  saveSettings(settings: Partial<Settings>): Promise<Settings>;
  /**
   * Uploads ready rides, or one ride by ID. `resendUncertain` also sends one ride
   * whose earlier outcome is unknown; only a person who checked Garmin may ask
   * for it, never a background run. `proceed` is asked before each ride and ends
   * the run once it returns false.
   */
  sync(
    id?: string,
    options?: { resendUncertain?: boolean; proceed?: () => Promise<boolean> },
  ): Promise<Activity[]>;
  /**
   * Uploads all ready rides, earlier ones included. `alwaysSync` does so even
   * while `autoSync` is off. Close the service only after this has ended.
   */
  watch(
    signal: AbortSignal,
    options?: { alwaysSync?: boolean; onProblem?: (problem: Problem) => void },
  ): Promise<void>;
  close(): void;
}
