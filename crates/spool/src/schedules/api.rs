use super::*;
use serde_json::{json, Value};
use std::io::Read;

#[derive(Deserialize)]
#[serde(tag = "operation", rename_all = "camelCase", deny_unknown_fields)]
enum Request {
    List {},
    Create {
        #[serde(rename = "requestId")]
        request_id: String,
        draft: Draft,
    },
    Update {
        id: String,
        revision: String,
        draft: Draft,
    },
    Delete {
        id: String,
        revision: String,
    },
    Run {
        id: String,
        #[serde(rename = "requestId")]
        request_id: String,
    },
}

pub fn command(root: &Path) -> Result<()> {
    let mut bytes = Vec::new();
    std::io::stdin().take(100001).read_to_end(&mut bytes)?;
    let response = if bytes.len() > 100000 {
        json!({ "error": "Scheduled-task request is too large", "status": 413 })
    } else {
        match serde_json::from_slice::<Request>(&bytes) {
            Ok(request) => match apply(root, request, Utc::now()) {
                Ok(value) => value,
                Err(error) => json!({ "error": format!("{error:#}"), "status": 400 }),
            },
            Err(error) => {
                json!({ "error": format!("Invalid scheduled-task request: {error}"), "status": 400 })
            }
        }
    };
    println!("{}", response);
    Ok(())
}

fn apply(root: &Path, request: Request, now: DateTime<Utc>) -> Result<Value> {
    let _guard = lock(root)?;
    let mut store = load(root)?;
    match request {
        Request::List {} => {
            let legacy = root
                .join(".runner")
                .join("automation")
                .join("spool-runners.json")
                .try_exists()?;
            let mut rows = Vec::new();
            for schedule in store.schedules {
                let mut row = serde_json::to_value(&schedule)?;
                let mut runs = Vec::new();
                for run in &schedule.runs {
                    let mut value = serde_json::to_value(run)?;
                    let paths = crate::queue::fs::QueuePaths::new(root.join("queues"));
                    let _task_guard = TaskGuard::acquire(&paths.base, &run.task_id)?;
                    let mut status = "missing";
                    for (name, dir) in [
                        ("incoming", &paths.incoming),
                        ("in_progress", &paths.in_progress),
                        ("completed", &paths.completed),
                        ("failed", &paths.failed),
                    ] {
                        if dir.join(format!("{}.json", run.task_id)).try_exists()? {
                            status = name;
                            break;
                        }
                    }
                    value["status"] = json!(status);
                    runs.push(value);
                }
                row["runs"] = json!(runs);
                rows.push(row);
            }
            return Ok(json!({ "schedules": rows, "legacyConfiguration": legacy,
                "timeZone": chrono::Local::now().format("%Z").to_string() }));
        }
        Request::Create { request_id, draft } => {
            let id = uuid::Uuid::parse_str(&request_id)?.to_string();
            if let Some(existing) = store.schedules.iter().find(|row| row.id == id) {
                anyhow::ensure!(
                    existing.draft == draft,
                    "Creation identity was reused for different input"
                );
                return Ok(json!({ "schedule": existing }));
            }
            anyhow::ensure!(
                store.schedules.len() < 200,
                "A project can have at most 200 scheduled tasks"
            );
            validate(root, &draft)?;
            let next_run_at = if draft.enabled {
                timing::next(&draft.timing, now)
            } else {
                None
            };
            let schedule = Schedule {
                id,
                revision: uuid::Uuid::new_v4().to_string(),
                draft,
                created_at: now,
                updated_at: now,
                next_run_at,
                runs: vec![],
                last_error: None,
                active_task_id: None,
                pending: None,
            };
            store.schedules.push(schedule.clone());
            save(root, &store)?;
            return Ok(json!({ "schedule": schedule }));
        }
        Request::Update {
            id,
            revision,
            draft,
        } => {
            let schedule = store
                .schedules
                .iter_mut()
                .find(|row| row.id == id)
                .context("Scheduled task not found")?;
            anyhow::ensure!(
                schedule.revision == revision,
                "Scheduled task changed. Refresh before editing."
            );
            validate(root, &draft)?;
            runtime::cancel_unpublished(root, schedule)?;
            if schedule.draft.timing != draft.timing || schedule.draft.enabled != draft.enabled {
                schedule.next_run_at = if draft.enabled {
                    timing::next(&draft.timing, now)
                } else {
                    None
                };
            }
            schedule.draft = draft;
            schedule.revision = uuid::Uuid::new_v4().to_string();
            schedule.updated_at = now;
            schedule.last_error = None;
        }
        Request::Delete { id, revision } => {
            let existing = store.schedules.iter().find(|row| row.id == id);
            if let Some(row) = existing {
                anyhow::ensure!(
                    row.revision == revision,
                    "Scheduled task changed. Refresh before deleting."
                );
                store.schedules.retain(|row| row.id != id);
            }
        }
        Request::Run { id, request_id } => {
            let schedule = store
                .schedules
                .iter_mut()
                .find(|row| row.id == id)
                .context("Scheduled task not found")?;
            let task_id = runtime::prepare_run(root, schedule, &request_id, now)?;
            save(root, &store)?;
            let schedule = store.schedules.iter_mut().find(|row| row.id == id).unwrap();
            runtime::finish_pending(root, schedule)?;
            let agent = schedule.draft.agent.clone();
            save(root, &store)?;
            return Ok(json!({ "taskId": task_id, "agent": agent }));
        }
    }
    save(root, &store)?;
    Ok(json!({ "ok": true }))
}

#[cfg(test)]
pub(super) fn request(root: &Path, input: Value, now: DateTime<Utc>) -> Result<Value> {
    apply(root, serde_json::from_value(input)?, now)
}
