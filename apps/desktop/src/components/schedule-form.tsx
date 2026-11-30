import { useId, useState } from "react";
import type { Schedule, ScheduleDraft, ScheduleTiming } from "../lib/schedules";
import { Dialog } from "./ui/dialog";
import { Input } from "./ui/input";
import { Textarea } from "./ui/textarea";
import { Dropdown } from "./ui/dropdown";
import { Button } from "./ui/button";
import { Stack } from "./ui/stack";
import { Text } from "./ui/text";

export function ScheduleForm({ schedule, agents, pending, error, onSave, onClose }: {
  schedule?: Schedule; agents: string[]; pending: boolean; error?: string;
  onSave: (draft: ScheduleDraft, requestId: string) => void; onClose: () => void;
}) {
  const formId = useId(), [requestId] = useState(() => crypto.randomUUID());
  const [draft, setDraft] = useState<ScheduleDraft>(() => schedule ? {
    name: schedule.name, agent: schedule.agent, prompt: schedule.prompt, workspace: schedule.workspace,
    timing: schedule.timing, enabled: schedule.enabled,
  } : {
    name: "", agent: agents[0] ?? "", prompt: "", workspace: "", timing: { kind: "daily", time: "09:00", weekdays: false }, enabled: true,
  });
  const change = (patch: Partial<ScheduleDraft>) => setDraft(value => ({ ...value, ...patch }));
  const kind = draft.timing.kind === "daily" && draft.timing.weekdays ? "weekdays" : draft.timing.kind;
  const timing = (value: string): ScheduleTiming => value === "manual" ? { kind: "manual" }
    : value === "interval" ? { kind: "interval", minutes: 60 }
    : value === "weekly" ? { kind: "weekly", time: "09:00", weekday: 0 }
    : { kind: "daily", time: "09:00", weekdays: value === "weekdays" };
  return <Dialog open presentation="form" title={schedule ? "Edit scheduled task" : "New scheduled task"}
    description="Each run starts a fresh agent conversation in this folder. Your computer must be awake."
    onOpenChange={open => { if (!open && !pending) onClose(); }}
    footer={<Button variant="primary" type="submit" form={formId} disabled={pending || !draft.agent}>
      {pending ? "Saving..." : "Save task"}
    </Button>}>
    <Stack asChild gap={4}><form id={formId} onSubmit={event => {
      event.preventDefault();
      if (!pending) onSave(draft, requestId);
    }}>
      <Input label="Name" required maxLength={120} value={draft.name} disabled={pending}
        onChange={event => change({ name: event.target.value })} />
      <Dropdown label="Agent" value={draft.agent} disabled={pending}
        options={agents.map(value => ({ value, label: value }))} onValueChange={agent => change({ agent })} />
      <Textarea label="Prompt" required rows={6} maxLength={64000} value={draft.prompt} disabled={pending}
        description="Describe the complete task. The agent uses its existing instructions and permission settings."
        onChange={event => change({ prompt: event.target.value })} />
      <Input label="Working folder" required value={draft.workspace} disabled={pending}
        description="An existing absolute folder path. No checkout or branch changes are performed by the scheduler."
        onChange={event => change({ workspace: event.target.value })} />
      <Dropdown label="Schedule" value={kind} disabled={pending}
        options={[{ value: "manual", label: "Manual" }, { value: "interval", label: "Every N minutes" },
          { value: "daily", label: "Daily" }, { value: "weekdays", label: "Weekdays" }, { value: "weekly", label: "Weekly" }]}
        onValueChange={value => change({ timing: timing(value) })} />
      {draft.timing.kind === "interval" && <Input label="Interval (minutes)" type="number" min={1} max={525600} required
        value={draft.timing.minutes} disabled={pending}
        onChange={event => change({ timing: { kind: "interval", minutes: Number(event.target.value) } })} />}
      {(draft.timing.kind === "daily" || draft.timing.kind === "weekly") && <Input label="Local time" type="time"
        required value={draft.timing.time} disabled={pending} onChange={event => {
          if (draft.timing.kind === "daily" || draft.timing.kind === "weekly") change({ timing: { ...draft.timing, time: event.target.value } });
        }} />}
      {draft.timing.kind === "weekly" && <Dropdown label="Day" value={String(draft.timing.weekday)} disabled={pending}
        options={["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"].map((label, value) => ({ value: String(value), label }))}
        onValueChange={value => { if (draft.timing.kind === "weekly") change({ timing: { ...draft.timing, weekday: Number(value) } }); }} />}
      <Dropdown label="Status" value={draft.enabled ? "enabled" : "paused"} disabled={pending}
        options={[{ value: "enabled", label: "Enabled" }, { value: "paused", label: "Paused" }]}
        onValueChange={value => change({ enabled: value === "enabled" })} />
      {error && <Text role="alert">{error}</Text>}
    </form></Stack>
  </Dialog>;
}
