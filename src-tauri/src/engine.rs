use crate::config::{
    load_workspace_config_from_dir, resolve_cache_dir, resolve_slot_file_path, JoinEndpoint,
    JoinRule,
};
use crate::precheck::normalized_key_expr;
use polars::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PreviewPage {
    pub total_rows: usize,
    pub offset: usize,
    pub limit: usize,
    pub columns: Vec<String>,
    pub rows: Vec<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StepExecutionSummary {
    pub rule_name: String,
    pub save_as: Option<String>,
    pub result_id: String,
    pub row_count: usize,
    pub columns: Vec<String>,
    pub parquet_path: String,
    pub duration_ms: u128,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PipelineRunSummary {
    pub steps: Vec<StepExecutionSummary>,
    pub final_result_id: Option<String>,
    pub final_row_count: usize,
    pub final_columns: Vec<String>,
}

fn result_registry() -> &'static Mutex<HashMap<String, PathBuf>> {
    static REGISTRY: OnceLock<Mutex<HashMap<String, PathBuf>>> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

fn sanitize_key(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if cleaned.is_empty() {
        "cache_entry".to_string()
    } else {
        cleaned
    }
}

fn next_result_id(prefix: &str) -> String {
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("{}_{}", sanitize_key(prefix), ts)
}

fn results_dir() -> Result<PathBuf, String> {
    let dir = resolve_cache_dir()?.join("results");
    fs::create_dir_all(&dir)
        .map_err(|e| format!("Failed to create results cache dir {}: {}", dir.display(), e))?;
    Ok(dir)
}

/// Converts a CSV file into a `.parquet` file under the user-writable cache directory.
pub fn cache_csv_to_parquet_impl(csv_path: &str, cache_key: &str) -> Result<String, String> {
    let src = Path::new(csv_path);
    if !src.is_file() {
        return Err(format!("CSV file does not exist: {}", csv_path));
    }

    let cache_dir = resolve_cache_dir()?;
    let target_path = cache_dir.join(format!("{}.parquet", sanitize_key(cache_key)));

    let mut df = LazyCsvReader::new(src)
        .with_has_header(true)
        .with_infer_schema_length(Some(1000))
        .finish()
        .map_err(|e| format!("Failed to scan CSV {}: {}", csv_path, e))?
        .collect()
        .map_err(|e| format!("Failed to read CSV {}: {}", csv_path, e))?;

    let file = File::create(&target_path)
        .map_err(|e| format!("Failed to create parquet {}: {}", target_path.display(), e))?;
    ParquetWriter::new(file)
        .finish(&mut df)
        .map_err(|e| format!("Failed to write parquet {}: {}", target_path.display(), e))?;

    Ok(target_path.to_string_lossy().to_string())
}

fn parse_join_type(raw: &str) -> Result<JoinType, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "left" => Ok(JoinType::Left),
        "inner" => Ok(JoinType::Inner),
        "full" | "outer" => Ok(JoinType::Full),
        "right" => Ok(JoinType::Right),
        "semi" => Ok(JoinType::Semi),
        "anti" => Ok(JoinType::Anti),
        other => Err(format!("Unsupported join_type '{}'", other)),
    }
}

fn load_endpoint_lazy(
    endpoint: &JoinEndpoint,
    slot_file_map: &HashMap<String, String>,
    intermediates: &HashMap<String, PathBuf>,
    use_parquet_cache: bool,
) -> Result<LazyFrame, String> {
    if let Some(from_output) = &endpoint.from_output {
        let key = from_output.trim();
        let path = intermediates.get(key).ok_or_else(|| {
            format!(
                "Chained input '{}' was not produced by an earlier step",
                key
            )
        })?;
        return LazyFrame::scan_parquet(path, ScanArgsParquet::default())
            .map_err(|e| format!("Failed to scan intermediate parquet '{}': {}", key, e));
    }

    let fs_name = endpoint.file_set.as_deref().unwrap_or_default();
    let slot_name = endpoint.slot.as_deref().unwrap_or_default();
    let csv_path = resolve_slot_file_path(slot_file_map, fs_name, slot_name).ok_or_else(|| {
        format!(
            "No CSV file assigned for slot '{}.{}'",
            fs_name, slot_name
        )
    })?;

    if use_parquet_cache {
        let cache_key = format!("{}_{}", fs_name, slot_name);
        let parquet_path = cache_csv_to_parquet_impl(csv_path, &cache_key)?;
        LazyFrame::scan_parquet(PathBuf::from(parquet_path), ScanArgsParquet::default())
            .map_err(|e| format!("Failed to scan cached parquet for '{}.{}': {}", fs_name, slot_name, e))
    } else {
        LazyCsvReader::new(csv_path)
            .with_has_header(true)
            .with_infer_schema_length(Some(1000))
            .finish()
            .map_err(|e| format!("Failed to scan CSV '{}': {}", csv_path, e))
    }
}

/// Expands `requested_rules` to include any upstream `save_as` producer rules needed
/// to satisfy `from_output` dependencies, preserving config order.
fn resolve_rules_to_run<'a>(
    all_rules: &'a [JoinRule],
    requested_names: &[String],
) -> Result<Vec<&'a JoinRule>, String> {
    if requested_names.is_empty() {
        return Ok(all_rules.iter().collect());
    }

    let mut rule_by_name: HashMap<&str, &JoinRule> = HashMap::new();
    let mut producer_by_output: HashMap<&str, &str> = HashMap::new();
    for rule in all_rules {
        rule_by_name.insert(rule.name.as_str(), rule);
        if let Some(save_as) = &rule.save_as {
            if !save_as.trim().is_empty() {
                producer_by_output.insert(save_as.trim(), rule.name.as_str());
            }
        }
    }

    let mut needed: HashSet<String> = HashSet::new();
    let mut stack: Vec<String> = Vec::new();
    for name in requested_names {
        if !rule_by_name.contains_key(name.as_str()) {
            return Err(format!("Requested join rule '{}' does not exist", name));
        }
        stack.push(name.clone());
    }

    while let Some(curr) = stack.pop() {
        if !needed.insert(curr.clone()) {
            continue;
        }
        if let Some(rule) = rule_by_name.get(curr.as_str()) {
            for ep in [&rule.left, &rule.right] {
                if let Some(from_out) = &ep.from_output {
                    if let Some(prod_name) = producer_by_output.get(from_out.trim()) {
                        stack.push((*prod_name).to_string());
                    }
                }
            }
        }
    }

    Ok(all_rules
        .iter()
        .filter(|r| needed.contains(&r.name))
        .collect())
}

/// Executes selected JoinRule steps sequentially via Polars LazyFrame,
/// storing intermediate outputs by `save_as` name and writing materialized results to `.parquet`.
pub fn execute_join_pipeline_impl(
    config_dir: Option<&str>,
    active_file_set: &str,
    slot_file_map: &HashMap<String, String>,
    rule_names: &[String],
    use_parquet_cache: bool,
) -> Result<PipelineRunSummary, String> {
    if active_file_set.trim().is_empty() {
        return Err(
            "Pre-read gate blocked: active_file_set must be selected before running joins."
                .to_string(),
        );
    }
    if slot_file_map.values().all(|v| v.trim().is_empty()) {
        return Err(
            "Pre-read gate blocked: assign CSV files before running join pipeline.".to_string(),
        );
    }

    let workspace = load_workspace_config_from_dir(config_dir)?;
    let rules_to_run = resolve_rules_to_run(&workspace.join_rules, rule_names)?;
    if rules_to_run.is_empty() {
        return Err("No join rules configured to execute.".to_string());
    }

    let out_dir = results_dir()?;
    let mut intermediates: HashMap<String, PathBuf> = HashMap::new();
    let mut summaries: Vec<StepExecutionSummary> = Vec::new();

    for rule in rules_to_run {
        let start = std::time::Instant::now();
        let left_lf =
            load_endpoint_lazy(&rule.left, slot_file_map, &intermediates, use_parquet_cache)?;
        let right_lf =
            load_endpoint_lazy(&rule.right, slot_file_map, &intermediates, use_parquet_cache)?;

        let left_key_exprs: Vec<Expr> = rule
            .keys
            .iter()
            .enumerate()
            .map(|(i, k)| normalized_key_expr(&k.left, k, &format!("__tat_k_{i}")))
            .collect();
        let right_key_exprs: Vec<Expr> = rule
            .keys
            .iter()
            .enumerate()
            .map(|(i, k)| normalized_key_expr(&k.right, k, &format!("__tat_k_{i}")))
            .collect();
        let temp_key_names: Vec<String> = (0..rule.keys.len())
            .map(|i| format!("__tat_k_{i}"))
            .collect();
        let temp_key_exprs: Vec<Expr> = temp_key_names.iter().map(|n| col(n)).collect();

        // Prefix left and right non-key columns if select_columns is specified, or handle collisions cleanly.
        let mut left_prepared = left_lf.with_columns(&left_key_exprs);
        let mut right_prepared = right_lf.with_columns(&right_key_exprs);

        let left_schema = left_prepared
            .collect_schema()
            .map_err(|e| format!("Failed resolving left schema for '{}': {}", rule.name, e))?;
        let right_schema = right_prepared
            .collect_schema()
            .map_err(|e| format!("Failed resolving right schema for '{}': {}", rule.name, e))?;

        let left_existing: HashSet<String> =
            left_schema.iter_names().map(|s| s.to_string()).collect();

        // When select_columns is specified, narrow inputs before joining to minimize memory!
        if !rule.select_columns.left.is_empty() {
            let mut keep_left: Vec<Expr> = Vec::new();
            let mut seen = HashSet::new();
            for c in &rule.select_columns.left {
                if seen.insert(c.clone()) {
                    keep_left.push(col(c));
                }
            }
            for k in &temp_key_names {
                if seen.insert(k.clone()) {
                    keep_left.push(col(k));
                }
            }
            left_prepared = left_prepared.select(keep_left);
        }

        let join_type = parse_join_type(&rule.join_type)?;
        let is_semi_or_anti = matches!(join_type, JoinType::Semi | JoinType::Anti);

        let mut right_selected_names: Vec<String> = Vec::new();
        if !is_semi_or_anti && !rule.select_columns.right.is_empty() {
            let mut keep_right: Vec<Expr> = Vec::new();
            let mut seen = HashSet::new();
            for c in &rule.select_columns.right {
                if seen.insert(c.clone()) {
                    let target_name = if left_existing.contains(c)
                        && (rule.select_columns.left.is_empty()
                            || rule.select_columns.left.contains(c))
                    {
                        format!("{c}_right")
                    } else {
                        c.clone()
                    };
                    if target_name != *c {
                        keep_right.push(col(c).alias(&target_name));
                    } else {
                        keep_right.push(col(c));
                    }
                    right_selected_names.push(target_name);
                }
            }
            for k in &temp_key_names {
                if seen.insert(k.clone()) {
                    keep_right.push(col(k));
                }
            }
            right_prepared = right_prepared.select(keep_right);
        } else if !is_semi_or_anti {
            // Keep all right columns, renaming collisions with `_right`
            let mut keep_right: Vec<Expr> = Vec::new();
            for name in right_schema.iter_names() {
                let s = name.to_string();
                if temp_key_names.contains(&s) {
                    keep_right.push(col(&s));
                } else if left_existing.contains(&s) {
                    let aliased = format!("{s}_right");
                    keep_right.push(col(&s).alias(&aliased));
                    right_selected_names.push(aliased);
                } else {
                    keep_right.push(col(&s));
                    right_selected_names.push(s);
                }
            }
            right_prepared = right_prepared.select(keep_right);
        }

        let mut joined = left_prepared.join(
            right_prepared,
            &temp_key_exprs,
            &temp_key_exprs,
            JoinArgs::new(join_type),
        );

        // Drop temporary join key columns and preserve requested column order
        let mut final_cols: Vec<Expr> = Vec::new();
        if !rule.select_columns.left.is_empty() || !rule.select_columns.right.is_empty() {
            for c in &rule.select_columns.left {
                final_cols.push(col(c));
            }
            if !is_semi_or_anti {
                for c in &right_selected_names {
                    final_cols.push(col(c));
                }
            }
            joined = joined.select(final_cols);
        } else {
            joined = joined.drop(temp_key_exprs);
        }

        let mut df = joined
            .collect()
            .map_err(|e| format!("Failed executing join rule '{}': {}", rule.name, e))?;

        let result_id = next_result_id(rule.save_as.as_deref().unwrap_or(&rule.name));
        let parquet_path = out_dir.join(format!("{result_id}.parquet"));
        let file = File::create(&parquet_path).map_err(|e| {
            format!(
                "Failed creating result parquet {}: {}",
                parquet_path.display(),
                e
            )
        })?;
        ParquetWriter::new(file)
            .finish(&mut df)
            .map_err(|e| format!("Failed writing result parquet for '{}': {}", rule.name, e))?;

        let columns: Vec<String> = df
            .get_column_names()
            .into_iter()
            .map(|s| s.to_string())
            .collect();
        let row_count = df.height();

        if let Ok(mut guard) = result_registry().lock() {
            guard.insert(result_id.clone(), parquet_path.clone());
        }

        if let Some(save_as) = &rule.save_as {
            if !save_as.trim().is_empty() {
                intermediates.insert(save_as.trim().to_string(), parquet_path.clone());
            }
        }

        summaries.push(StepExecutionSummary {
            rule_name: rule.name.clone(),
            save_as: rule.save_as.clone(),
            result_id,
            row_count,
            columns,
            parquet_path: parquet_path.to_string_lossy().to_string(),
            duration_ms: start.elapsed().as_millis(),
        });
    }

    let last = summaries.last();
    Ok(PipelineRunSummary {
        final_result_id: last.map(|s| s.result_id.clone()),
        final_row_count: last.map(|s| s.row_count).unwrap_or(0),
        final_columns: last.map(|s| s.columns.clone()).unwrap_or_default(),
        steps: summaries,
    })
}

fn lookup_result_path(result_id: &str) -> Result<PathBuf, String> {
    if let Ok(guard) = result_registry().lock() {
        if let Some(path) = guard.get(result_id) {
            if path.is_file() {
                return Ok(path.clone());
            }
        }
    }
    let fallback = results_dir()?.join(format!("{}.parquet", sanitize_key(result_id)));
    if fallback.is_file() {
        return Ok(fallback);
    }
    Err(format!("Result '{}' not found", result_id))
}

/// Reads a paginated slice from the materialized Parquet result so large outputs never freeze the UI.
pub fn get_result_page_impl(
    result_id: &str,
    offset: usize,
    limit: usize,
) -> Result<PreviewPage, String> {
    let path = lookup_result_path(result_id)?;
    let safe_limit = limit.clamp(1, 5000);

    let count_df = LazyFrame::scan_parquet(&path, ScanArgsParquet::default())
        .map_err(|e| format!("Failed scanning result '{}': {}", result_id, e))?
        .select([len().alias("__total")])
        .collect()
        .map_err(|e| format!("Failed counting rows for '{}': {}", result_id, e))?;

    let total_rows = count_df
        .column("__total")
        .ok()
        .and_then(|c| c.get(0).ok())
        .and_then(|v| match v {
            AnyValue::UInt32(n) => Some(n as usize),
            AnyValue::UInt64(n) => Some(n as usize),
            AnyValue::Int64(n) => Some(n as usize),
            _ => None,
        })
        .unwrap_or(0);

    let page_df = LazyFrame::scan_parquet(&path, ScanArgsParquet::default())
        .map_err(|e| format!("Failed scanning result '{}': {}", result_id, e))?
        .slice(offset as i64, safe_limit as u32)
        .collect()
        .map_err(|e| format!("Failed slicing page for '{}': {}", result_id, e))?;

    let columns: Vec<String> = page_df
        .get_column_names()
        .into_iter()
        .map(|s| s.to_string())
        .collect();

    let mut rows = Vec::with_capacity(page_df.height());
    for row_idx in 0..page_df.height() {
        let mut row = Vec::with_capacity(columns.len());
        for col_series in page_df.get_columns() {
            let val = col_series.get(row_idx).map_err(|e| e.to_string())?;
            let text = match val {
                AnyValue::Null => String::new(),
                AnyValue::String(s) => s.to_string(),
                AnyValue::StringOwned(s) => s.to_string(),
                other => other.to_string(),
            };
            row.push(text);
        }
        rows.push(row);
    }

    Ok(PreviewPage {
        total_rows,
        offset,
        limit: safe_limit,
        columns,
        rows,
    })
}

/// Exports a materialized result to `.parquet` or `.csv`.
pub fn export_result_impl(
    result_id: &str,
    destination_path: &str,
    format: &str,
) -> Result<String, String> {
    let src_path = lookup_result_path(result_id)?;
    let dest = Path::new(destination_path);
    if let Some(parent) = dest.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed creating export directory: {}", e))?;
        }
    }

    match format.trim().to_ascii_lowercase().as_str() {
        "parquet" => {
            fs::copy(&src_path, dest)
                .map_err(|e| format!("Failed copying parquet to {}: {}", dest.display(), e))?;
        }
        "csv" => {
            let mut df = LazyFrame::scan_parquet(&src_path, ScanArgsParquet::default())
                .map_err(|e| format!("Failed scanning result parquet: {}", e))?
                .collect()
                .map_err(|e| format!("Failed collecting result for CSV export: {}", e))?;
            let mut file = File::create(dest)
                .map_err(|e| format!("Failed creating CSV {}: {}", dest.display(), e))?;
            CsvWriter::new(&mut file)
                .include_header(true)
                .finish(&mut df)
                .map_err(|e| format!("Failed writing CSV {}: {}", dest.display(), e))?;
        }
        other => return Err(format!("Unsupported export format '{}'", other)),
    }

    Ok(dest.to_string_lossy().to_string())
}
