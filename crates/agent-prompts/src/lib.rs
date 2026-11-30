use anyhow::{Context, Result};
use std::path::{Path, PathBuf};

fn path_field(header: &str, name: &str) -> Result<Option<PathBuf>> {
    let mut sources = header.lines().filter_map(|line| {
        let (key, value) = line.split_once(':')?;
        (key.trim() == name).then_some(value.trim())
    });
    let Some(source) = sources.next() else {
        return Ok(None);
    };
    anyhow::ensure!(sources.next().is_none(), "Duplicate {name} field");
    let file: String =
        serde_json::from_str(source).with_context(|| format!("{name} must be a JSON string"))?;
    let path = PathBuf::from(file);
    anyhow::ensure!(path.is_absolute(), "{name} must be an absolute path");
    Ok(Some(path))
}
pub fn default_workspace(header: &str) -> Result<Option<PathBuf>> {
    path_field(header, "default_workspace")
}
/// Explicit assignments win; restored sessions never adopt a changed agent default.
pub fn working_directory(
    explicit: Option<&str>,
    default: Option<&Path>,
    resumed: bool,
) -> Result<Option<PathBuf>> {
    let workspace = explicit
        .map(Path::new)
        .or_else(|| if resumed { None } else { default });
    if let Some(path) = workspace {
        anyhow::ensure!(
            path.is_absolute() && path.is_dir(),
            "Agent workspace is unavailable: {}",
            path.display()
        );
    }
    Ok(workspace.map(Path::to_path_buf))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn working_directories_require_explicit_existing_assignments() -> Result<()> {
        let root = std::env::temp_dir();
        let header = format!("default_workspace: {}", json!(root.to_string_lossy()));
        assert_eq!(default_workspace(&header)?, Some(root.clone()));
        assert_eq!(
            working_directory(None, Some(&root), false)?,
            Some(root.clone())
        );
        assert_eq!(working_directory(None, Some(&root), true)?, None);
        let missing = root.join(format!("missing-{}", std::process::id()));
        assert_eq!(
            working_directory(root.to_str(), Some(&missing), false)?,
            Some(root.clone())
        );
        assert!(working_directory(None, Some(&missing), false).is_err());
        assert_eq!(working_directory(None, Some(&missing), true)?, None);
        for resumed in [false, true] {
            assert!(working_directory(missing.to_str(), Some(&root), resumed).is_err());
        }
        assert_eq!(working_directory(None, None, false)?, None);
        assert!(default_workspace("default_workspace: \"relative\"").is_err());
        assert!(default_workspace(&format!("{header}\n{header}")).is_err());
        Ok(())
    }
}
