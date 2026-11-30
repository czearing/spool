export type ScheduleTiming = { kind: "manual" } | { kind: "interval"; minutes: number }
  | { kind: "daily"; time: string; weekdays: boolean } | { kind: "weekly"; time: string; weekday: number };
export type ScheduleDraft = {
  name: string; agent: string; prompt: string; workspace: string; timing: ScheduleTiming; enabled: boolean;
};
export type ScheduleRun = { taskId: string; agent: string; scheduledFor: string; status: string };
export type Schedule = ScheduleDraft & {
  id: string; revision: string; createdAt: string; updatedAt: string; nextRunAt: string | null;
  lastError: string | null; runs: ScheduleRun[];
};
export type Schedules = { schedules: Schedule[]; timeZone: string; legacyConfiguration: boolean; runtimeError?: string | null };
export type ScheduleChange = { operation: "create"; requestId: string; draft: ScheduleDraft }
  | { operation: "update"; id: string; revision: string; draft: ScheduleDraft }
  | { operation: "delete"; id: string; revision: string }
  | { operation: "run"; id: string; requestId: string };
export function timingLabel(timing: ScheduleTiming): string {
  switch (timing.kind) {
    case "manual": return "Manual";
    case "interval": return `Every ${timing.minutes === 60 ? "hour" : `${timing.minutes} minutes`}`;
    case "daily": return `${timing.weekdays ? "Weekdays" : "Daily"} at ${timing.time}`;
    case "weekly": return `${["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"][timing.weekday]} at ${timing.time}`;
  }
}
