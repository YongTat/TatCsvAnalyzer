use crate::config::{
    load_workspace_config_from_dir, read_csv_headers, resolve_slot_file_path_with_folder,
    JoinEndpoint, JoinKeySpec, JoinRule, PassCondition,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sql_row_count: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pass_condition_summary: Option<String>,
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
        .with_encoding(CsvEncoding::LossyUtf8)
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
                sql_row_count: None,
                pass_condition_summary: None,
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

fn check_sql_rule(
    rule: &JoinRule,
    folder_path: Option<&str>,
    slot_file_map: &HashMap<String, String>,
) -> Result<PrecheckReport, String> {
    let raw_sql = rule
        .sql_query
        .as_deref()
        .unwrap_or_default()
        .trim()
        .trim_end_matches(';')
        .trim();

    let condition = rule.pass_condition.clone().unwrap_or(PassCondition {
        mode: "zero_rows".to_string(),
        threshold: 0,
    });

    let mut ctx = polars::sql::SQLContext::new();
    let mut table_ci_map: HashMap<String, String> = HashMap::new();
    let mut table_cols_ci: HashMap<String, HashMap<String, String>> = HashMap::new();
    let mut global_col_ci: HashMap<String, String> = HashMap::new();
    let mut warnings: Vec<String> = Vec::new();

    let register_table = |tbl_name: &str,
                          csv_path: &Path,
                          ctx: &mut polars::sql::SQLContext,
                          table_ci_map: &mut HashMap<String, String>,
                          table_cols_ci: &mut HashMap<String, HashMap<String, String>>,
                          global_col_ci: &mut HashMap<String, String>| {
        let low = tbl_name.to_ascii_lowercase();
        if table_ci_map.contains_key(&low) {
            return;
        }
        if let Ok(mut lf) = scan_csv_lazy(csv_path) {
            if let Ok(schema) = lf.collect_schema() {
                let mut per_tbl = HashMap::new();
                for name in schema.iter_names() {
                    let s = name.to_string();
                    let cl = s.to_ascii_lowercase();
                    per_tbl.insert(cl.clone(), s.clone());
                    global_col_ci.entry(cl).or_insert(s);
                }
                table_cols_ci.insert(tbl_name.to_string(), per_tbl);
            }
            ctx.register(tbl_name, lf);
            table_ci_map.insert(low, tbl_name.to_string());
        }
    };

    // 1. Register explicitly assigned slot files by slot name (and `data` if it matches rule.left.slot)
    let left_slot_lower = rule
        .left
        .slot
        .as_deref()
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_default();
    let sql_lower = raw_sql.to_ascii_lowercase();

    for (key, path_str) in slot_file_map {
        let slot_name = key.split('.').nth(1).unwrap_or(key).trim();
        let p = Path::new(path_str);
        if !slot_name.is_empty() && p.is_file() {
            let sl = slot_name.to_ascii_lowercase();
            if sql_lower.contains(&sl) || (!left_slot_lower.is_empty() && sl == left_slot_lower) {
                register_table(
                    slot_name,
                    p,
                    &mut ctx,
                    &mut table_ci_map,
                    &mut table_cols_ci,
                    &mut global_col_ci,
                );
                if !left_slot_lower.is_empty() && sl == left_slot_lower {
                    register_table(
                        "data",
                        p,
                        &mut ctx,
                        &mut table_ci_map,
                        &mut table_cols_ci,
                        &mut global_col_ci,
                    );
                }
            }
        }
    }

    // 2. Lazily register any working-folder CSVs mentioned in the SQL (or matching rule.left.slot)
    if let Some(folder) = folder_path.map(str::trim).filter(|s| !s.is_empty()) {
        if let Ok(entries) = crate::config::list_folder_csvs_impl(folder) {
            for entry in entries {
                let st_lower = entry.stem.to_ascii_lowercase();
                if sql_lower.contains(&st_lower)
                    || (!left_slot_lower.is_empty() && st_lower == left_slot_lower)
                {
                    let p = Path::new(&entry.path);
                    register_table(
                        &entry.stem,
                        p,
                        &mut ctx,
                        &mut table_ci_map,
                        &mut table_cols_ci,
                        &mut global_col_ci,
                    );
                    if !left_slot_lower.is_empty() && st_lower == left_slot_lower {
                        register_table(
                            "data",
                            p,
                            &mut ctx,
                            &mut table_ci_map,
                            &mut table_cols_ci,
                            &mut global_col_ci,
                        );
                    }
                }
            }
        }
    }

    if table_ci_map.is_empty() {
        warnings.push(
            "No matching CSV files found in working folder or assigned slots for this SQL check."
                .to_string(),
        );
        return Ok(PrecheckReport {
            rule_name: rule.name.clone(),
            missing_left_columns: Vec::new(),
            missing_right_columns: Vec::new(),
            unmatched_left_key_count: 0,
            sample_unmatched_keys: Vec::new(),
            duplicate_right_key_count: 0,
            warnings,
            passed: false,
            sql_row_count: None,
            pass_condition_summary: Some("SQL check could not locate target CSV".to_string()),
        });
    }

    let quoted_sql = crate::engine::auto_quote_spaced_table_names(raw_sql, &table_ci_map);
    let rewritten_sql = crate::engine::rewrite_sql_identifiers_case_insensitive(
        &quoted_sql,
        &table_ci_map,
        &table_cols_ci,
        &global_col_ci,
    );

    let df = match ctx
        .execute(&rewritten_sql)
        .and_then(|lf| lf.collect())
    {
        Ok(df) => df,
        Err(e) => {
            warnings.push(format!("SQL check execution error: {}", e));
            return Ok(PrecheckReport {
                rule_name: rule.name.clone(),
                missing_left_columns: Vec::new(),
                missing_right_columns: Vec::new(),
                unmatched_left_key_count: 0,
                sample_unmatched_keys: Vec::new(),
                duplicate_right_key_count: 0,
                warnings,
                passed: false,
                sql_row_count: None,
                pass_condition_summary: Some("SQL execution failed".to_string()),
            });
        }
    };

    let row_count = df.height();
    let passed = condition.evaluate(row_count);
    let summary = condition.describe(row_count);

    let mut samples = Vec::new();
    if !passed && row_count > 0 {
        let limit = rule.precheck.sample_limit.max(1).min(row_count);
        let col_names: Vec<String> = df
            .get_column_names()
            .into_iter()
            .take(5)
            .map(|s| s.to_string())
            .collect();
        for row_idx in 0..limit {
            let mut parts = Vec::with_capacity(col_names.len());
            for cname in &col_names {
                if let Ok(col_s) = df.column(cname) {
                    if let Ok(val) = col_s.get(row_idx) {
                        parts.push(format!("{}={}", cname, format_any_value(&val)));
                    }
                }
            }
            samples.push(parts.join(" | "));
        }
    }

    Ok(PrecheckReport {
        rule_name: rule.name.clone(),
        missing_left_columns: Vec::new(),
        missing_right_columns: Vec::new(),
        unmatched_left_key_count: 0,
        sample_unmatched_keys: samples,
        duplicate_right_key_count: 0,
        warnings,
        passed,
        sql_row_count: Some(row_count),
        pass_condition_summary: Some(summary),
    })
}

fn check_single_rule(
    rule: &JoinRule,
    file_sets: &std::collections::BTreeMap<String, crate::config::FileSetSpec>,
    folder_path: Option<&str>,
    slot_file_map: &HashMap<String, String>,
    header_cache: &mut HashMap<String, HashSet<String>>,
    output_columns: &mut HashMap<String, HashSet<String>>,
) -> Result<PrecheckReport, String> {
    if rule.is_sql_check() {
        return check_sql_rule(rule, folder_path, slot_file_map);
    }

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

    let (unmatched_ok, pass_condition_summary) = if let Some(cond) = &rule.pass_condition {
        (
            cond.evaluate(unmatched_left_key_count),
            Some(cond.describe(unmatched_left_key_count).replace("rows", "unmatched keys")),
        )
    } else {
        (unmatched_left_key_count == 0, None)
    };

    let passed = missing_left_columns.is_empty()
        && missing_right_columns.is_empty()
        && unmatched_ok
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
        sql_row_count: None,
        pass_condition_summary,
    })
}
