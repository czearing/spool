import { useState } from "react";
import { useSchedules } from "../hooks/use-schedules";
import { timingLabel, type Schedule, type ScheduleDraft } from "../lib/schedules";
import { ScheduleForm } from "./schedule-form";
import { NavigationLink } from "./navigation-link";
import { Button } from "./ui/button";
import { Text } from "./ui/text";
import { Stack } from "./ui/stack";
import { Dialog } from "./ui/dialog";
import styles from "./schedules-page.module.css";

const date = (value: string) => new Date(value).toLocaleString();
export function SchedulesPage({ project, agents }: { project: string; agents: string[] }) {
  const { query, mutation } = useSchedules(project);
  const [editing, setEditing] = useState<Schedule | "new" | null>(null);
  const [deleting, setDeleting] = useState<Schedule | null>(null), [notice, setNotice] = useState("");
  const [runRequests, setRunRequests] = useState<Record<string, string>>({});
  const save = (draft: ScheduleDraft, requestId: string) => {
    mutation.mutate(editing && editing !== "new" ? {
      operation: "update", id: editing.id, revision: editing.revision, draft,
    } : { operation: "create", requestId, draft }, { onSuccess: () => { setEditing(null); setNotice("Scheduled task saved."); } });
  };
  return <Stack asChild gap={4}><main className={styles.page}>
    <Stack direction="row" align="center" justify="space-between" wrap>
      <Text asChild variant="heading"><h1>Scheduled tasks</h1></Text>
      <Button variant="primary" disabled={!agents.length || mutation.isPending} onClick={() => {
        mutation.reset(); setEditing("new");
      }}>New scheduled task</Button>
    </Stack>
    <Text asChild tone="muted"><p>Save a prompt, folder, and schedule. Runs continue independently of this window while your computer is awake.
      Missed runs catch up once; a task already queued or running is never overlapped.</p></Text>
    {query.data && <Text asChild variant="meta" tone="muted"><p>Times use this computer&apos;s local time ({query.data.timeZone}).
      Each run starts a fresh session with the agent&apos;s configured permissions.</p></Text>}
    {query.data?.legacyConfiguration && <Text asChild><p role="status">Legacy workflow configuration was preserved, but graphs and scanner triggers are no longer executed.
      Create a scheduled prompt to replace each automation you want to keep. Existing conversations are unchanged.</p></Text>}
    {query.data?.runtimeError && query.data.schedules.some(row => row.enabled && row.timing.kind !== "manual") &&
      <Text role="alert">{query.data.runtimeError}</Text>}
    {!agents.length && <Text>Add an agent before creating a scheduled task.</Text>}
    {query.isPending && <Text role="status">Loading scheduled tasks...</Text>}
    {query.error && <Stack direction="row" gap={3}><Text role="alert">{query.error.message}</Text>
      <Button onClick={() => { void query.refetch(); }}>Retry</Button></Stack>}
    {mutation.error && !editing && !deleting && <Text role="alert">{mutation.error.message}</Text>}
    {notice && <Text role="status">{notice}</Text>}
    {query.data?.schedules.length === 0 && <Text>No scheduled tasks yet.</Text>}
    <Stack gap={4}>{query.data?.schedules.map(schedule => {
      const active = schedule.runs.some(run => ["incoming", "in_progress"].includes(run.status));
      const draft: ScheduleDraft = { name: schedule.name, agent: schedule.agent, prompt: schedule.prompt,
        workspace: schedule.workspace, timing: schedule.timing, enabled: !schedule.enabled };
      return <Stack asChild gap={3} key={schedule.id}><section className={styles.task} aria-label={schedule.name}>
        <Stack direction="row" align="center" justify="space-between" wrap>
          <Text asChild variant="heading"><h2>{schedule.name}</h2></Text>
          <Text>{active ? "Queued or running" : schedule.enabled ? timingLabel(schedule.timing) : "Paused"}</Text>
        </Stack>
        <Text asChild tone="muted"><p>{schedule.agent} · {schedule.workspace}</p></Text>
        <Text asChild><p className={styles.prompt}>{schedule.prompt}</p></Text>
        {schedule.nextRunAt && schedule.enabled && <Text variant="meta">Next run: {date(schedule.nextRunAt)}</Text>}
        {schedule.lastError && <Text role="alert">{schedule.lastError}</Text>}
        <Stack direction="row" gap={2} wrap>
          <Button disabled={mutation.isPending || active} onClick={() => {
            const requestId = runRequests[schedule.id] ?? crypto.randomUUID();
            setRunRequests(previous => ({ ...previous, [schedule.id]: requestId }));
            mutation.mutate({ operation: "run", id: schedule.id, requestId }, { onSuccess: () => {
              setRunRequests(previous => { const next = { ...previous }; delete next[schedule.id]; return next; });
              setNotice(`${schedule.name} queued. Open its run below to view the conversation.`);
            } });
          }}>Run now</Button>
          <Button disabled={mutation.isPending} onClick={() => mutation.mutate({
            operation: "update", id: schedule.id, revision: schedule.revision, draft,
          })}>{schedule.enabled ? "Pause" : "Resume"}</Button>
          <Button disabled={mutation.isPending} onClick={() => { mutation.reset(); setEditing(schedule); }}>Edit</Button>
          <Button disabled={mutation.isPending} onClick={() => { mutation.reset(); setDeleting(schedule); }}>Delete</Button>
        </Stack>
        {!!schedule.runs.length && <details><summary>Recent runs ({schedule.runs.length})</summary>
          <Stack asChild gap={2}><ul className={styles.history}>{schedule.runs.map(run => <li key={run.taskId}>
            <NavigationLink href={`/${encodeURIComponent(project)}/agents/${encodeURIComponent(run.agent)}?task=${encodeURIComponent(run.taskId)}`}>
              {date(run.scheduledFor)} — {run.status.replaceAll("_", " ")}
            </NavigationLink>
          </li>)}</ul></Stack>
        </details>}
      </section></Stack>;
    })}</Stack>
    {editing && <ScheduleForm key={editing === "new" ? "new" : editing.id}
      schedule={editing === "new" ? undefined : editing} agents={agents} pending={mutation.isPending}
      error={mutation.error?.message} onSave={save} onClose={() => setEditing(null)} />}
    {deleting && <Dialog open title={`Delete ${deleting.name}?`}
      description="Future runs will stop. Existing tasks, conversations, and running agents will not be deleted or stopped."
      onOpenChange={open => { if (!open && !mutation.isPending) setDeleting(null); }}
      footer={<Button disabled={mutation.isPending} onClick={() => mutation.mutate({
        operation: "delete", id: deleting.id, revision: deleting.revision,
      }, { onSuccess: () => { setDeleting(null); setNotice("Scheduled task deleted. Its conversations are preserved."); } })}>Delete scheduled task</Button>}>
      {mutation.error && <Text role="alert">{mutation.error.message}</Text>}
    </Dialog>}
  </main></Stack>;
}
