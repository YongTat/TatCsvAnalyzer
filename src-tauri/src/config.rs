use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FileSetsConfig {
    #[serde(default = "default_version")]
    pub version: u32,
    pub file_sets: BTreeMap<String, FileSetSpec>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FileSetSpec {
    #[serde(default)]
    pub description: String,
    pub slots: BTreeMap<String, SlotSpec>,
}

/// Slot specification intentionally has NO filename `pattern` field so analysts
/// explicitly bind files to slots after choosing the active file set.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SlotSpec {
    #[serde(default)]
    pub required_columns: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct SessionContext {
    pub active_file_set: Option<String>,
    pub folder_path: Option<String>,
    pub slot_files: HashMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JoinRulesFile {
    #[serde(default = "default_version")]
    pub version: u32,
    #[serde(default)]
    pub join_rules: Vec<JoinRule>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PassCondition {
    /// "zero_rows" (== 0), "non_empty" (> 0), "eq", "lte", "gte", "lt", "gt"
    pub mode: String,
    #[serde(default)]
    pub threshold: usize,
}

impl PassCondition {
    pub fn evaluate(&self, actual: usize) -> bool {
        match self.mode.trim().to_ascii_lowercase().as_str() {
            "zero_rows" | "eq_zero" => actual == 0,
            "non_empty" | "gt_zero" => actual > 0,
            "eq" | "==" => actual == self.threshold,
            "lte" | "<=" => actual <= self.threshold,
            "gte" | ">=" => actual >= self.threshold,
            "lt" | "<" => actual < self.threshold,
            "gt" | ">" => actual > self.threshold,
            _ => actual == 0,
        }
    }

    pub fn describe(&self, actual: usize) -> String {
        let expectation = match self.mode.trim().to_ascii_lowercase().as_str() {
            "zero_rows" | "eq_zero" => "rows == 0".to_string(),
            "non_empty" | "gt_zero" => "rows > 0".to_string(),
            "eq" | "==" => format!("rows == {}", self.threshold),
            "lte" | "<=" => format!("rows <= {}", self.threshold),
            "gte" | ">=" => format!("rows >= {}", self.threshold),
            "lt" | "<" => format!("rows < {}", self.threshold),
            "gt" | ">" => format!("rows > {}", self.threshold),
            _ => "rows == 0".to_string(),
        };
        format!("Expected {} (got {})", expectation, actual)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JoinRule {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub left: JoinEndpoint,
    #[serde(default)]
    pub right: JoinEndpoint,
    #[serde(default)]
    pub keys: Vec<JoinKeySpec>,
    #[serde(default = "default_join_type")]
    pub join_type: String,
    #[serde(default)]
    pub select_columns: SelectColumnsSpec,
    #[serde(default)]
    pub precheck: PrecheckSpec,
    #[serde(default)]
    pub save_as: Option<String>,
    /// Optional raw Polars SQL query for single-table or multi-table SQL check rules (no JOIN required).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sql_query: Option<String>,
    /// Optional user-defined Pass/Fail condition evaluated during Pre-Analysis Check.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pass_condition: Option<PassCondition>,
}

impl JoinRule {
    pub fn is_sql_check(&self) -> bool {
        self.sql_query
            .as_deref()
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct JoinEndpoint {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_set: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slot: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_output: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alias: Option<String>,
}

impl JoinEndpoint {
    pub fn is_from_output(&self) -> bool {
        self.from_output
            .as_deref()
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false)
    }

    pub fn slot_key(&self) -> Option<String> {
        match (&self.file_set, &self.slot) {
            (Some(fs), Some(slot)) if !fs.trim().is_empty() && !slot.trim().is_empty() => {
                Some(format!("{fs}.{slot}"))
            }
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JoinKeySpec {
    pub left: String,
    pub right: String,
    #[serde(default = "default_true")]
    pub trim: bool,
    #[serde(default)]
    pub case_insensitive: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct SelectColumnsSpec {
    #[serde(default)]
    pub left: Vec<String>,
    #[serde(default)]
    pub right: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PrecheckSpec {
    #[serde(default = "default_true")]
    pub check_missing_columns: bool,
    #[serde(default = "default_true")]
    pub flag_unmatched_left_keys: bool,
    #[serde(default = "default_true")]
    pub flag_duplicate_right_keys: bool,
    #[serde(default = "default_sample_limit")]
    pub sample_limit: usize,
}

impl Default for PrecheckSpec {
    fn default() -> Self {
        Self {
            check_missing_columns: true,
            flag_unmatched_left_keys: true,
            flag_duplicate_right_keys: true,
            sample_limit: 25,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct LocalOverridesFile {
    #[serde(default = "default_version")]
    pub version: u32,
    #[serde(default)]
    pub file_sets: BTreeMap<String, FileSetSpec>,
    #[serde(default)]
    pub join_rules: Vec<JoinRule>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceConfigPayload {
    pub config_dir: String,
    pub file_sets: FileSetsConfig,
    pub join_rules: Vec<JoinRule>,
    pub overrides_applied: bool,
    pub warnings: Vec<String>,
}

fn default_version() -> u32 {
    2
}

fn default_join_type() -> String {
    "left".to_string()
}

fn default_true() -> bool {
    true
}

fn default_sample_limit() -> usize {
    25
}

fn ensure_writable_dir(dir: &Path) -> bool {
    if fs::create_dir_all(dir).is_err() {
        return false;
    }
    let probe = dir.join(format!(".write_probe_{}", std::process::id()));
    match fs::write(&probe, b"ok") {
        Ok(_) => {
            let _ = fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

fn is_dev_or_test_exe(exe_path: &Path) -> bool {
    let normalized = exe_path.to_string_lossy().replace('\\', "/");
    normalized.contains("/target/debug/") || normalized.contains("/target/release/deps/")
}

/// Resolves the external `config/` directory:
/// 1. Explicit `config_dir` argument if provided and non-empty (auto-created if missing).
/// 2. For standalone production executables: `<exe_dir>/config` (used if present, or auto-created
///    if `<exe_dir>` is writable), falling back to `<LOCALAPPDATA>/TatCsvAnalyser/config` only
///    when `<exe_dir>` is read-only. Never peeks at `<cwd>/../config`.
/// 3. For Cargo dev/test binaries: `<cwd>/config` or `<cwd>/../config`.
pub fn resolve_config_dir(config_dir: Option<&str>) -> Result<PathBuf, String> {
    if let Some(dir) = config_dir {
        let trimmed = dir.trim();
        if !trimmed.is_empty() {
            let path = PathBuf::from(trimmed);
            if !path.is_dir() {
                fs::create_dir_all(&path).map_err(|e| {
                    format!("Failed to create config directory '{}': {}", trimmed, e)
                })?;
            }
            return Ok(path);
        }
    }

    if let Ok(exe_path) = std::env::current_exe() {
        let dev_or_test = is_dev_or_test_exe(&exe_path);

        if !dev_or_test {
            if let Some(exe_dir) = exe_path.parent() {
                let portable = exe_dir.join("config");
                if portable.is_dir() || ensure_writable_dir(&portable) {
                    return Ok(portable);
                }
            }
        } else {
            if let Ok(cwd) = std::env::current_dir() {
                let direct = cwd.join("config");
                if direct.is_dir() {
                    return Ok(direct);
                }
                if let Some(parent) = cwd.parent() {
                    let parent_config = parent.join("config");
                    if parent_config.is_dir() {
                        return Ok(parent_config);
                    }
                }
            }
        }
    }

    // Fallback for read-only install folders (e.g., Program Files or network shares).
    let fallback = dirs::data_local_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join("TatCsvAnalyser")
        .join("config");
    fs::create_dir_all(&fallback).map_err(|e| {
        format!(
            "Failed to create fallback config directory '{}': {}",
            fallback.display(),
            e
        )
    })?;
    Ok(fallback)
}

/// Loads `file_sets.json`, `join_rules.json`, and optional `local_overrides.json`,
/// auto-creating empty v2 starter files if missing, merges overrides, and validates rule
/// endpoints and `save_as` / `from_output` ordering. Never reads any user CSV files.
pub fn load_workspace_config_from_dir(config_dir: Option<&str>) -> Result<WorkspaceConfigPayload, String> {
    let dir = resolve_config_dir(config_dir)?;
    let file_sets_path = dir.join("file_sets.json");
    let join_rules_path = dir.join("join_rules.json");
    let overrides_path = dir.join("local_overrides.json");

    if !file_sets_path.exists() {
        let starter = "{\n  \"version\": 2,\n  \"file_sets\": {}\n}\n";
        fs::write(&file_sets_path, starter)
            .map_err(|e| format!("Failed to initialize {}: {}", file_sets_path.display(), e))?;
    }

    if !join_rules_path.exists() {
        let starter = "{\n  \"version\": 2,\n  \"join_rules\": []\n}\n";
        fs::write(&join_rules_path, starter)
            .map_err(|e| format!("Failed to initialize {}: {}", join_rules_path.display(), e))?;
    }

    let file_sets_raw = fs::read_to_string(&file_sets_path)
        .map_err(|e| format!("Failed to read {}: {}", file_sets_path.display(), e))?;
    let mut file_sets: FileSetsConfig = serde_json::from_str(&file_sets_raw)
        .map_err(|e| format!("Invalid JSON in {}: {}", file_sets_path.display(), e))?;

    let join_rules_raw = fs::read_to_string(&join_rules_path)
        .map_err(|e| format!("Failed to read {}: {}", join_rules_path.display(), e))?;
    let join_rules_file: JoinRulesFile = serde_json::from_str(&join_rules_raw)
        .map_err(|e| format!("Invalid JSON in {}: {}", join_rules_path.display(), e))?;
    let mut join_rules = join_rules_file.join_rules;

    let mut overrides_applied = false;
    let mut warnings = Vec::new();

    if overrides_path.exists() {
        let overrides_raw = fs::read_to_string(&overrides_path)
            .map_err(|e| format!("Failed to read {}: {}", overrides_path.display(), e))?;
        if !overrides_raw.trim().is_empty() {
            let overrides: LocalOverridesFile = serde_json::from_str(&overrides_raw)
                .map_err(|e| format!("Invalid JSON in {}: {}", overrides_path.display(), e))?;

            if !overrides.file_sets.is_empty() || !overrides.join_rules.is_empty() {
                overrides_applied = true;
            }

            for (fs_name, fs_spec) in overrides.file_sets {
                file_sets.file_sets.insert(fs_name, fs_spec);
            }

            for override_rule in overrides.join_rules {
                if let Some(pos) = join_rules.iter().position(|r| r.name == override_rule.name) {
                    warnings.push(format!(
                        "Rule '{}' overridden by local_overrides.json",
                        override_rule.name
                    ));
                    join_rules[pos] = override_rule;
                } else {
                    join_rules.push(override_rule);
                }
            }
        }
    }

    let validation_warnings = validate_join_rules(&file_sets, &join_rules)?;
    warnings.extend(validation_warnings);

    Ok(WorkspaceConfigPayload {
        config_dir: dir.to_string_lossy().to_string(),
        file_sets,
        join_rules,
        overrides_applied,
        warnings,
    })
}

pub fn validate_join_rules(
    file_sets: &FileSetsConfig,
    rules: &[JoinRule],
) -> Result<Vec<String>, String> {
    let mut seen_rule_names = HashSet::new();
    let mut available_outputs = HashSet::new();
    let mut warnings = Vec::new();

    for rule in rules {
        let rule_name = rule.name.trim();
        if rule_name.is_empty() {
            return Err("Join rule name cannot be empty".to_string());
        }
        if !seen_rule_names.insert(rule_name.to_string()) {
            return Err(format!("Duplicate join rule name detected: '{}'", rule_name));
        }

        if rule.is_sql_check() {
            // SQL check rules may target a single table or multiple tables via raw SQL
            if rule.left.slot_key().is_some() {
                if let Some(w) = validate_endpoint(
                    &rule.left,
                    "left",
                    rule_name,
                    file_sets,
                    &available_outputs,
                )? {
                    warnings.push(w);
                }
            }
            continue;
        }

        if rule.keys.is_empty() {
            return Err(format!("Join rule '{}' must define at least one join key", rule_name));
        }

        validate_join_type(&rule.join_type, rule_name)?;
        if let Some(w) =
            validate_endpoint(&rule.left, "left", rule_name, file_sets, &available_outputs)?
        {
            warnings.push(w);
        }
        if let Some(w) =
            validate_endpoint(&rule.right, "right", rule_name, file_sets, &available_outputs)?
        {
            warnings.push(w);
        }

        if let Some(save_as) = &rule.save_as {
            let trimmed = save_as.trim();
            if !trimmed.is_empty() {
                if !available_outputs.insert(trimmed.to_string()) {
                    return Err(format!(
                        "Duplicate save_as output '{}' in rule '{}'",
                        trimmed, rule_name
                    ));
                }
            }
        }
    }

    Ok(warnings)
}

fn validate_join_type(join_type: &str, rule_name: &str) -> Result<(), String> {
    match join_type.trim().to_ascii_lowercase().as_str() {
        "left" | "inner" | "full" | "outer" | "right" | "semi" | "anti" => Ok(()),
        other => Err(format!(
            "Unsupported join_type '{}' in rule '{}'",
            other, rule_name
        )),
    }
}

fn validate_endpoint(
    endpoint: &JoinEndpoint,
    side: &str,
    rule_name: &str,
    file_sets: &FileSetsConfig,
    available_outputs: &HashSet<String>,
) -> Result<Option<String>, String> {
    let has_from_output = endpoint.is_from_output();
    let has_slot_ref = endpoint.file_set.is_some() || endpoint.slot.is_some();

    if has_from_output && has_slot_ref {
        return Err(format!(
            "Rule '{}' {} endpoint cannot specify both from_output and file_set/slot",
            rule_name, side
        ));
    }

    if has_from_output {
        let output_name = endpoint.from_output.as_deref().unwrap().trim();
        if !available_outputs.contains(output_name) {
            return Err(format!(
                "Rule '{}' {} endpoint references from_output '{}' before any earlier step saves it",
                rule_name, side, output_name
            ));
        }
        return Ok(None);
    }

    let fs_name = endpoint
        .file_set
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            format!(
                "Rule '{}' {} endpoint must specify either from_output or file_set + slot",
                rule_name, side
            )
        })?;
    let slot_name = endpoint
        .slot
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            format!(
                "Rule '{}' {} endpoint is missing slot name for file_set '{}'",
                rule_name, side, fs_name
            )
        })?;

    let Some(fs_spec) = file_sets.file_sets.get(fs_name) else {
        return Ok(Some(format!(
            "Rule '{}' {} endpoint references unknown file_set '{}' (edit or delete it in Rule Editor)",
            rule_name, side, fs_name
        )));
    };

    if !fs_spec.slots.contains_key(slot_name) {
        return Ok(Some(format!(
            "Rule '{}' {} endpoint references unknown slot '{}' in file_set '{}' (add the slot or update the rule in Rule Editor)",
            rule_name, side, slot_name, fs_name
        )));
    }

    Ok(None)
}

/// Creates or updates a File Set inside `config/file_sets.json`.
pub fn upsert_file_set_impl(
    config_dir: Option<&str>,
    file_set_name: &str,
    description: &str,
    slots: BTreeMap<String, SlotSpec>,
) -> Result<(), String> {
    let trimmed_name = file_set_name.trim();
    if trimmed_name.is_empty() {
        return Err("File set name cannot be empty.".to_string());
    }
    if slots.is_empty() {
        return Err("Define at least one slot for the file set.".to_string());
    }

    let dir = resolve_config_dir(config_dir)?;
    let path = dir.join("file_sets.json");

    let mut cfg: FileSetsConfig = if path.exists() {
        let raw = fs::read_to_string(&path)
            .map_err(|e| format!("Failed to read {}: {}", path.display(), e))?;
        serde_json::from_str(&raw)
            .map_err(|e| format!("Invalid JSON in {}: {}", path.display(), e))?
    } else {
        FileSetsConfig {
            version: 2,
            file_sets: BTreeMap::new(),
        }
    };

    cfg.file_sets.insert(
        trimmed_name.to_string(),
        FileSetSpec {
            description: description.trim().to_string(),
            slots,
        },
    );

    let serialized = serde_json::to_string_pretty(&cfg)
        .map_err(|e| format!("Failed serializing file_sets.json: {}", e))?;
    fs::write(&path, format!("{serialized}\n"))
        .map_err(|e| format!("Failed writing {}: {}", path.display(), e))?;
    Ok(())
}

/// Removes a named file set from `config/file_sets.json`.
pub fn delete_file_set_impl(
    config_dir: Option<&str>,
    file_set_name: &str,
) -> Result<bool, String> {
    let trimmed = file_set_name.trim();
    if trimmed.is_empty() {
        return Err("File set name cannot be empty.".to_string());
    }
    let dir = resolve_config_dir(config_dir)?;
    let path = dir.join("file_sets.json");
    if !path.is_file() {
        return Ok(false);
    }
    let raw = fs::read_to_string(&path)
        .map_err(|e| format!("Failed to read {}: {}", path.display(), e))?;
    let mut cfg: FileSetsConfig = serde_json::from_str(&raw)
        .map_err(|e| format!("Invalid JSON in {}: {}", path.display(), e))?;

    let removed = cfg.file_sets.remove(trimmed).is_some();
    if removed {
        let serialized = serde_json::to_string_pretty(&cfg)
            .map_err(|e| format!("Failed serializing file_sets.json: {}", e))?;
        fs::write(&path, format!("{serialized}\n"))
            .map_err(|e| format!("Failed writing {}: {}", path.display(), e))?;
    }
    Ok(removed)
}

/// Resolves a user-writable cache directory under OS app/local data
/// (`%LOCALAPPDATA%/TatCsvAnalyser/cache` on Windows, `~/.local/share/TatCsvAnalyser/cache` on Linux).
pub fn resolve_cache_dir() -> Result<PathBuf, String> {
    let base = dirs::data_local_dir()
        .or_else(dirs::cache_dir)
        .unwrap_or_else(std::env::temp_dir);
    let cache_dir = base.join("TatCsvAnalyser").join("cache");
    fs::create_dir_all(&cache_dir)
        .map_err(|e| format!("Failed to create cache directory {}: {}", cache_dir.display(), e))?;
    Ok(cache_dir)
}

/// Resolves the slot file path from `slot_file_map`, accepting either `"FileSet.slot"`
/// or bare `"slot"` keys for ergonomic frontend bindings.
pub fn resolve_slot_file_path<'a>(
    slot_file_map: &'a HashMap<String, String>,
    file_set: &str,
    slot: &str,
) -> Option<&'a str> {
    let qualified = format!("{file_set}.{slot}");
    slot_file_map
        .get(&qualified)
        .or_else(|| slot_file_map.get(slot))
        .map(String::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

/// Resolves a slot's CSV path: checks explicit `slot_file_map` bindings first,
/// then falls back to `<folder_path>/<slot>.csv` (case-insensitive) inside the
/// confirmed working folder so all CSVs in the selected workspace work seamlessly.
pub fn resolve_slot_file_path_with_folder(
    slot_file_map: &HashMap<String, String>,
    folder_path: Option<&str>,
    file_set: &str,
    slot: &str,
) -> Option<String> {
    if let Some(explicit) = resolve_slot_file_path(slot_file_map, file_set, slot) {
        return Some(explicit.to_string());
    }
    let folder = folder_path.map(str::trim).filter(|s| !s.is_empty())?;
    let dir = Path::new(folder);
    if !dir.is_dir() {
        return None;
    }
    let direct = dir.join(format!("{slot}.csv"));
    if direct.is_file() {
        return Some(direct.to_string_lossy().to_string());
    }
    // Case-insensitive stem fallback for Windows/mixed-case CSV filenames
    let entries = fs::read_dir(dir).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let is_csv = path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.eq_ignore_ascii_case("csv"))
            .unwrap_or(false);
        if !is_csv {
            continue;
        }
        let stem_matches = path
            .file_stem()
            .and_then(|s| s.to_str())
            .map(|s| s.eq_ignore_ascii_case(slot))
            .unwrap_or(false);
        if stem_matches {
            return Some(path.to_string_lossy().to_string());
        }
    }
    None
}

/// Helper to read CSV header columns without scanning the entire file.
/// Tolerates UTF-8 BOM and non-UTF-8 (Windows-1252 / Latin-1) bytes via lossy decoding.
pub fn read_csv_headers(path: &Path) -> Result<Vec<String>, String> {
    if !path.is_file() {
        return Err(format!("CSV file does not exist: {}", path.display()));
    }
    let mut reader = csv::ReaderBuilder::new()
        .has_headers(true)
        .from_path(path)
        .map_err(|e| format!("Failed to open CSV {}: {}", path.display(), e))?;
    let headers = reader
        .byte_headers()
        .map_err(|e| format!("Failed to read headers from {}: {}", path.display(), e))?;
    Ok(headers
        .iter()
        .map(|h| {
            String::from_utf8_lossy(h)
                .trim_start_matches('\u{feff}')
                .to_string()
        })
        .collect())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FolderCsvEntry {
    pub name: String,
    pub stem: String,
    pub path: String,
    pub size_bytes: u64,
}

/// Lists all `.csv` files inside a user-selected folder (metadata only — never reads CSV contents).
pub fn list_folder_csvs_impl(folder_path: &str) -> Result<Vec<FolderCsvEntry>, String> {
    let trimmed = folder_path.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let dir = Path::new(trimmed);
    if !dir.is_dir() {
        return Err(format!("Folder does not exist: {}", trimmed));
    }

    let entries = fs::read_dir(dir)
        .map_err(|e| format!("Failed to list folder {}: {}", dir.display(), e))?;

    let mut csvs = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let is_csv = path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.eq_ignore_ascii_case("csv"))
            .unwrap_or(false);
        if !is_csv {
            continue;
        }
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or_default()
            .to_string();
        let stem = path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or_default()
            .to_string();
        let size_bytes = entry.metadata().map(|m| m.len()).unwrap_or(0);
        csvs.push(FolderCsvEntry {
            name,
            stem,
            path: path.to_string_lossy().to_string(),
            size_bytes,
        });
    }

    csvs.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(csvs)
}

/// Computes a lightweight metadata-only fingerprint (`"<mtime_ms>:<size_bytes>"`)
/// for each file path so the UI can detect on-disk CSV edits without reading file contents.
pub fn get_files_fingerprint_impl(paths: &[String]) -> Result<HashMap<String, String>, String> {
    let mut result = HashMap::new();
    for raw in paths {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let path = Path::new(trimmed);
        let fp = match fs::metadata(path) {
            Ok(meta) => {
                let mtime_ms = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_millis())
                    .unwrap_or(0);
                format!("{}:{}", mtime_ms, meta.len())
            }
            Err(_) => "missing".to_string(),
        };
        result.insert(trimmed.to_string(), fp);
    }
    Ok(result)
}

/// Resolves a requested column name against available CSV/schema columns:
/// exact match first, then case-insensitive match. Returns a clear error listing
/// available columns if not found.
pub fn resolve_column_name(
    available: &[String],
    requested: &str,
    context: &str,
) -> Result<String, String> {
    let trimmed = requested.trim();
    if let Some(exact) = available.iter().find(|c| c.as_str() == trimmed) {
        return Ok(exact.clone());
    }
    if let Some(ci) = available.iter().find(|c| c.eq_ignore_ascii_case(trimmed)) {
        return Ok(ci.clone());
    }
    Err(format!(
        "{}: column '{}' not found. Available columns: [{}]",
        context,
        trimmed,
        available.join(", ")
    ))
}
