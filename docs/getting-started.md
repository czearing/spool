# Get started with Spool

## Install

Download the Windows x64 installer from
[the latest release](https://github.com/czearing/spool/releases/latest).
Release assets include SHA-256 checksums. Installers are currently unsigned;
Windows may display a SmartScreen warning.

The desktop installer includes its Node runtime, Rust engine, automation workers,
and SDK-matched Copilot runtime. You do not need a development checkout to use it.
Agent execution requires an authenticated GitHub Copilot account with access to
the selected model and the repositories you intend to change.

## Add a project

Open Spool, choose **Add project**, and give it a name. A project's data directory
is not an agent's working repository: each agent can have its own workspace.

New projects keep their data in the configured project storage location.
Existing projects stay in their original folders. Connecting a project does not
copy its queues or transcripts into the application's installation directory.

## Add an agent

Create an agent, give it focused instructions, and select its model and run
limit. Configure its workspace before asking it to work in a repository.
Instructions are stored in the project's `agents\<name>.md` file; settings changes
preserve the instruction body. To set a default checkout, add this field to that
file's existing frontmatter, keeping its other fields:

```yaml
default_workspace: "C:\\Code\\my-project"
```

The folder must already exist. An explicit task workspace takes precedence.

An agent's run limit controls admission, not termination. Lowering a limit never
stops already-running work. Workspaces and provider sessions remain exclusively
owned even when an agent permits multiple runs.

See [agent settings](agent-settings.md) for shared instructions, model discovery,
workspace defaults, and the native MCP interface.

## Start a conversation

Select an agent and send a message. The conversation shows assistant replies and
tool activity; task views expose queue state and logs. Follow-up messages remain
bound to the saved provider session rather than reconstructing context from old
transcripts.

An accepted message is not necessarily delivered yet. Work may wait for an
occupied agent slot, workspace preparation, or a paused task. Inspect its state
and reported error instead of sending duplicate requests.

## Scheduled tasks

Open **Scheduled tasks** and choose **New scheduled task**. Select an existing
agent, enter the complete prompt and an existing absolute working folder, and
choose Manual, an interval in minutes, Daily, Weekdays, or Weekly. Calendar
schedules use the computer's local time. No feature flag or workflow graph is
required.

Use **Run now**, **Pause**/**Resume**, **Edit**, or **Delete** on a saved task.
Recent runs link to ordinary agent conversations. Every run starts a fresh
session with the agent's configured model, instructions, and permission policy.
The scheduler does not change branches, install dependencies, or grant extra
permissions.

Execution is local: the computer must be awake. Once started, the project daemon
continues after the desktop window closes. On wake or restart, only the latest
missed occurrence within seven days is eligible. A queued or running occurrence
prevents overlap; skipped occurrences are not replayed. Pausing stops future
runs, not active work. Resuming starts a new schedule from the current time.
Deleting a schedule preserves its tasks and conversations.

Legacy workflow files remain untouched for reference, but graphs, webhook
triggers, and scanner workers are no longer launched. Recreate wanted automation
as scheduled prompts; integration-specific graphs are not silently converted.
An older live daemon is never stopped automatically to enable scheduling.

For integrations, `spool --root <project> schedules` accepts one JSON request on
stdin and returns JSON on stdout. Operations are `list`, `create`, `update`,
`delete`, and `run`. Create and Run require stable UUID `requestId` values for
safe retries; Update and Delete require the saved `revision`. For example:

```powershell
'{"operation":"list"}' | spool --root C:\Projects\my-project schedules
```

Create accepts a `draft` containing `name`, `agent`, `prompt`, `workspace`,
`enabled`, and `timing`. Timing is `{"kind":"manual"}`,
`{"kind":"interval","minutes":60}`,
`{"kind":"daily","time":"09:00","weekdays":false}`, or
`{"kind":"weekly","time":"09:00","weekday":0}` (Monday is 0).
The desktop starts the daemon when enabling a schedule; CLI integrations must
start `spool --root <project> daemon --detach` themselves.

## Know what keeps running

Closing the window leaves Spool in the tray. **Quit Spool** exits the desktop
application, but project task daemons have a separate lifetime and active agent
sessions are preserved.

Do not stop an active daemon to apply an update. A running process does not load a
replacement engine merely because its file changed; update it only after its work
has safely finished.

## Inspect local state

Application settings and connected-project records live in
`%APPDATA%\com.czearing.spool`. Project directories own:

```text
agents\                 Agent definitions and instructions
queues\incoming\        Work waiting for admission
queues\in_progress\     Claimed tasks
queues\completed\       Completed tasks
queues\failed\          Failed tasks
controls\               Requests, session bindings, and runtime controls
logs\                   Task transcripts
usage\                  Usage accounting
```

These are private working files, not contribution artifacts. Redact credentials,
prompts, paths, and repository content before sharing diagnostics.
