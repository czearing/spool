use super::*;
use crate::models::Task;
use crate::queue::fs::{locate_task, write_task, QueuePaths};
use chrono::Duration;

fn active(root: &Path, schedule: &Schedule) -> Result<bool> {
    let Some(id) = &schedule.active_task_id else {
        return Ok(false);
    };
    let _guard = TaskGuard::acquire(&root.join("queues"), id)?;
    let paths = QueuePaths::new(root.join("queues"));
    Ok(paths.incoming.join(format!("{id}.json")).try_exists()?
        || paths.in_progress.join(format!("{id}.json")).try_exists()?)
}

pub(super) fn publish(
    root: &Path,
    schedule: &mut Schedule,
    at: DateTime<Utc>,
    suffix: &str,
) -> Result<String> {
    let id = format!("schedule-{}-{suffix}", schedule.id);
    let queues = root.join("queues");
    let paths = QueuePaths::new(&queues);
    paths.ensure_dirs()?;
    let _guard = TaskGuard::acquire(&queues, &id)?;
    let exists = [
        &paths.incoming,
        &paths.in_progress,
        &paths.completed,
        &paths.failed,
    ]
    .iter()
    .try_fold(false, |found, dir| -> Result<_> {
        Ok(found || dir.join(format!("{id}.json")).try_exists()?)
    })?;
    if exists {
        let (_, task) = locate_task(&queues, &id)?;
        anyhow::ensure!(
            task.runner_metadata
                .as_ref()
                .is_some_and(|metadata| metadata["scheduleId"] == schedule.id),
            "Scheduled task identity collision"
        );
    } else {
        validate(root, &schedule.draft)?;
        let mut task = Task::new(
            &id,
            &schedule.draft.agent,
            &schedule.draft.name,
            &schedule.draft.prompt,
        );
        task.workspace = Some(schedule.draft.workspace.clone());
        task.runner_metadata = Some(serde_json::json!({
            "runner": "schedule", "scheduleId": schedule.id, "scheduledFor": at,
        }));
        write_task(paths.incoming.join(format!("{id}.json")), &task)?;
    }
    if paths.incoming.join(format!("{id}.json")).try_exists()?
        || paths.in_progress.join(format!("{id}.json")).try_exists()?
    {
        schedule.active_task_id = Some(id.clone());
    }
    if !schedule.runs.iter().any(|run| run.task_id == id) {
        schedule.runs.insert(
            0,
            Run {
                task_id: id.clone(),
                agent: schedule.draft.agent.clone(),
                scheduled_for: at,
            },
        );
        schedule.runs.truncate(20);
    }
    schedule.last_error = None;
    Ok(id)
}

pub fn tick(root: &Path) -> Result<()> {
    tick_at(root, Utc::now())
}

pub(super) fn tick_at(root: &Path, now: DateTime<Utc>) -> Result<()> {
    if !file(root).try_exists()? {
        return Ok(());
    }
    let _guard = lock(root)?;
    let mut store = load(root)?;
    let mut changed = false;
    for index in 0..store.schedules.len() {
        let schedule = &mut store.schedules[index];
        if schedule.pending.is_some() {
            let expired = schedule.pending.as_ref().is_some_and(|pending| {
                !pending.suffix.starts_with("manual-") && pending.at < now - Duration::days(7)
            });
            let result = if expired {
                cancel_unpublished(root, schedule)
            } else {
                finish_pending(root, schedule)
            };
            if let Err(error) = result {
                schedule.last_error = Some(format!("{error:#}"));
            }
            save(root, &store)?;
            continue;
        }
        if !schedule.draft.enabled {
            continue;
        }
        let Some(at) = timing::due(schedule, now) else {
            continue;
        };
        let outcome = (|| -> Result<bool> {
            let publish = at >= now - Duration::days(7) && !active(root, schedule)?;
            schedule.next_run_at = timing::next(&schedule.draft.timing, at)
                .filter(|next| *next > now)
                .or_else(|| timing::next(&schedule.draft.timing, now));
            schedule.last_error = None;
            if publish {
                schedule.pending = Some(Pending {
                    at,
                    suffix: at.timestamp().to_string(),
                });
            }
            Ok(publish)
        })();
        match outcome {
            Ok(true) => {
                // Persist intent before the queue write, so restart recovery does
                // not lose an occurrence or publish a newer one on top of it.
                save(root, &store)?;
                let schedule = &mut store.schedules[index];
                if let Err(error) = finish_pending(root, schedule) {
                    schedule.last_error = Some(format!("{error:#}"));
                }
            }
            Err(error) => store.schedules[index].last_error = Some(format!("{error:#}")),
            _ => {}
        }
        changed = true;
    }
    if changed {
        save(root, &store)?;
    }
    Ok(())
}

pub(super) fn prepare_run(
    root: &Path,
    schedule: &mut Schedule,
    request: &str,
    now: DateTime<Utc>,
) -> Result<String> {
    let request = uuid::Uuid::parse_str(request).context("Run now needs a UUID requestId")?;
    let suffix = format!("manual-{request}");
    let id = format!("schedule-{}-{suffix}", schedule.id);
    if schedule.runs.iter().any(|run| run.task_id == id) {
        return Ok(id);
    }
    // Retried requests remain idempotent even after their recent-history entry expires.
    let exists = ["incoming", "in_progress", "completed", "failed"]
        .iter()
        .try_fold(false, |found, status| -> Result<_> {
            Ok(found
                || root
                    .join("queues")
                    .join(status)
                    .join(format!("{id}.json"))
                    .try_exists()?)
        })?;
    anyhow::ensure!(
        exists || !active(root, schedule)?,
        "This scheduled task is already queued or running"
    );
    if exists {
        return Ok(id);
    }
    if schedule
        .pending
        .as_ref()
        .is_some_and(|pending| pending.suffix == suffix)
    {
        return Ok(id);
    }
    anyhow::ensure!(
        schedule.pending.is_none(),
        "A scheduled occurrence is awaiting publication"
    );
    schedule.pending = Some(Pending { at: now, suffix });
    Ok(id)
}

pub(super) fn finish_pending(root: &Path, schedule: &mut Schedule) -> Result<()> {
    if let Some(pending) = schedule.pending.clone() {
        publish(root, schedule, pending.at, &pending.suffix)?;
        schedule.pending = None;
    }
    Ok(())
}

pub(super) fn cancel_unpublished(root: &Path, schedule: &mut Schedule) -> Result<()> {
    let Some(pending) = &schedule.pending else {
        return Ok(());
    };
    let id = format!("schedule-{}-{}", schedule.id, pending.suffix);
    let guard = TaskGuard::acquire(&root.join("queues"), &id)?;
    let exists = ["incoming", "in_progress", "completed", "failed"]
        .iter()
        .try_fold(false, |found, status| -> Result<_> {
            Ok(found
                || root
                    .join("queues")
                    .join(status)
                    .join(format!("{id}.json"))
                    .try_exists()?)
        })?;
    drop(guard);
    if exists {
        finish_pending(root, schedule)?;
    } else {
        schedule.pending = None;
    }
    Ok(())
}
