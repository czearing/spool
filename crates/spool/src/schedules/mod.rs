mod api;
mod runtime;
mod timing;

use anyhow::{Context, Result};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::path::Path;

use crate::queue::fs::{write_json, TaskGuard};

pub use api::command;
pub use runtime::tick;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Timing {
    Manual,
    Interval { minutes: u32 },
    Daily { time: String, weekdays: bool },
    Weekly { time: String, weekday: u32 },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Draft {
    pub name: String,
    pub agent: String,
    pub prompt: String,
    pub workspace: String,
    pub timing: Timing,
    pub enabled: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Run {
    pub task_id: String,
    pub agent: String,
    pub scheduled_for: DateTime<Utc>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Schedule {
    pub id: String,
    pub revision: String,
    #[serde(flatten)]
    pub draft: Draft,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub next_run_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub runs: Vec<Run>,
    pub last_error: Option<String>,
    #[serde(default)]
    pub active_task_id: Option<String>,
    #[serde(default)]
    pub pending: Option<Pending>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Pending {
    at: DateTime<Utc>,
    suffix: String,
}

#[derive(Default, Serialize, Deserialize)]
struct Store {
    version: u32,
    schedules: Vec<Schedule>,
}

fn file(root: &Path) -> std::path::PathBuf {
    root.join("controls").join("schedules.json")
}

fn load(root: &Path) -> Result<Store> {
    match std::fs::read(file(root)) {
        Ok(bytes) => {
            let store: Store = serde_json::from_slice(&bytes)?;
            anyhow::ensure!(store.version == 1, "Unsupported scheduled-task version");
            Ok(store)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Store {
            version: 1,
            ..Store::default()
        }),
        Err(error) => Err(error.into()),
    }
}

fn save(root: &Path, store: &Store) -> Result<()> {
    write_json(file(root), store)
}

fn lock(root: &Path) -> Result<TaskGuard> {
    TaskGuard::acquire(&root.join("queues"), "spool-schedules")
}

fn validate(root: &Path, draft: &Draft) -> Result<()> {
    anyhow::ensure!(
        !draft.name.trim().is_empty() && draft.name.len() <= 120,
        "Name must contain 1-120 bytes"
    );
    anyhow::ensure!(
        !draft.prompt.trim().is_empty() && draft.prompt.len() <= 64000,
        "Prompt must contain 1-64000 bytes"
    );
    crate::queue::fs::validate_id(&draft.agent)?;
    crate::models::AgentConfig::from_file(root.join("agents").join(format!("{}.md", draft.agent)))
        .context("Choose an existing agent")?;
    let workspace = Path::new(&draft.workspace);
    anyhow::ensure!(
        workspace.is_absolute() && workspace.is_dir(),
        "Working folder must be an existing absolute directory"
    );
    timing::validate(&draft.timing)
}

#[cfg(test)]
mod tests;
