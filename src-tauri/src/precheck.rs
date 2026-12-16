use crate::config::{
    load_workspace_config_from_dir, read_csv_headers, resolve_slot_file_path_with_folder,
    JoinEndpoint, JoinKeySpec, JoinRule,
};
use polars::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::Path;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PrecheckReport {
    pub rule_name: String,
    pub missing_left_columns: Vec<String>,
    pub missing_right_columns: Vec<String>,
    pub unmatched_left_key_count: usize,
    pub sample_unmatched_keys: Vec<String>,
    pub duplicate_right_key_count: usize,
    pub warnings: Vec<String>,
    pub passed: bool,
}

/// Normalizes a join key expression (cast to String, optional trim, optional lowercase).
pub fn normalized_key_expr(col_name: &str, key: &JoinKeySpec, out_name: &str) -> Expr {
    let mut expr = col(col_name).cast(DataType::String);
    if key.trim {
        expr = expr.str().strip_chars(lit(NULL));
    }
    if key.case_insensitive {
        expr = expr.str().to_lowercase();
    }
    expr.alias(out_name)
}

fn format_any_value(val: &AnyValue) -> String {
    match val {
        AnyValue::Null => "<NULL>".to_string(),
        AnyValue::String(s) => s.to_string(),
        AnyValue::StringOwned(s) => s.to_string(),
        other => other.to_string(),
    }
}

fn scan_csv_lazy(path: &Path) -> Result<LazyFrame, String> {
    LazyCsvReader::new(path)
        .with_has_header(true)
        .with_infer_schema_length(Some(1000))
        .finish()
        .map_err(|e| format!("Failed to scan CSV {}: {}", path.display(), e))
}

/// Executes pre-analysis checks using only explicit `slot_file_map` bindings.
pub fn run_precheck_impl(
    config_dir: Option<&str>,
    active_file_set: &str,
    slot_file_map: &HashMap<String, String>,
) -> Result<Vec<PrecheckReport>, String> {
    run_precheck_with_folder_impl(config_dir, active_file_set, None, slot_file_map)
}

/// Executes pre-analysis checks for the active file set and all applicable join rules.
/// Enforces pre-read gating: refuses to read any CSV if `active_file_set` is empty or
/// neither a working folder nor any explicit CSV files have been selected.
pub fn run_precheck_with_folder_impl(
    config_dir: Option<&str>,
    active_file_set: &str,
    folder_path: Option<&str>,
    slot_file_map: &HashMap<String, String>,
) -> Result<Vec<PrecheckReport>, String> {
    let active_fs = active_file_set.trim();
    if active_fs.is_empty() {
        return Err(
            "Pre-read gate blocked: active_file_set must be selected before reading any CSV files."
                .to_string(),
        );
    }

    let has_folder = folder_path
        .map(str::trim)
        .map(|s| !s.is_empty())
        .unwrap_or(false);
    let has_explicit_files = slot_file_map.values().any(|v| !v.trim().is_empty());

    if !has_folder && !has_explicit_files {
        return Err(
            "Pre-read gate blocked: select a working folder or assign at least one CSV file before running pre-analysis."
                .to_string(),
        );
    }

    let workspace = load_workspace_config_from_dir(config_dir)?;
    let fs_spec = workspace.file_sets.file_sets.get(active_fs).ok_or_else(|| {
        format!(
            "Active file set '{}' is not defined in file_sets.json",
            active_fs
        )
    })?;

    let mut reports = Vec::new();
    let mut header_cache: HashMap<String, HashSet<String>> = HashMap::new();

    // 1. Validate required_columns for every resolvable slot in the active file set
    //    using header-only inspection before scanning full tables.
    for (slot_name, slot_spec) in &fs_spec.slots {
        if let Some(file_path) =
            resolve_slot_file_path_with_folder(slot_file_map, folder_path, active_fs, slot_name)
        {
            let headers = read_csv_headers(Path::new(&file_path))?;
            let header_set: HashSet<String> = headers.into_iter().collect();
            let missing_required: Vec<String> = slot_spec
                .required_columns
                .iter()
                .filter(|col_name| !header_set.contains(*col_name))
                .cloned()
                .collect();

            header_cache.insert(file_path, header_set);

            let passed = missing_required.is_empty();
            reports.push(PrecheckReport {
                rule_name: format!("slot:{active_fs}.{slot_name}"),
                missing_left_columns: missing_required,
                missing_right_columns: Vec::new(),
                unmatched_left_key_count: 0,
                sample_unmatched_keys: Vec::new(),
                duplicate_right_key_count: 0,
                warnings: Vec::new(),
                passed,
            });
        }
    }

    // Track projected columns produced by earlier rules (save_as -> column set)
    let mut output_columns: HashMap<String, HashSet<String>> = HashMap::new();

    // 2. Run rule-level prechecks for configured join rules.
    for rule in &workspace.join_rules {
        let report = check_single_rule(
            rule,
            &workspace.file_sets.file_sets,
            folder_path,
            slot_file_map,
            &mut header_cache,
            &mut output_columns,
        )?;
        reports.push(report);
    }

    Ok(reports)
}

fn resolve_endpoint_headers(
    endpoint: &JoinEndpoint,
    file_sets: &std::collections::BTreeMap<String, crate::config::FileSetSpec>,
    folder_path: Option<&str>,
    slot_file_map: &HashMap<String, String>,
    header_cache: &mut HashMap<String, HashSet<String>>,
    output_columns: &HashMap<String, HashSet<String>>,
) -> Result<(Option<String>, Option<HashSet<String>>, Vec<String>), String> {
    if let Some(from_out) = &endpoint.from_output {
        let trimmed = from_out.trim();
        if let Some(cols) = output_columns.get(trimmed) {
            return Ok((None, Some(cols.clone()), Vec::new()));
        }
        return Ok((
            None,
            None,
            vec![format!(
                "Chained input '{}' was not materialized during header pre-check",
                trimmed
            )],
        ));
    }

    let fs_name = endpoint.file_set.as_deref().unwrap_or_default();
    let slot_name = endpoint.slot.as_deref().unwrap_or_default();

    let Some(file_path) =
        resolve_slot_file_path_with_folder(slot_file_map, folder_path, fs_name, slot_name)
    else {
        return Ok((
            None,
            None,
            vec![format!(
                "No file found for slot '{}.{}' (not assigned and '{}.csv' not found in working folder)",
                fs_name, slot_name, slot_name
            )],
        ));
    };

    if !header_cache.contains_key(&file_path) {
        let headers = read_csv_headers(Path::new(&file_path))?;
        header_cache.insert(file_path.clone(), headers.into_iter().collect());
    }

    let mut required_missing_notes = Vec::new();
    if let Some(fs_spec) = file_sets.get(fs_name) {
        if let Some(slot_spec) = fs_spec.slots.get(slot_name) {
            let headers = header_cache.get(&file_path).unwrap();
            for req in &slot_spec.required_columns {
                if !headers.contains(req) {
                    required_missing_notes.push(req.clone());
                }
            }
        }
    }

    let cached_headers = header_cache.get(&file_path).cloned();
    Ok((Some(file_path), cached_headers, required_missing_notes))
}

fn check_single_rule(
    rule: &JoinRule,
    file_sets: &std::collections::BTreeMap<String, crate::config::FileSetSpec>,
    folder_path: Option<&str>,
    slot_file_map: &HashMap<String, String>,
    header_cache: &mut HashMap<String, HashSet<String>>,
    output_columns: &mut HashMap<String, HashSet<String>>,
) -> Result<PrecheckReport, String> {
    let mut warnings = Vec::new();
    let mut missing_left_columns = Vec::new();
    let mut missing_right_columns = Vec::new();

    let (left_path, left_headers, left_extra) = resolve_endpoint_headers(
        &rule.left,
        file_sets,
        folder_path,
        slot_file_map,
        header_cache,
        output_columns,
    )?;
    let (right_path, right_headers, right_extra) = resolve_endpoint_headers(
        &rule.right,
        file_sets,
        folder_path,
        slot_file_map,
        header_cache,
        output_columns,
    )?;

    if left_headers.is_none() {
        warnings.extend(left_extra);
    }
    if right_headers.is_none() {
        warnings.extend(right_extra);
    }

    if rule.precheck.check_missing_columns {
        if let Some(lh) = &left_headers {
            let mut expected_left: Vec<String> = Vec::new();
            if let (Some(fs_name), Some(slot_name)) = (&rule.left.file_set, &rule.left.slot) {
                if let Some(slot_spec) = file_sets
                    .get(fs_name)
                    .and_then(|fs| fs.slots.get(slot_name))
                {
                    expected_left.extend(slot_spec.required_columns.iter().cloned());
                }
            }
            expected_left.extend(rule.keys.iter().map(|k| k.left.clone()));
            expected_left.extend(rule.select_columns.left.iter().cloned());

            let mut seen = HashSet::new();
            for col_name in expected_left {
                let exists = lh.iter().any(|h| h.eq_ignore_ascii_case(&col_name));
                if seen.insert(col_name.clone()) && !exists {
                    missing_left_columns.push(col_name);
                }
            }
        }

        if let Some(rh) = &right_headers {
            let mut expected_right: Vec<String> = Vec::new();
            if let (Some(fs_name), Some(slot_name)) = (&rule.right.file_set, &rule.right.slot) {
                if let Some(slot_spec) = file_sets
                    .get(fs_name)
                    .and_then(|fs| fs.slots.get(slot_name))
                {
                    expected_right.extend(slot_spec.required_columns.iter().cloned());
                }
            }
            expected_right.extend(rule.keys.iter().map(|k| k.right.clone()));
            expected_right.extend(rule.select_columns.right.iter().cloned());

            let mut seen = HashSet::new();
            for col_name in expected_right {
                let exists = rh.iter().any(|h| h.eq_ignore_ascii_case(&col_name));
                if seen.insert(col_name.clone()) && !exists {
                    missing_right_columns.push(col_name);
                }
            }
        }
    }

    // Record expected output columns for downstream chained rules
    if let Some(save_as) = &rule.save_as {
        let mut out_cols = HashSet::new();
        if !rule.select_columns.left.is_empty() || !rule.select_columns.right.is_empty() {
            out_cols.extend(rule.select_columns.left.iter().cloned());
            out_cols.extend(rule.select_columns.right.iter().cloned());
        } else {
            if let Some(lh) = &left_headers {
                out_cols.extend(lh.iter().cloned());
            }
            if let Some(rh) = &right_headers {
                out_cols.extend(rh.iter().cloned());
            }
        }
        output_columns.insert(save_as.clone(), out_cols);
    }

    let mut unmatched_left_key_count = 0usize;
    let mut sample_unmatched_keys = Vec::new();
    let mut duplicate_right_key_count = 0usize;

    // Only scan full tables if both sides are direct CSV files and all join key columns exist.
    let can_scan_keys = left_path.is_some()
        && right_path.is_some()
        && missing_left_columns.is_empty()
        && missing_right_columns.is_empty();

    if can_scan_keys {
        let l_path = left_path.as_ref().unwrap();
        let r_path = right_path.as_ref().unwrap();
        let lh = left_headers.as_ref().unwrap();
        let rh = right_headers.as_ref().unwrap();

        let left_key_exprs: Vec<Expr> = rule
            .keys
            .iter()
            .enumerate()
            .map(|(i, k)| {
                let actual = lh
                    .iter()
                    .find(|h| h.eq_ignore_ascii_case(&k.left))
                    .map(String::as_str)
                    .unwrap_or(&k.left);
                normalized_key_expr(actual, k, &format!("__tat_k_{i}"))
            })
            .collect();
        let right_key_exprs: Vec<Expr> = rule
            .keys
            .iter()
            .enumerate()
            .map(|(i, k)| {
                let actual = rh
                    .iter()
                    .find(|h| h.eq_ignore_ascii_case(&k.right))
                    .map(String::as_str)
                    .unwrap_or(&k.right);
                normalized_key_expr(actual, k, &format!("__tat_k_{i}"))
            })
            .collect();
        let key_col_names: Vec<String> = (0..rule.keys.len())
            .map(|i| format!("__tat_k_{i}"))
            .collect();
        let key_col_exprs: Vec<Expr> = key_col_names.iter().map(|n| col(n)).collect();

        if rule.precheck.flag_unmatched_left_keys {
            let left_lf = scan_csv_lazy(Path::new(l_path))?.select(&left_key_exprs);
            let right_lf = scan_csv_lazy(Path::new(r_path))?
                .select(&right_key_exprs)
                .unique(None, UniqueKeepStrategy::First);

            let anti_df = left_lf
                .join(
                    right_lf,
                    &key_col_exprs,
                    &key_col_exprs,
                    JoinArgs::new(JoinType::Anti),
                )
                .collect()
                .map_err(|e| format!("Failed anti-join precheck for '{}': {}", rule.name, e))?;

            unmatched_left_key_count = anti_df.height();

            let sample_limit = rule.precheck.sample_limit.max(1);
            let unique_unmatched = anti_df
                .unique_stable(None, UniqueKeepStrategy::First, None)
                .map_err(|e| format!("Failed collecting unmatched samples: {}", e))?;
            let take_n = unique_unmatched.height().min(sample_limit);
            for row_idx in 0..take_n {
                let mut parts = Vec::with_capacity(key_col_names.len());
                for col_name in &key_col_names {
                    let s = unique_unmatched
                        .column(col_name)
                        .map_err(|e| e.to_string())?;
                    let val = s.get(row_idx).map_err(|e| e.to_string())?;
                    parts.push(format_any_value(&val));
                }
                sample_unmatched_keys.push(parts.join(" | "));
            }
        }

        if rule.precheck.flag_duplicate_right_keys {
            let right_lf = scan_csv_lazy(Path::new(r_path))?.select(&right_key_exprs);
            let dup_df = right_lf
                .group_by(&key_col_exprs)
                .agg([len().alias("__tat_cnt")])
                .filter(col("__tat_cnt").gt(lit(1u32)))
                .collect()
                .map_err(|e| {
                    format!(
                        "Failed duplicate right key precheck for '{}': {}",
                        rule.name, e
                    )
                })?;

            duplicate_right_key_count = dup_df.height();
        }
    }

    let passed = missing_left_columns.is_empty()
        && missing_right_columns.is_empty()
        && unmatched_left_key_count == 0
        && duplicate_right_key_count == 0
        && warnings.is_empty();

    Ok(PrecheckReport {
        rule_name: rule.name.clone(),
        missing_left_columns,
        missing_right_columns,
        unmatched_left_key_count,
        sample_unmatched_keys,
        duplicate_right_key_count,
        warnings,
        passed,
    })
}
