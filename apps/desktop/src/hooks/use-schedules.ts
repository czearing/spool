import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { appFetch } from "../platform/request";
import type { ScheduleChange, Schedules } from "../lib/schedules";

export function useSchedules(project: string) {
  const client = useQueryClient(), key = ["schedules", project];
  const url = `/api/projects/${encodeURIComponent(project)}/schedules`;
  const query = useQuery<Schedules>({ queryKey: key, queryFn: async ({ signal }) => {
    const response = await appFetch(url, { signal }), value = await response.json();
    if (!response.ok) throw new Error(value.error ?? "Could not load scheduled tasks.");
    return value;
  }, refetchInterval: 15000, refetchOnWindowFocus: true });
  const mutation = useMutation({ retry: false, networkMode: "always",
    mutationFn: async (change: ScheduleChange) => {
      const response = await appFetch(url, { method: "POST",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify(change) });
      const value = await response.json();
      if (!response.ok) throw new Error(value.error ?? "Could not save the scheduled task.");
      return value as { taskId?: string; agent?: string };
    }, onSuccess: () => { void client.invalidateQueries({ queryKey: key }); },
  });
  return { query, mutation };
}
