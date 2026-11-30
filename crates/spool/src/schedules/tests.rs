use super::*;
use crate::queue::fs::{read_task, QueuePaths};
use chrono::Duration;
use serde_json::json;

struct Fixture(std::path::PathBuf);
impl Fixture {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!("spool-schedules-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join("agents")).unwrap();
        std::fs::write(root.join("agents").join("research.md"), "Do research.").unwrap();
        QueuePaths::new(root.join("queues")).ensure_dirs().unwrap();
        Self(root)
    }
    fn create(&self, now: DateTime<Utc>, timing: Timing) -> Schedule {
        let value = api::request(
            &self.0,
            json!({
                "operation": "create", "requestId": uuid::Uuid::new_v4().to_string(),
                "draft": { "name": "Research", "agent": "research", "prompt": "Find improvements.",
                    "workspace": self.0, "timing": timing, "enabled": true }
            }),
            now,
        )
        .unwrap();
        serde_json::from_value(value["schedule"].clone()).unwrap()
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).unwrap();
    }
}
fn at() -> DateTime<Utc> {
    "2026-11-24T10:00:00Z".parse().unwrap()
}

#[test]
fn catches_up_latest_once_and_skips_overlapping_runs_without_replay() -> Result<()> {
    let fixture = Fixture::new();
    fixture.create(at(), Timing::Interval { minutes: 5 });
    let now = at() + Duration::days(30) + Duration::minutes(2);
    runtime::tick_at(&fixture.0, now)?;
    runtime::tick_at(&fixture.0, now)?;
    let first = load(&fixture.0)?.schedules.remove(0);
    assert_eq!(first.runs.len(), 1);
    assert_eq!(first.runs[0].scheduled_for, now - Duration::minutes(2));
    assert_eq!(first.next_run_at, Some(now + Duration::minutes(3)));
    let task = read_task(
        fixture
            .0
            .join("queues")
            .join("incoming")
            .join(format!("{}.json", first.runs[0].task_id)),
    )?;
    assert!(task.session_id.is_none());
    assert_eq!(task.prompt, "Find improvements.");
    assert_eq!(
        task.workspace,
        Some(fixture.0.to_string_lossy().into_owned())
    );
    runtime::tick_at(&fixture.0, now + Duration::minutes(30))?;
    assert_eq!(load(&fixture.0)?.schedules[0].runs.len(), 1);
    Ok(())
}

#[test]
fn expired_pending_skips_unpublished_timers_but_recovers_published_and_manual_work() -> Result<()> {
    for (manual, published) in [(false, false), (false, true), (true, false)] {
        let fixture = Fixture::new();
        fixture.create(at(), Timing::Manual);
        let mut store = load(&fixture.0)?;
        store.schedules[0].pending = Some(Pending {
            at: at(),
            suffix: if manual {
                format!("manual-{}", uuid::Uuid::new_v4())
            } else {
                at().timestamp().to_string()
            },
        });
        save(&fixture.0, &store)?;
        if published {
            runtime::finish_pending(&fixture.0, &mut store.schedules[0])?;
        }
        runtime::tick_at(&fixture.0, at() + Duration::days(8))?;
        let schedule = load(&fixture.0)?.schedules.remove(0);
        assert!(schedule.pending.is_none());
        assert_eq!(schedule.runs.len(), usize::from(manual || published));
        assert_eq!(
            std::fs::read_dir(fixture.0.join("queues").join("incoming"))?.count(),
            usize::from(manual || published)
        );
    }
    Ok(())
}

#[test]
fn recovers_publication_after_crash_before_acknowledgement() -> Result<()> {
    let fixture = Fixture::new();
    fixture.create(at(), Timing::Interval { minutes: 5 });
    let mut store = load(&fixture.0)?;
    let occurrence = at() + Duration::minutes(5);
    store.schedules[0].pending = Some(Pending {
        at: occurrence,
        suffix: occurrence.timestamp().to_string(),
    });
    save(&fixture.0, &store)?;
    let mut uncommitted = store.schedules[0].clone();
    runtime::finish_pending(&fixture.0, &mut uncommitted)?;
    runtime::tick_at(&fixture.0, at() + Duration::hours(2))?;
    let recovered = load(&fixture.0)?;
    assert!(recovered.schedules[0].pending.is_none());
    assert_eq!(recovered.schedules[0].runs.len(), 1);
    assert_eq!(
        recovered.schedules[0].runs[0].task_id,
        uncommitted.runs[0].task_id
    );
    assert_eq!(
        std::fs::read_dir(fixture.0.join("queues").join("incoming"))?.count(),
        1
    );
    Ok(())
}

#[test]
fn manual_retry_and_deletion_preserve_one_task_and_history() -> Result<()> {
    let fixture = Fixture::new();
    let schedule = fixture.create(at(), Timing::Manual);
    let input = json!({ "operation": "run", "id": schedule.id, "requestId": uuid::Uuid::new_v4().to_string() });
    let first = api::request(&fixture.0, input.clone(), at())?;
    assert_eq!(
        first,
        api::request(&fixture.0, input, at() + Duration::hours(1))?
    );
    assert!(api::request(
        &fixture.0,
        json!({ "operation": "run", "id": schedule.id,
        "requestId": uuid::Uuid::new_v4().to_string() }),
        at()
    )
    .is_err());
    assert!(api::request(
        &fixture.0,
        json!({ "operation": "delete", "id": schedule.id, "revision": "stale" }),
        at()
    )
    .is_err());
    api::request(
        &fixture.0,
        json!({ "operation": "delete", "id": schedule.id, "revision": schedule.revision }),
        at(),
    )?;
    assert!(load(&fixture.0)?.schedules.is_empty());
    assert!(fixture
        .0
        .join("queues")
        .join("incoming")
        .join(format!("{}.json", first["taskId"].as_str().unwrap()))
        .exists());
    Ok(())
}

#[test]
fn pausing_resets_cursor_and_rejects_stale_updates_and_unknown_fields() -> Result<()> {
    let fixture = Fixture::new();
    let mut schedule = fixture.create(at(), Timing::Interval { minutes: 10 });
    schedule.draft.enabled = false;
    let input = json!({ "operation": "update", "id": schedule.id, "revision": schedule.revision, "draft": schedule.draft });
    api::request(&fixture.0, input.clone(), at() + Duration::minutes(1))?;
    assert!(api::request(&fixture.0, input, at()).is_err());
    runtime::tick_at(&fixture.0, at() + Duration::days(3))?;
    let mut paused = load(&fixture.0)?.schedules.remove(0);
    assert!(paused.runs.is_empty());
    paused.draft.enabled = true;
    api::request(
        &fixture.0,
        json!({ "operation": "update", "id": paused.id,
        "revision": paused.revision, "draft": paused.draft }),
        at() + Duration::days(3),
    )?;
    assert_eq!(
        load(&fixture.0)?.schedules[0].next_run_at,
        Some(at() + Duration::days(3) + Duration::minutes(10))
    );
    assert!(api::request(
        &fixture.0,
        json!({ "operation": "list", "unexpected": true }),
        at()
    )
    .is_err());
    Ok(())
}

#[test]
fn failed_publication_keeps_durable_intent_and_does_not_duplicate_on_repair() -> Result<()> {
    let fixture = Fixture::new();
    fixture.create(at(), Timing::Interval { minutes: 5 });
    std::fs::remove_file(fixture.0.join("agents").join("research.md"))?;
    runtime::tick_at(&fixture.0, at() + Duration::minutes(5))?;
    assert!(load(&fixture.0)?.schedules[0].pending.is_some());
    assert!(load(&fixture.0)?.schedules[0].last_error.is_some());
    std::fs::write(fixture.0.join("agents").join("research.md"), "Do research.")?;
    runtime::tick_at(&fixture.0, at() + Duration::minutes(30))?;
    runtime::tick_at(&fixture.0, at() + Duration::minutes(30))?;
    let schedule = load(&fixture.0)?.schedules.remove(0);
    assert_eq!(schedule.runs.len(), 1);
    assert!(schedule.last_error.is_none());
    Ok(())
}

#[test]
fn pausing_cancels_an_unpublished_occurrence_without_losing_published_work() -> Result<()> {
    let fixture = Fixture::new();
    fixture.create(at(), Timing::Interval { minutes: 5 });
    let mut store = load(&fixture.0)?;
    store.schedules[0].pending = Some(Pending {
        at: at(),
        suffix: at().timestamp().to_string(),
    });
    save(&fixture.0, &store)?;
    let mut schedule = store.schedules.remove(0);
    schedule.draft.enabled = false;
    api::request(
        &fixture.0,
        json!({ "operation": "update", "id": schedule.id,
        "revision": schedule.revision, "draft": schedule.draft }),
        at(),
    )?;
    runtime::tick_at(&fixture.0, at() + Duration::days(1))?;
    assert!(load(&fixture.0)?.schedules[0].pending.is_none());
    assert_eq!(
        std::fs::read_dir(fixture.0.join("queues").join("incoming"))?.count(),
        0
    );
    Ok(())
}

#[test]
fn stale_infrequent_occurrences_are_not_replayed_and_completed_runs_get_fresh_sessions(
) -> Result<()> {
    let fixture = Fixture::new();
    fixture.create(
        at(),
        Timing::Interval {
            minutes: 60 * 24 * 30,
        },
    );
    runtime::tick_at(&fixture.0, at() + Duration::days(40))?;
    assert!(load(&fixture.0)?.schedules[0].runs.is_empty());
    runtime::tick_at(&fixture.0, at() + Duration::days(60))?;
    let id = load(&fixture.0)?.schedules[0].runs[0].task_id.clone();
    let queues = QueuePaths::new(fixture.0.join("queues"));
    std::fs::rename(
        queues.incoming.join(format!("{id}.json")),
        queues.completed.join(format!("{id}.json")),
    )?;
    runtime::tick_at(&fixture.0, at() + Duration::days(90))?;
    let schedule = load(&fixture.0)?.schedules.remove(0);
    assert_eq!(schedule.runs.len(), 2);
    assert_ne!(schedule.runs[0].task_id, id);
    assert!(read_task(
        queues
            .incoming
            .join(format!("{}.json", schedule.runs[0].task_id))
    )?
    .session_id
    .is_none());
    Ok(())
}

#[test]
fn simultaneous_create_retries_publish_one_schedule_and_reject_identity_reuse() -> Result<()> {
    let fixture = Fixture::new();
    let draft = Draft {
        name: "One task".into(),
        agent: "research".into(),
        prompt: "Exact task".into(),
        workspace: fixture.0.to_string_lossy().into_owned(),
        timing: Timing::Manual,
        enabled: false,
    };
    let input = json!({ "operation": "create", "requestId": uuid::Uuid::new_v4().to_string(), "draft": draft });
    std::thread::scope(|scope| {
        let handles: Vec<_> = (0..4)
            .map(|_| scope.spawn(|| api::request(&fixture.0, input.clone(), at()).unwrap()))
            .collect();
        for handle in handles {
            handle.join().unwrap();
        }
    });
    assert_eq!(load(&fixture.0)?.schedules.len(), 1);
    let mut changed = input;
    changed["draft"]["prompt"] = json!("Different instructions");
    assert!(api::request(&fixture.0, changed, at()).is_err());
    Ok(())
}
