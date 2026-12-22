use crate::config::{
    load_workspace_config_from_dir, resolve_cache_dir, resolve_column_name,
    resolve_slot_file_path_with_folder, JoinEndpoint, JoinRule,
};
use crate::precheck::normalized_key_expr;
use polars::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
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
    static COUNTER: AtomicU64 = AtomicU64::new(1);
    let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("{}_{}_{}", sanitize_key(prefix), ts, seq)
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
    let tmp_path = cache_dir.join(format!("{}.tmp.parquet", next_result_id(cache_key)));

    let mut df = LazyCsvReader::new(src)
        .with_has_header(true)
        .with_encoding(CsvEncoding::LossyUtf8)
        .with_infer_schema_length(None)
        .finish()
        .map_err(|e| format!("Failed to scan CSV {}: {}", csv_path, e))?
        .collect()
        .map_err(|e| format!("Failed to read CSV {}: {}", csv_path, e))?;

    {
        let file = File::create(&tmp_path)
            .map_err(|e| format!("Failed to create parquet {}: {}", tmp_path.display(), e))?;
        ParquetWriter::new(file)
            .finish(&mut df)
            .map_err(|e| format!("Failed to write parquet {}: {}", tmp_path.display(), e))?;
    }

    if let Err(_) = fs::rename(&tmp_path, &target_path) {
        // On Windows, rename fails if target exists; remove then rename (or return tmp_path if locked)
        let _ = fs::remove_file(&target_path);
        if fs::rename(&tmp_path, &target_path).is_err() {
            return Ok(tmp_path.to_string_lossy().to_string());
        }
    }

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
    folder_path: Option<&str>,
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
    let csv_path =
        resolve_slot_file_path_with_folder(slot_file_map, folder_path, fs_name, slot_name)
            .ok_or_else(|| {
                format!(
                    "No CSV file found for slot '{}.{}' (not assigned and '{}.csv' not found in working folder)",
                    fs_name, slot_name, slot_name
                )
            })?;

    if use_parquet_cache {
        let cache_key = format!("{}_{}", fs_name, slot_name);
        let parquet_path = cache_csv_to_parquet_impl(&csv_path, &cache_key)?;
        LazyFrame::scan_parquet(PathBuf::from(parquet_path), ScanArgsParquet::default())
            .map_err(|e| format!("Failed to scan cached parquet for '{}.{}': {}", fs_name, slot_name, e))
    } else {
        LazyCsvReader::new(&csv_path)
            .with_has_header(true)
            .with_encoding(CsvEncoding::LossyUtf8)
            .with_infer_schema_length(None)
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
        return Ok(all_rules.iter().filter(|r| !r.is_sql_check()).collect());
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

/// Executes selected JoinRule steps sequentially via Polars LazyFrame using explicit slot bindings.
pub fn execute_join_pipeline_impl(
    config_dir: Option<&str>,
    active_file_set: &str,
    slot_file_map: &HashMap<String, String>,
    rule_names: &[String],
    use_parquet_cache: bool,
) -> Result<PipelineRunSummary, String> {
    execute_join_pipeline_with_folder_impl(
        config_dir,
        active_file_set,
        None,
        slot_file_map,
        rule_names,
        use_parquet_cache,
    )
}

/// Executes selected JoinRule steps sequentially via Polars LazyFrame,
/// resolving explicit slot bindings first and falling back to `<folder_path>/<slot>.csv`.
pub fn execute_join_pipeline_with_folder_impl(
    config_dir: Option<&str>,
    active_file_set: &str,
    folder_path: Option<&str>,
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
    let has_folder = folder_path
        .map(str::trim)
        .map(|s| !s.is_empty())
        .unwrap_or(false);
    let has_explicit_files = slot_file_map.values().any(|v| !v.trim().is_empty());
    if !has_folder && !has_explicit_files {
        return Err(
            "Pre-read gate blocked: select a working folder or assign CSV files before running join pipeline."
                .to_string(),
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
        let mut left_lf = load_endpoint_lazy(
            &rule.left,
            folder_path,
            slot_file_map,
            &intermediates,
            use_parquet_cache,
        )?;
        let mut right_lf = load_endpoint_lazy(
            &rule.right,
            folder_path,
            slot_file_map,
            &intermediates,
            use_parquet_cache,
        )?;

        let left_raw_schema = left_lf
            .collect_schema()
            .map_err(|e| format!("Failed reading left schema for '{}': {}", rule.name, e))?;
        let right_raw_schema = right_lf
            .collect_schema()
            .map_err(|e| format!("Failed reading right schema for '{}': {}", rule.name, e))?;

        let left_avail: Vec<String> = left_raw_schema
            .iter_names()
            .map(|s| s.to_string())
            .collect();
        let right_avail: Vec<String> = right_raw_schema
            .iter_names()
            .map(|s| s.to_string())
            .collect();

        let left_ctx = format!("Rule '{}' (left)", rule.name);
        let right_ctx = format!("Rule '{}' (right)", rule.name);

        let mut left_key_exprs: Vec<Expr> = Vec::with_capacity(rule.keys.len());
        let mut right_key_exprs: Vec<Expr> = Vec::with_capacity(rule.keys.len());
        for (i, k) in rule.keys.iter().enumerate() {
            let resolved_l = resolve_column_name(&left_avail, &k.left, &left_ctx)?;
            let resolved_r = resolve_column_name(&right_avail, &k.right, &right_ctx)?;
            left_key_exprs.push(normalized_key_expr(&resolved_l, k, &format!("__tat_k_{i}")));
            right_key_exprs.push(normalized_key_expr(&resolved_r, k, &format!("__tat_k_{i}")));
        }

        let temp_key_names: Vec<String> = (0..rule.keys.len())
            .map(|i| format!("__tat_k_{i}"))
            .collect();
        let temp_key_exprs: Vec<Expr> = temp_key_names.iter().map(|n| col(n)).collect();

        let mut left_prepared = left_lf.with_columns(&left_key_exprs);
        let mut right_prepared = right_lf.with_columns(&right_key_exprs);

        let left_existing: HashSet<String> = left_avail.iter().cloned().collect();

        // Resolve left select_columns case-insensitively
        let mut resolved_left_select: Vec<String> = Vec::new();
        if !rule.select_columns.left.is_empty() {
            let mut keep_left: Vec<Expr> = Vec::new();
            let mut seen = HashSet::new();
            for c in &rule.select_columns.left {
                let actual = resolve_column_name(&left_avail, c, &left_ctx)?;
                if seen.insert(actual.clone()) {
                    keep_left.push(col(&actual));
                    resolved_left_select.push(actual);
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
                let actual = resolve_column_name(&right_avail, c, &right_ctx)?;
                if seen.insert(actual.clone()) {
                    let target_name = if left_existing.contains(&actual)
                        && (resolved_left_select.is_empty()
                            || resolved_left_select.contains(&actual))
                    {
                        format!("{actual}_right")
                    } else {
                        actual.clone()
                    };
                    if target_name != actual {
                        keep_right.push(col(&actual).alias(&target_name));
                    } else {
                        keep_right.push(col(&actual));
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
            for s in &right_avail {
                if left_existing.contains(s) {
                    let aliased = format!("{s}_right");
                    keep_right.push(col(s).alias(&aliased));
                    right_selected_names.push(aliased);
                } else {
                    keep_right.push(col(s));
                    right_selected_names.push(s.clone());
                }
            }
            for k in &temp_key_names {
                keep_right.push(col(k));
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
        if !resolved_left_select.is_empty() || !rule.select_columns.right.is_empty() {
            for c in &resolved_left_select {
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
        "xlsx" | "excel" => {
            let df = LazyFrame::scan_parquet(&src_path, ScanArgsParquet::default())
                .map_err(|e| format!("Failed scanning result parquet: {}", e))?
                .collect()
                .map_err(|e| format!("Failed collecting result for Excel export: {}", e))?;
            if df.height() > 1_048_575 {
                return Err(format!(
                    "Result has {} rows, which exceeds Excel's 1,048,576-row limit. Export to CSV or Parquet instead.",
                    df.height()
                ));
            }
            let mut workbook = rust_xlsxwriter::Workbook::new();
            let worksheet = workbook.add_worksheet();
            let header_fmt = rust_xlsxwriter::Format::new().set_bold();

            let cols = df.get_columns();
            for (c_idx, col_s) in cols.iter().enumerate() {
                worksheet
                    .write_string_with_format(0, c_idx as u16, col_s.name().as_str(), &header_fmt)
                    .map_err(|e| format!("Failed writing Excel header: {}", e))?;
            }

            let row_count = df.height();
            for r_idx in 0..row_count {
                let excel_row = (r_idx + 1) as u32;
                for (c_idx, col_s) in cols.iter().enumerate() {
                    let excel_col = c_idx as u16;
                    if let Ok(val) = col_s.get(r_idx) {
                        match val {
                            AnyValue::Null => {}
                            AnyValue::Boolean(b) => {
                                let _ = worksheet.write_boolean(excel_row, excel_col, b);
                            }
                            AnyValue::Int8(n) => {
                                let _ = worksheet.write_number(excel_row, excel_col, n as f64);
                            }
                            AnyValue::Int16(n) => {
                                let _ = worksheet.write_number(excel_row, excel_col, n as f64);
                            }
                            AnyValue::Int32(n) => {
                                let _ = worksheet.write_number(excel_row, excel_col, n as f64);
                            }
                            AnyValue::Int64(n) => {
                                let _ = worksheet.write_number(excel_row, excel_col, n as f64);
                            }
                            AnyValue::UInt8(n) => {
                                let _ = worksheet.write_number(excel_row, excel_col, n as f64);
                            }
                            AnyValue::UInt16(n) => {
                                let _ = worksheet.write_number(excel_row, excel_col, n as f64);
                            }
                            AnyValue::UInt32(n) => {
                                let _ = worksheet.write_number(excel_row, excel_col, n as f64);
                            }
                            AnyValue::UInt64(n) => {
                                let _ = worksheet.write_number(excel_row, excel_col, n as f64);
                            }
                            AnyValue::Float32(f) if f.is_finite() => {
                                let _ = worksheet.write_number(excel_row, excel_col, f as f64);
                            }
                            AnyValue::Float64(f) if f.is_finite() => {
                                let _ = worksheet.write_number(excel_row, excel_col, f);
                            }
                            other => {
                                let _ = worksheet.write_string(
                                    excel_row,
                                    excel_col,
                                    any_value_to_clean_string(other),
                                );
                            }
                        }
                    }
                }
            }

            workbook
                .save(dest)
                .map_err(|e| format!("Failed writing Excel {}: {}", dest.display(), e))?;
        }
        other => return Err(format!("Unsupported export format '{}'", other)),
    }

    Ok(dest.to_string_lossy().to_string())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChartPoint {
    pub label: String,
    pub value: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChartSeriesPayload {
    pub chart_type: String,
    pub x_column: String,
    pub y_column: Option<String>,
    pub aggregation: String,
    pub points: Vec<ChartPoint>,
    pub total_groups: usize,
}

fn any_value_to_f64(val: &AnyValue) -> Option<f64> {
    match val {
        AnyValue::Float64(v) if v.is_finite() => Some(*v),
        AnyValue::Float32(v) if v.is_finite() => Some(*v as f64),
        AnyValue::Int64(v) => Some(*v as f64),
        AnyValue::Int32(v) => Some(*v as f64),
        AnyValue::UInt64(v) => Some(*v as f64),
        AnyValue::UInt32(v) => Some(*v as f64),
        _ => None,
    }
}

/// Computes aggregated chart data (`bar`, `line`, or `histogram`) directly in Polars
/// over the full materialized `.parquet` result so large datasets never flood the UI.
pub fn get_result_chart_data_impl(
    result_id: &str,
    chart_type: &str,
    x_column: &str,
    y_column: Option<&str>,
    aggregation: &str,
    max_points: usize,
) -> Result<ChartSeriesPayload, String> {
    let path = lookup_result_path(result_id)?;
    let chart_kind = chart_type.trim().to_ascii_lowercase();
    let agg_kind = aggregation.trim().to_ascii_lowercase();
    let x_col = x_column.trim();
    if x_col.is_empty() {
        return Err("X / Group column must be selected.".to_string());
    }
    let limit = max_points.clamp(2, 100);

    if chart_kind == "histogram" {
        let stats_df = LazyFrame::scan_parquet(&path, ScanArgsParquet::default())
            .map_err(|e| format!("Failed scanning result '{}': {}", result_id, e))?
            .select([
                col(x_col).cast(DataType::Float64).min().alias("__min"),
                col(x_col).cast(DataType::Float64).max().alias("__max"),
                col(x_col).cast(DataType::Float64).count().alias("__cnt"),
            ])
            .collect()
            .map_err(|e| {
                format!(
                    "Failed computing histogram range on '{}': {}",
                    x_col, e
                )
            })?;

        let min_v = stats_df
            .column("__min")
            .ok()
            .and_then(|c| c.get(0).ok())
            .and_then(|v| any_value_to_f64(&v));
        let max_v = stats_df
            .column("__max")
            .ok()
            .and_then(|c| c.get(0).ok())
            .and_then(|v| any_value_to_f64(&v));
        let count_v = stats_df
            .column("__cnt")
            .ok()
            .and_then(|c| c.get(0).ok())
            .and_then(|v| any_value_to_f64(&v))
            .unwrap_or(0.0);

        let (Some(min_val), Some(max_val)) = (min_v, max_v) else {
            return Err(format!(
                "Column '{}' has no numeric values for a histogram.",
                x_col
            ));
        };

        if (max_val - min_val).abs() < f64::EPSILON {
            return Ok(ChartSeriesPayload {
                chart_type: "histogram".to_string(),
                x_column: x_col.to_string(),
                y_column: None,
                aggregation: "count".to_string(),
                points: vec![ChartPoint {
                    label: format!("{:.2}", min_val),
                    value: count_v,
                }],
                total_groups: 1,
            });
        }

        let bins = limit.clamp(4, 40);
        let width = (max_val - min_val) / (bins as f64);

        let binned_df = LazyFrame::scan_parquet(&path, ScanArgsParquet::default())
            .map_err(|e| format!("Failed scanning result '{}': {}", result_id, e))?
            .select([col(x_col).cast(DataType::Float64).alias("__val")])
            .filter(col("__val").is_not_null())
            .with_column(
                ((col("__val") - lit(min_val)) / lit(width))
                    .cast(DataType::Int64)
                    .alias("__bin"),
            )
            .group_by([col("__bin")])
            .agg([len().alias("__cnt")])
            .collect()
            .map_err(|e| format!("Failed computing histogram bins: {}", e))?;

        let mut counts = vec![0.0_f64; bins];
        let bin_col = binned_df.column("__bin").map_err(|e| e.to_string())?;
        let cnt_col = binned_df.column("__cnt").map_err(|e| e.to_string())?;

        for i in 0..binned_df.height() {
            if let (Ok(b_val), Ok(c_val)) = (bin_col.get(i), cnt_col.get(i)) {
                let raw_bin = any_value_to_f64(&b_val).unwrap_or(0.0) as i64;
                let idx = raw_bin.clamp(0, (bins - 1) as i64) as usize;
                counts[idx] += any_value_to_f64(&c_val).unwrap_or(0.0);
            }
        }

        let points: Vec<ChartPoint> = (0..bins)
            .map(|i| {
                let lo = min_val + (i as f64) * width;
                let hi = min_val + ((i + 1) as f64) * width;
                ChartPoint {
                    label: format!("{:.1}–{:.1}", lo, hi),
                    value: counts[i],
                }
            })
            .collect();

        return Ok(ChartSeriesPayload {
            chart_type: "histogram".to_string(),
            x_column: x_col.to_string(),
            y_column: None,
            aggregation: "count".to_string(),
            points,
            total_groups: bins,
        });
    }

    let y_col_trimmed = y_column.map(str::trim).filter(|s| !s.is_empty());
    let agg_expr = match agg_kind.as_str() {
        "count" => len().cast(DataType::Float64).alias("__y"),
        "sum" => {
            let y = y_col_trimmed.ok_or_else(|| "Select a Y column for Sum.".to_string())?;
            col(y).cast(DataType::Float64).sum().alias("__y")
        }
        "mean" => {
            let y = y_col_trimmed.ok_or_else(|| "Select a Y column for Mean.".to_string())?;
            col(y).cast(DataType::Float64).mean().alias("__y")
        }
        "min" => {
            let y = y_col_trimmed.ok_or_else(|| "Select a Y column for Min.".to_string())?;
            col(y).cast(DataType::Float64).min().alias("__y")
        }
        "max" => {
            let y = y_col_trimmed.ok_or_else(|| "Select a Y column for Max.".to_string())?;
            col(y).cast(DataType::Float64).max().alias("__y")
        }
        other => {
            return Err(format!(
                "Unsupported aggregation '{}'. Expected count, sum, mean, min, or max.",
                other
            ))
        }
    };

    let grouped = LazyFrame::scan_parquet(&path, ScanArgsParquet::default())
        .map_err(|e| format!("Failed scanning result '{}': {}", result_id, e))?
        .with_column(
            col(x_col)
                .cast(DataType::String)
                .fill_null(lit("<NULL>"))
                .alias("__x"),
        )
        .group_by([col("__x")])
        .agg([agg_expr]);

    let sorted = if chart_kind == "line" {
        grouped.sort(["__x"], SortMultipleOptions::default())
    } else {
        grouped.sort(
            ["__y"],
            SortMultipleOptions::default().with_order_descending(true),
        )
    };

    let df = sorted
        .collect()
        .map_err(|e| format!("Failed aggregating chart data: {}", e))?;

    let total_groups = df.height();
    let take_n = total_groups.min(limit);
    let x_series = df.column("__x").map_err(|e| e.to_string())?;
    let y_series = df.column("__y").map_err(|e| e.to_string())?;

    let mut points = Vec::with_capacity(take_n);
    for i in 0..take_n {
        let label = match x_series.get(i).map_err(|e| e.to_string())? {
            AnyValue::String(s) => s.to_string(),
            AnyValue::StringOwned(s) => s.to_string(),
            AnyValue::Null => "<NULL>".to_string(),
            other => other.to_string(),
        };
        let value = y_series
            .get(i)
            .ok()
            .and_then(|v| any_value_to_f64(&v))
            .unwrap_or(0.0);
        points.push(ChartPoint { label, value });
    }

    Ok(ChartSeriesPayload {
        chart_type: if chart_kind == "line" {
            "line".to_string()
        } else {
            "bar".to_string()
        },
        x_column: x_col.to_string(),
        y_column: if agg_kind == "count" {
            None
        } else {
            y_col_trimmed.map(ToString::to_string)
        },
        aggregation: agg_kind,
        points,
        total_groups,
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PivotDataPayload {
    pub row_column: String,
    pub series_column: Option<String>,
    pub value_column: Option<String>,
    pub aggregation: String,
    pub row_labels: Vec<String>,
    pub series_labels: Vec<String>,
    /// matrix[row_idx][series_idx]
    pub matrix: Vec<Vec<f64>>,
    pub row_totals: Vec<f64>,
    pub col_totals: Vec<f64>,
    pub grand_total: f64,
    pub total_rows_matched: usize,
    pub total_series_matched: usize,
}

/// Computes a 1D or 2D Pivot Table / Pivot Chart matrix directly in Polars over the
/// full materialized `.parquet` result, with optional case-insensitive substring filtering.
#[allow(clippy::too_many_arguments)]
pub fn get_result_pivot_data_impl(
    result_id: &str,
    row_column: &str,
    series_column: Option<&str>,
    value_column: Option<&str>,
    aggregation: &str,
    filter_column: Option<&str>,
    filter_value: Option<&str>,
    sort_by: &str,
    max_rows: usize,
    max_series: usize,
) -> Result<PivotDataPayload, String> {
    let path = lookup_result_path(result_id)?;
    let row_col = row_column.trim();
    if row_col.is_empty() {
        return Err("Row (X-Axis) column must be selected.".to_string());
    }
    let series_col = series_column
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != row_col);
    let val_col = value_column.map(str::trim).filter(|s| !s.is_empty());
    let agg_kind = aggregation.trim().to_ascii_lowercase();
    let row_limit = max_rows.clamp(2, 100);
    let series_limit = max_series.clamp(1, 20);

    let agg_expr = match agg_kind.as_str() {
        "count" => len().cast(DataType::Float64).alias("__val"),
        "sum" => {
            let y = val_col.ok_or_else(|| "Select a Values column for Sum.".to_string())?;
            col(y).cast(DataType::Float64).sum().alias("__val")
        }
        "mean" => {
            let y = val_col.ok_or_else(|| "Select a Values column for Mean.".to_string())?;
            col(y).cast(DataType::Float64).mean().alias("__val")
        }
        "min" => {
            let y = val_col.ok_or_else(|| "Select a Values column for Min.".to_string())?;
            col(y).cast(DataType::Float64).min().alias("__val")
        }
        "max" => {
            let y = val_col.ok_or_else(|| "Select a Values column for Max.".to_string())?;
            col(y).cast(DataType::Float64).max().alias("__val")
        }
        other => {
            return Err(format!(
                "Unsupported aggregation '{}'. Expected count, sum, mean, min, or max.",
                other
            ))
        }
    };

    let mut lf = LazyFrame::scan_parquet(&path, ScanArgsParquet::default())
        .map_err(|e| format!("Failed scanning result '{}': {}", result_id, e))?;

    // Optional case-insensitive substring filter
    if let (Some(f_col), Some(f_val)) = (
        filter_column.map(str::trim).filter(|s| !s.is_empty()),
        filter_value.map(str::trim).filter(|s| !s.is_empty()),
    ) {
        let needle = f_val.to_ascii_lowercase();
        lf = lf.filter(
            col(f_col)
                .cast(DataType::String)
                .fill_null(lit(""))
                .str()
                .to_lowercase()
                .str()
                .contains_literal(lit(needle)),
        );
    }

    let metric_label = if agg_kind == "count" {
        "Count".to_string()
    } else {
        format!(
            "{}({})",
            agg_kind.to_ascii_uppercase(),
            val_col.unwrap_or("value")
        )
    };

    let grouped_df = if let Some(s_col) = series_col {
        lf.with_columns([
            col(row_col)
                .cast(DataType::String)
                .fill_null(lit("<NULL>"))
                .alias("__row"),
            col(s_col)
                .cast(DataType::String)
                .fill_null(lit("<NULL>"))
                .alias("__series"),
        ])
        .group_by([col("__row"), col("__series")])
        .agg([agg_expr])
        .collect()
        .map_err(|e| format!("Failed computing pivot aggregation: {}", e))?
    } else {
        lf.with_columns([
            col(row_col)
                .cast(DataType::String)
                .fill_null(lit("<NULL>"))
                .alias("__row"),
            lit(metric_label.as_str()).alias("__series"),
        ])
        .group_by([col("__row"), col("__series")])
        .agg([agg_expr])
        .collect()
        .map_err(|e| format!("Failed computing pivot aggregation: {}", e))?
    };

    let row_s = grouped_df.column("__row").map_err(|e| e.to_string())?;
    let ser_s = grouped_df.column("__series").map_err(|e| e.to_string())?;
    let val_s = grouped_df.column("__val").map_err(|e| e.to_string())?;

    let mut cells: HashMap<(String, String), f64> = HashMap::new();
    let mut row_sums: HashMap<String, f64> = HashMap::new();
    let mut ser_sums: HashMap<String, f64> = HashMap::new();

    for i in 0..grouped_df.height() {
        let r_lbl = match row_s.get(i).map_err(|e| e.to_string())? {
            AnyValue::String(s) => s.to_string(),
            AnyValue::StringOwned(s) => s.to_string(),
            AnyValue::Null => "<NULL>".to_string(),
            other => other.to_string(),
        };
        let s_lbl = match ser_s.get(i).map_err(|e| e.to_string())? {
            AnyValue::String(s) => s.to_string(),
            AnyValue::StringOwned(s) => s.to_string(),
            AnyValue::Null => "<NULL>".to_string(),
            other => other.to_string(),
        };
        let v = val_s
            .get(i)
            .ok()
            .and_then(|av| any_value_to_f64(&av))
            .unwrap_or(0.0);

        *row_sums.entry(r_lbl.clone()).or_insert(0.0) += v;
        *ser_sums.entry(s_lbl.clone()).or_insert(0.0) += v;
        cells.insert((r_lbl, s_lbl), v);
    }

    let total_rows_matched = row_sums.len();
    let total_series_matched = ser_sums.len();

    // Rank series by total value descending, take top `series_limit`
    let mut ser_list: Vec<(String, f64)> = ser_sums.into_iter().collect();
    ser_list.sort_by(|a, b| {
        b.1.abs()
            .partial_cmp(&a.1.abs())
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.0.cmp(&b.0))
    });
    let series_labels: Vec<String> = ser_list
        .into_iter()
        .take(series_limit)
        .map(|(k, _)| k)
        .collect();

    // Sort rows either by total descending or alphabetically
    let mut row_list: Vec<(String, f64)> = row_sums.into_iter().collect();
    if sort_by.eq_ignore_ascii_case("label_asc") {
        row_list.sort_by(|a, b| a.0.cmp(&b.0));
    } else {
        row_list.sort_by(|a, b| {
            b.1.partial_cmp(&a.1)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.0.cmp(&b.0))
        });
    }
    let row_labels: Vec<String> = row_list
        .into_iter()
        .take(row_limit)
        .map(|(k, _)| k)
        .collect();

    let mut matrix = vec![vec![0.0_f64; series_labels.len()]; row_labels.len()];
    let mut row_totals = vec![0.0_f64; row_labels.len()];
    let mut col_totals = vec![0.0_f64; series_labels.len()];
    let mut grand_total = 0.0_f64;

    for (r_idx, r_lbl) in row_labels.iter().enumerate() {
        for (s_idx, s_lbl) in series_labels.iter().enumerate() {
            let v = *cells.get(&(r_lbl.clone(), s_lbl.clone())).unwrap_or(&0.0);
            matrix[r_idx][s_idx] = v;
            row_totals[r_idx] += v;
            col_totals[s_idx] += v;
            grand_total += v;
        }
    }

    Ok(PivotDataPayload {
        row_column: row_col.to_string(),
        series_column: series_col.map(ToString::to_string),
        value_column: if agg_kind == "count" {
            None
        } else {
            val_col.map(ToString::to_string)
        },
        aggregation: agg_kind,
        row_labels,
        series_labels,
        matrix,
        row_totals,
        col_totals,
        grand_total,
        total_rows_matched,
        total_series_matched,
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PivotMetricSpec {
    pub aggregation: String,
    pub value_column: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PivotFilterSpec {
    pub column: String,
    pub value: String,
    #[serde(default)]
    pub exact: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PivotQueryRequest {
    pub result_id: String,
    pub row_columns: Vec<String>,
    pub series_columns: Vec<String>,
    pub metrics: Vec<PivotMetricSpec>,
    pub filters: Vec<PivotFilterSpec>,
    pub sort_by: String,
    pub max_rows: usize,
    pub max_series: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MultiPivotPayload {
    pub row_columns: Vec<String>,
    pub series_columns: Vec<String>,
    pub metric_labels: Vec<String>,
    pub row_tuples: Vec<Vec<String>>,
    pub row_labels: Vec<String>,
    pub series_labels: Vec<String>,
    /// matrix[row_idx][series_idx]
    pub matrix: Vec<Vec<f64>>,
    pub row_totals: Vec<f64>,
    pub col_totals: Vec<f64>,
    pub grand_total: f64,
    pub total_rows_matched: usize,
    pub total_series_matched: usize,
    pub rows_after_filter: usize,
}

/// Computes a multi-column Pivot Table / Pivot Chart directly in Polars:
/// - Multiple Row columns (separate columns in table, " | "-joined labels on chart)
/// - Multiple Column/Series fields (" | "-joined column groups)
/// - Multiple Value metrics (Count, Sum, Mean, Min, Max) in a single Polars group_by pass
/// - Multiple Filters (case-insensitive substring or exact match)
pub fn get_result_multi_pivot_data_impl(
    req: &PivotQueryRequest,
) -> Result<MultiPivotPayload, String> {
    let path = lookup_result_path(&req.result_id)?;
    let row_limit = req.max_rows.clamp(2, 200);
    let series_limit = req.max_series.clamp(1, 30);

    let mut lf_schema = LazyFrame::scan_parquet(&path, ScanArgsParquet::default())
        .map_err(|e| format!("Failed scanning result '{}': {}", req.result_id, e))?;
    let schema = lf_schema
        .collect_schema()
        .map_err(|e| format!("Failed reading schema for '{}': {}", req.result_id, e))?;
    let available_cols: Vec<String> = schema.iter_names().map(|s| s.to_string()).collect();

    // Resolve row columns (deduplicated, preserving order)
    let mut row_cols: Vec<String> = Vec::new();
    for rc in &req.row_columns {
        let trimmed = rc.trim();
        if trimmed.is_empty() {
            continue;
        }
        let resolved = resolve_column_name(&available_cols, trimmed, "pivot row")?;
        if !row_cols.contains(&resolved) {
            row_cols.push(resolved);
        }
    }
    if row_cols.is_empty() {
        return Err("Select at least one Row column for the pivot.".to_string());
    }

    // Resolve series columns (deduplicated, excluding any already in row_cols)
    let mut series_cols: Vec<String> = Vec::new();
    for sc in &req.series_columns {
        let trimmed = sc.trim();
        if trimmed.is_empty() {
            continue;
        }
        let resolved = resolve_column_name(&available_cols, trimmed, "pivot series")?;
        if !row_cols.contains(&resolved) && !series_cols.contains(&resolved) {
            series_cols.push(resolved);
        }
    }

    // Build metric expressions (default to Count if empty)
    let effective_metrics: Vec<PivotMetricSpec> = if req.metrics.is_empty() {
        vec![PivotMetricSpec {
            aggregation: "count".to_string(),
            value_column: None,
        }]
    } else {
        req.metrics.clone()
    };

    let mut agg_exprs: Vec<Expr> = Vec::with_capacity(effective_metrics.len());
    let mut metric_labels: Vec<String> = Vec::with_capacity(effective_metrics.len());
    for (idx, m) in effective_metrics.iter().enumerate() {
        let agg_kind = m.aggregation.trim().to_ascii_lowercase();
        let alias = format!("__m_{idx}");
        let (expr, label) = match agg_kind.as_str() {
            "count" => (len().cast(DataType::Float64).alias(&alias), "Count".to_string()),
            "sum" | "mean" | "min" | "max" => {
                let raw_val = m
                    .value_column
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        format!(
                            "Select a Values column for {} aggregation.",
                            agg_kind.to_ascii_uppercase()
                        )
                    })?;
                let resolved_val = resolve_column_name(&available_cols, raw_val, "pivot value")?;
                let c = col(&resolved_val).cast(DataType::Float64);
                let e = match agg_kind.as_str() {
                    "sum" => c.sum(),
                    "mean" => c.mean(),
                    "min" => c.min(),
                    _ => c.max(),
                }
                .alias(&alias);
                let lbl = format!("{}({})", agg_kind.to_ascii_uppercase(), resolved_val);
                (e, lbl)
            }
            other => {
                return Err(format!(
                    "Unsupported aggregation '{}'. Expected count, sum, mean, min, or max.",
                    other
                ));
            }
        };
        agg_exprs.push(expr);
        metric_labels.push(label);
    }

    // Apply all filters sequentially
    let mut lf = LazyFrame::scan_parquet(&path, ScanArgsParquet::default())
        .map_err(|e| format!("Failed scanning result '{}': {}", req.result_id, e))?;
    for flt in &req.filters {
        let f_col_raw = flt.column.trim();
        let f_val_raw = flt.value.trim();
        if f_col_raw.is_empty() || f_val_raw.is_empty() {
            continue;
        }
        let resolved_fcol = resolve_column_name(&available_cols, f_col_raw, "pivot filter")?;
        let needle = f_val_raw.to_ascii_lowercase();
        let norm_col = col(&resolved_fcol)
            .cast(DataType::String)
            .fill_null(lit(""))
            .str()
            .strip_chars(lit(" \t\r\n"))
            .str()
            .to_lowercase();
        if flt.exact {
            lf = lf.filter(norm_col.eq(lit(needle)));
        } else {
            lf = lf.filter(norm_col.str().contains_literal(lit(needle)));
        }
    }

    // Count rows matching filters
    let count_df = lf
        .clone()
        .select([len().alias("__total")])
        .collect()
        .map_err(|e| format!("Failed counting filtered rows: {}", e))?;
    let rows_after_filter = count_df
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

    // Prepare group-by columns for rows + series
    let mut with_cols: Vec<Expr> = Vec::with_capacity(row_cols.len() + series_cols.len());
    let mut group_by_cols: Vec<Expr> = Vec::with_capacity(row_cols.len() + series_cols.len());
    let mut row_aliases: Vec<String> = Vec::with_capacity(row_cols.len());
    let mut series_aliases: Vec<String> = Vec::with_capacity(series_cols.len());

    for (idx, rc) in row_cols.iter().enumerate() {
        let alias = format!("__r_{idx}");
        with_cols.push(
            col(rc)
                .cast(DataType::String)
                .fill_null(lit("<NULL>"))
                .alias(&alias),
        );
        group_by_cols.push(col(&alias));
        row_aliases.push(alias);
    }
    for (idx, sc) in series_cols.iter().enumerate() {
        let alias = format!("__s_{idx}");
        with_cols.push(
            col(sc)
                .cast(DataType::String)
                .fill_null(lit("<NULL>"))
                .alias(&alias),
        );
        group_by_cols.push(col(&alias));
        series_aliases.push(alias);
    }

    let grouped_df = lf
        .with_columns(with_cols)
        .group_by(group_by_cols)
        .agg(agg_exprs)
        .collect()
        .map_err(|e| format!("Failed computing multi-column pivot aggregation: {}", e))?;

    // Collect row tuples, series keys, and metric values
    let mut row_tuple_by_label: HashMap<String, Vec<String>> = HashMap::new();
    let mut row_sort_scores: HashMap<String, f64> = HashMap::new();
    let mut ser_sort_scores: HashMap<String, f64> = HashMap::new();
    // (row_label, series_key, metric_idx) -> value
    let mut cells: HashMap<(String, String, usize), f64> = HashMap::new();

    let n_metrics = metric_labels.len();
    for i in 0..grouped_df.height() {
        let mut r_tuple = Vec::with_capacity(row_aliases.len());
        for ra in &row_aliases {
            let v = grouped_df
                .column(ra)
                .ok()
                .and_then(|c| c.get(i).ok())
                .map(|av| match av {
                    AnyValue::String(s) => s.to_string(),
                    AnyValue::StringOwned(s) => s.to_string(),
                    AnyValue::Null => "<NULL>".to_string(),
                    other => other.to_string(),
                })
                .unwrap_or_else(|| "<NULL>".to_string());
            r_tuple.push(v);
        }
        let r_label = r_tuple.join(" | ");
        row_tuple_by_label
            .entry(r_label.clone())
            .or_insert(r_tuple);

        let s_key = if series_aliases.is_empty() {
            String::new()
        } else {
            let mut s_parts = Vec::with_capacity(series_aliases.len());
            for sa in &series_aliases {
                let v = grouped_df
                    .column(sa)
                    .ok()
                    .and_then(|c| c.get(i).ok())
                    .map(|av| match av {
                        AnyValue::String(s) => s.to_string(),
                        AnyValue::StringOwned(s) => s.to_string(),
                        AnyValue::Null => "<NULL>".to_string(),
                        other => other.to_string(),
                    })
                    .unwrap_or_else(|| "<NULL>".to_string());
                s_parts.push(v);
            }
            s_parts.join(" | ")
        };

        for m_idx in 0..n_metrics {
            let val = grouped_df
                .column(&format!("__m_{m_idx}"))
                .ok()
                .and_then(|c| c.get(i).ok())
                .and_then(|av| any_value_to_f64(&av))
                .unwrap_or(0.0);
            if m_idx == 0 {
                *row_sort_scores.entry(r_label.clone()).or_insert(0.0) += val;
                if !series_aliases.is_empty() {
                    *ser_sort_scores.entry(s_key.clone()).or_insert(0.0) += val;
                }
            }
            cells.insert((r_label.clone(), s_key.clone(), m_idx), val);
        }
    }

    let total_rows_matched = row_sort_scores.len();

    // Determine ordered series keys (if series_columns is non-empty)
    let (total_series_matched, selected_series_keys): (usize, Vec<String>) =
        if series_aliases.is_empty() {
            (n_metrics, vec![String::new()])
        } else {
            let total_s = ser_sort_scores.len();
            let mut ser_list: Vec<(String, f64)> = ser_sort_scores.into_iter().collect();
            ser_list.sort_by(|a, b| {
                b.1.abs()
                    .partial_cmp(&a.1.abs())
                    .unwrap_or(std::cmp::Ordering::Equal)
                    .then_with(|| a.0.cmp(&b.0))
            });
            let keys: Vec<String> = ser_list
                .into_iter()
                .take(series_limit)
                .map(|(k, _)| k)
                .collect();
            (total_s, keys)
        };

    // Build final flat column headers: (series_key, metric_idx, display_label)
    let mut col_specs: Vec<(String, usize, String)> = Vec::new();
    if series_aliases.is_empty() {
        for (m_idx, m_lbl) in metric_labels.iter().enumerate() {
            col_specs.push((String::new(), m_idx, m_lbl.clone()));
        }
    } else if n_metrics == 1 {
        for sk in &selected_series_keys {
            col_specs.push((sk.clone(), 0, sk.clone()));
        }
    } else {
        for sk in &selected_series_keys {
            for (m_idx, m_lbl) in metric_labels.iter().enumerate() {
                col_specs.push((sk.clone(), m_idx, format!("{sk} · {m_lbl}")));
            }
        }
    }
    let series_labels: Vec<String> = col_specs.iter().map(|(_, _, lbl)| lbl.clone()).collect();

    // Sort rows by primary metric total descending or alphabetically
    let mut row_list: Vec<(String, f64)> = row_sort_scores.into_iter().collect();
    if req.sort_by.eq_ignore_ascii_case("label_asc") {
        row_list.sort_by(|a, b| a.0.cmp(&b.0));
    } else {
        row_list.sort_by(|a, b| {
            b.1.partial_cmp(&a.1)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.0.cmp(&b.0))
        });
    }
    let row_labels: Vec<String> = row_list
        .into_iter()
        .take(row_limit)
        .map(|(k, _)| k)
        .collect();
    let row_tuples: Vec<Vec<String>> = row_labels
        .iter()
        .map(|lbl| {
            row_tuple_by_label
                .get(lbl)
                .cloned()
                .unwrap_or_else(|| vec![lbl.clone()])
        })
        .collect();

    let mut matrix = vec![vec![0.0_f64; col_specs.len()]; row_labels.len()];
    let mut row_totals = vec![0.0_f64; row_labels.len()];
    let mut col_totals = vec![0.0_f64; col_specs.len()];
    let mut grand_total = 0.0_f64;

    for (r_idx, r_lbl) in row_labels.iter().enumerate() {
        for (c_idx, (sk, m_idx, _)) in col_specs.iter().enumerate() {
            let v = *cells
                .get(&(r_lbl.clone(), sk.clone(), *m_idx))
                .unwrap_or(&0.0);
            matrix[r_idx][c_idx] = v;
            if *m_idx == 0 {
                row_totals[r_idx] += v;
                grand_total += v;
            }
            col_totals[c_idx] += v;
        }
    }

    Ok(MultiPivotPayload {
        row_columns: row_cols,
        series_columns: series_cols,
        metric_labels,
        row_tuples,
        row_labels,
        series_labels,
        matrix,
        row_totals,
        col_totals,
        grand_total,
        total_rows_matched,
        total_series_matched,
        rows_after_filter,
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ColumnProfile {
    pub name: String,
    pub dtype: String,
    pub null_count: usize,
    pub blank_count: usize,
    pub non_empty_count: usize,
    pub unique_count: usize,
    pub duplicate_count: usize,
    pub min_value: Option<String>,
    pub max_value: Option<String>,
    pub sample_values: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SingleCsvProfilePayload {
    pub result_id: String,
    pub file_name: String,
    pub file_path: String,
    pub row_count: usize,
    pub column_count: usize,
    pub duration_ms: u128,
    pub columns: Vec<String>,
    pub profiles: Vec<ColumnProfile>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DuplicateKeyGroup {
    pub values: Vec<String>,
    pub count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DuplicateCheckPayload {
    pub key_columns: Vec<String>,
    pub total_rows: usize,
    pub distinct_keys: usize,
    pub duplicate_key_groups: usize,
    pub extra_duplicate_rows: usize,
    pub top_duplicates: Vec<DuplicateKeyGroup>,
}

fn any_value_to_clean_string(val: AnyValue<'_>) -> String {
    match val {
        AnyValue::Null => String::new(),
        AnyValue::String(s) => s.to_string(),
        AnyValue::StringOwned(s) => s.to_string(),
        other => other.to_string(),
    }
}

/// Loads a single CSV into the result cache (so Preview, Pivot Chart, and Export work directly)
/// and returns per-column data quality statistics (nulls, blanks, uniques, duplicates, min/max, samples).
pub fn inspect_single_csv_impl(csv_path: &str) -> Result<SingleCsvProfilePayload, String> {
    let start = std::time::Instant::now();
    let src = Path::new(csv_path);
    if !src.is_file() {
        return Err(format!("CSV file does not exist: {}", csv_path));
    }

    let file_name = src
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| csv_path.to_string());
    let file_stem = src
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "csv".to_string());

    let mut df = LazyCsvReader::new(src)
        .with_has_header(true)
        .with_encoding(CsvEncoding::LossyUtf8)
        .with_infer_schema_length(None)
        .finish()
        .map_err(|e| format!("Failed to scan CSV '{}': {}", csv_path, e))?
        .collect()
        .map_err(|e| format!("Failed to read CSV '{}': {}", csv_path, e))?;

    let out_dir = results_dir()?;
    let result_id = next_result_id(&format!("explore_{}", file_stem));
    let parquet_path = out_dir.join(format!("{result_id}.parquet"));
    let file = File::create(&parquet_path).map_err(|e| {
        format!(
            "Failed creating explorer parquet {}: {}",
            parquet_path.display(),
            e
        )
    })?;
    ParquetWriter::new(file)
        .finish(&mut df)
        .map_err(|e| format!("Failed writing explorer parquet: {}", e))?;

    if let Ok(mut guard) = result_registry().lock() {
        guard.insert(result_id.clone(), parquet_path);
    }

    let row_count = df.height();
    let columns: Vec<String> = df
        .get_column_names()
        .into_iter()
        .map(|s| s.to_string())
        .collect();

    // Compute min/max for every column in one lazy pass
    let mut minmax_exprs: Vec<Expr> = Vec::with_capacity(columns.len() * 2);
    for (idx, c) in columns.iter().enumerate() {
        minmax_exprs.push(
            col(c)
                .min()
                .cast(DataType::String)
                .alias(&format!("__min_{idx}")),
        );
        minmax_exprs.push(
            col(c)
                .max()
                .cast(DataType::String)
                .alias(&format!("__max_{idx}")),
        );
    }
    let minmax_df = if !columns.is_empty() && row_count > 0 {
        df.clone().lazy().select(minmax_exprs).collect().ok()
    } else {
        None
    };

    let mut profiles = Vec::with_capacity(columns.len());
    for (idx, col_s) in df.get_columns().iter().enumerate() {
        let name = col_s.name().to_string();
        let dtype = format!("{}", col_s.dtype());
        let null_count = col_s.null_count();

        let blank_count = if matches!(col_s.dtype(), DataType::String) {
            col_s
                .str()
                .map(|ca| {
                    ca.into_iter()
                        .filter(|opt| matches!(opt, Some(s) if s.trim().is_empty()))
                        .count()
                })
                .unwrap_or(0)
        } else {
            0
        };

        let non_empty_count = row_count.saturating_sub(null_count + blank_count);
        let raw_unique = col_s.n_unique().unwrap_or(0);
        // n_unique in Polars counts Null as a distinct value if nulls are present
        let unique_non_null = if null_count > 0 {
            raw_unique.saturating_sub(1)
        } else {
            raw_unique
        };
        let non_null_count = row_count.saturating_sub(null_count);
        let duplicate_count = non_null_count.saturating_sub(unique_non_null);

        // Collect up to 4 distinct non-empty sample values (scan up to 5000 rows max)
        let mut sample_values: Vec<String> = Vec::new();
        let mut seen_samples: HashSet<String> = HashSet::new();
        let scan_cap = row_count.min(5000);
        for r in 0..scan_cap {
            if let Ok(av) = col_s.get(r) {
                let s = any_value_to_clean_string(av);
                let trimmed = s.trim();
                if !trimmed.is_empty() && seen_samples.insert(trimmed.to_string()) {
                    sample_values.push(trimmed.to_string());
                    if sample_values.len() >= 4 {
                        break;
                    }
                }
            }
        }

        let min_value = minmax_df
            .as_ref()
            .and_then(|m| m.column(&format!("__min_{idx}")).ok())
            .and_then(|c| c.get(0).ok())
            .map(any_value_to_clean_string)
            .filter(|s| !s.is_empty());
        let max_value = minmax_df
            .as_ref()
            .and_then(|m| m.column(&format!("__max_{idx}")).ok())
            .and_then(|c| c.get(0).ok())
            .map(any_value_to_clean_string)
            .filter(|s| !s.is_empty());

        profiles.push(ColumnProfile {
            name,
            dtype,
            null_count,
            blank_count,
            non_empty_count,
            unique_count: unique_non_null,
            duplicate_count,
            min_value,
            max_value,
            sample_values,
        });
    }

    Ok(SingleCsvProfilePayload {
        result_id,
        file_name,
        file_path: csv_path.to_string(),
        row_count,
        column_count: columns.len(),
        duration_ms: start.elapsed().as_millis(),
        columns,
        profiles,
    })
}

/// Checks for duplicate values on one or more key columns (single or composite key) in a cached result.
pub fn check_csv_duplicates_impl(
    result_id: &str,
    key_columns: &[String],
    trim_and_ci: bool,
    limit: usize,
) -> Result<DuplicateCheckPayload, String> {
    if key_columns.is_empty() {
        return Err("Select at least one key column to check for duplicates.".to_string());
    }

    let path = lookup_result_path(result_id)?;
    let safe_limit = limit.clamp(1, 500);

    let mut lf = LazyFrame::scan_parquet(&path, ScanArgsParquet::default())
        .map_err(|e| format!("Failed scanning result '{}': {}", result_id, e))?;
    let schema = lf
        .collect_schema()
        .map_err(|e| format!("Failed reading schema for '{}': {}", result_id, e))?;
    let available_cols: Vec<String> = schema.iter_names().map(|s| s.to_string()).collect();

    let mut resolved_keys: Vec<String> = Vec::with_capacity(key_columns.len());
    for k in key_columns {
        let resolved = resolve_column_name(&available_cols, k, "duplicate key check")?;
        resolved_keys.push(resolved);
    }

    let total_df = LazyFrame::scan_parquet(&path, ScanArgsParquet::default())
        .map_err(|e| format!("Failed scanning result '{}': {}", result_id, e))?
        .select([len().alias("__total")])
        .collect()
        .map_err(|e| format!("Failed counting rows: {}", e))?;
    let total_rows = total_df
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

    let mut key_exprs: Vec<Expr> = Vec::with_capacity(resolved_keys.len());
    let mut temp_names: Vec<String> = Vec::with_capacity(resolved_keys.len());
    for (idx, col_name) in resolved_keys.iter().enumerate() {
        let alias = format!("__dup_k_{idx}");
        let base = col(col_name)
            .cast(DataType::String)
            .fill_null(lit("<NULL>"));
        let expr = if trim_and_ci {
            base.str().strip_chars(lit(" \t\r\n")).str().to_lowercase()
        } else {
            base
        };
        key_exprs.push(expr.alias(&alias));
        temp_names.push(alias);
    }

    let group_cols: Vec<Expr> = temp_names.iter().map(|n| col(n)).collect();
    let grouped = LazyFrame::scan_parquet(&path, ScanArgsParquet::default())
        .map_err(|e| format!("Failed scanning result '{}': {}", result_id, e))?
        .with_columns(key_exprs)
        .group_by(group_cols)
        .agg([len().alias("__cnt")])
        .collect()
        .map_err(|e| format!("Failed grouping duplicate keys: {}", e))?;

    let distinct_keys = grouped.height();

    let dups_df = grouped
        .lazy()
        .filter(col("__cnt").gt(lit(1u32)))
        .sort(
            ["__cnt"],
            SortMultipleOptions::default().with_order_descending(true),
        )
        .collect()
        .map_err(|e| format!("Failed filtering duplicate keys: {}", e))?;

    let duplicate_key_groups = dups_df.height();
    let cnt_col = dups_df.column("__cnt").map_err(|e| e.to_string())?;
    let mut extra_duplicate_rows = 0usize;
    for i in 0..duplicate_key_groups {
        let c = cnt_col
            .get(i)
            .ok()
            .and_then(|v| match v {
                AnyValue::UInt32(n) => Some(n as usize),
                AnyValue::UInt64(n) => Some(n as usize),
                AnyValue::Int64(n) => Some(n as usize),
                _ => None,
            })
            .unwrap_or(0);
        extra_duplicate_rows += c.saturating_sub(1);
    }

    let take_n = duplicate_key_groups.min(safe_limit);
    let mut top_duplicates = Vec::with_capacity(take_n);
    for i in 0..take_n {
        let mut values = Vec::with_capacity(temp_names.len());
        for tname in &temp_names {
            let v = dups_df
                .column(tname)
                .ok()
                .and_then(|c| c.get(i).ok())
                .map(any_value_to_clean_string)
                .unwrap_or_default();
            values.push(v);
        }
        let count = cnt_col
            .get(i)
            .ok()
            .and_then(|v| match v {
                AnyValue::UInt32(n) => Some(n as usize),
                AnyValue::UInt64(n) => Some(n as usize),
                AnyValue::Int64(n) => Some(n as usize),
                _ => None,
            })
            .unwrap_or(0);
        top_duplicates.push(DuplicateKeyGroup { values, count });
    }

    Ok(DuplicateCheckPayload {
        key_columns: resolved_keys,
        total_rows,
        distinct_keys,
        duplicate_key_groups,
        extra_duplicate_rows,
        top_duplicates,
    })
}

/// Paginated preview with optional single-column substring or null/blank filter.
pub fn get_filtered_result_page_impl(
    result_id: &str,
    filter_column: Option<&str>,
    filter_value: Option<&str>,
    nulls_only: bool,
    offset: usize,
    limit: usize,
) -> Result<PreviewPage, String> {
    let fcol = filter_column.map(str::trim).filter(|s| !s.is_empty());
    let fval = filter_value.map(str::trim).filter(|s| !s.is_empty());

    if fcol.is_none() || (!nulls_only && fval.is_none()) {
        return get_result_page_impl(result_id, offset, limit);
    }

    let path = lookup_result_path(result_id)?;
    let safe_limit = limit.clamp(1, 5000);

    let mut lf = LazyFrame::scan_parquet(&path, ScanArgsParquet::default())
        .map_err(|e| format!("Failed scanning result '{}': {}", result_id, e))?;
    let schema = lf
        .collect_schema()
        .map_err(|e| format!("Failed reading schema for '{}': {}", result_id, e))?;
    let available_cols: Vec<String> = schema.iter_names().map(|s| s.to_string()).collect();
    let resolved_col = resolve_column_name(&available_cols, fcol.unwrap(), "preview filter")?;

    let filtered_lf = if nulls_only {
        lf.filter(
            col(&resolved_col).is_null().or(col(&resolved_col)
                .cast(DataType::String)
                .str()
                .strip_chars(lit(" \t\r\n"))
                .eq(lit(""))),
        )
    } else {
        let needle = fval.unwrap().to_lowercase();
        lf.filter(
            col(&resolved_col)
                .cast(DataType::String)
                .fill_null(lit(""))
                .str()
                .to_lowercase()
                .str()
                .contains_literal(lit(needle)),
        )
    };

    let count_df = filtered_lf
        .clone()
        .select([len().alias("__total")])
        .collect()
        .map_err(|e| format!("Failed counting filtered rows: {}", e))?;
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

    let page_df = filtered_lf
        .slice(offset as i64, safe_limit as u32)
        .collect()
        .map_err(|e| format!("Failed slicing filtered page: {}", e))?;

    let columns: Vec<String> = page_df
        .get_column_names()
        .into_iter()
        .map(|s| s.to_string())
        .collect();

    let mut rows = Vec::with_capacity(page_df.height());
    for row_idx in 0..page_df.height() {
        let mut row = Vec::with_capacity(columns.len());
        for col_series in page_df.get_columns() {
            let val = col_series
                .get(row_idx)
                .map(|v| match v {
                    AnyValue::Null => "".to_string(),
                    AnyValue::String(s) => s.to_string(),
                    AnyValue::StringOwned(s) => s.to_string(),
                    other => other.to_string(),
                })
                .unwrap_or_default();
            row.push(val);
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

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ColumnFilterSpec {
    pub col: String,
    #[serde(default)]
    pub val: String,
    #[serde(default)]
    pub nulls_only: bool,
    #[serde(default)]
    pub selected_values: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DistinctValueEntry {
    pub value: String,
    pub count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ColumnDistinctValuesPayload {
    pub column: String,
    pub total_distinct: usize,
    pub truncated: bool,
    pub values: Vec<DistinctValueEntry>,
}

fn null_or_blank_expr(col_name: &str) -> Expr {
    col(col_name).is_null().or(col(col_name)
        .cast(DataType::String)
        .str()
        .strip_chars(lit(" \t\r\n"))
        .eq(lit("")))
}

fn apply_column_filters(
    mut lf: LazyFrame,
    available_cols: &[String],
    filters: &[ColumnFilterSpec],
) -> Result<LazyFrame, String> {
    for f in filters {
        let fcol = f.col.trim();
        let fval = f.val.trim();
        let has_selected = !f.selected_values.is_empty();
        if fcol.is_empty() || (!f.nulls_only && fval.is_empty() && !has_selected) {
            continue;
        }
        let resolved_col = resolve_column_name(available_cols, fcol, "preview filter")?;
        if f.nulls_only {
            lf = lf.filter(null_or_blank_expr(&resolved_col));
        } else if has_selected {
            let include_blank = f.selected_values.iter().any(|v| v.is_empty());
            let non_empty: Vec<String> = f
                .selected_values
                .iter()
                .filter(|v| !v.is_empty())
                .cloned()
                .collect();
            let pred = match (include_blank, !non_empty.is_empty()) {
                (true, true) => {
                    let s = Series::new("__vals".into(), non_empty);
                    null_or_blank_expr(&resolved_col)
                        .or(col(&resolved_col).cast(DataType::String).is_in(lit(s)))
                }
                (true, false) => null_or_blank_expr(&resolved_col),
                (false, true) => {
                    let s = Series::new("__vals".into(), non_empty);
                    col(&resolved_col).cast(DataType::String).is_in(lit(s))
                }
                (false, false) => continue,
            };
            lf = lf.filter(pred);
        } else {
            let needle = fval.to_lowercase();
            lf = lf.filter(
                col(&resolved_col)
                    .cast(DataType::String)
                    .fill_null(lit(""))
                    .str()
                    .to_lowercase()
                    .str()
                    .contains_literal(lit(needle)),
            );
        }
    }
    Ok(lf)
}

/// Paginated preview with zero or more simultaneous column filters (AND logic).
pub fn get_multi_filtered_result_page_impl(
    result_id: &str,
    filters: &[ColumnFilterSpec],
    offset: usize,
    limit: usize,
) -> Result<PreviewPage, String> {
    get_multi_filtered_sorted_result_page_impl(result_id, filters, None, false, offset, limit)
}

/// Paginated preview with zero or more simultaneous column filters (AND logic)
/// and optional full-dataset single-column sorting (nulls last).
pub fn get_multi_filtered_sorted_result_page_impl(
    result_id: &str,
    filters: &[ColumnFilterSpec],
    sort_column: Option<&str>,
    sort_desc: bool,
    offset: usize,
    limit: usize,
) -> Result<PreviewPage, String> {
    let any_active = filters.iter().any(|f| {
        !f.col.trim().is_empty()
            && (f.nulls_only || !f.val.trim().is_empty() || !f.selected_values.is_empty())
    });
    let scol_trimmed = sort_column.map(str::trim).filter(|s| !s.is_empty());
    if !any_active && scol_trimmed.is_none() {
        return get_result_page_impl(result_id, offset, limit);
    }

    let path = lookup_result_path(result_id)?;
    let safe_limit = limit.clamp(1, 5000);

    let mut lf = LazyFrame::scan_parquet(&path, ScanArgsParquet::default())
        .map_err(|e| format!("Failed scanning result '{}': {}", result_id, e))?;
    let schema = lf
        .collect_schema()
        .map_err(|e| format!("Failed reading schema for '{}': {}", result_id, e))?;
    let available_cols: Vec<String> = schema.iter_names().map(|s| s.to_string()).collect();

    let mut filtered_lf = apply_column_filters(lf, &available_cols, filters)?;

    let count_df = filtered_lf
        .clone()
        .select([len().alias("__total")])
        .collect()
        .map_err(|e| format!("Failed counting filtered rows: {}", e))?;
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

    if let Some(scol) = scol_trimmed {
        let resolved_sort = resolve_column_name(&available_cols, scol, "preview sort")?;
        filtered_lf = filtered_lf.sort(
            [resolved_sort.as_str()],
            SortMultipleOptions::default()
                .with_order_descending(sort_desc)
                .with_nulls_last(true),
        );
    }

    let page_df = filtered_lf
        .slice(offset as i64, safe_limit as u32)
        .collect()
        .map_err(|e| format!("Failed slicing filtered page: {}", e))?;

    let columns: Vec<String> = page_df
        .get_column_names()
        .into_iter()
        .map(|s| s.to_string())
        .collect();

    let mut rows = Vec::with_capacity(page_df.height());
    for row_idx in 0..page_df.height() {
        let mut row = Vec::with_capacity(columns.len());
        for col_series in page_df.get_columns() {
            let val = col_series
                .get(row_idx)
                .map(|v| match v {
                    AnyValue::Null => "".to_string(),
                    AnyValue::String(s) => s.to_string(),
                    AnyValue::StringOwned(s) => s.to_string(),
                    other => other.to_string(),
                })
                .unwrap_or_default();
            row.push(val);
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

/// Lazily returns distinct values (with row counts) for a single column,
/// cascading from any filters currently active on other columns.
pub fn get_column_distinct_values_impl(
    result_id: &str,
    column: &str,
    other_filters: &[ColumnFilterSpec],
    search: Option<&str>,
    limit: usize,
) -> Result<ColumnDistinctValuesPayload, String> {
    let path = lookup_result_path(result_id)?;
    let safe_limit = limit.clamp(1, 500);

    let mut lf = LazyFrame::scan_parquet(&path, ScanArgsParquet::default())
        .map_err(|e| format!("Failed scanning result '{}': {}", result_id, e))?;
    let schema = lf
        .collect_schema()
        .map_err(|e| format!("Failed reading schema for '{}': {}", result_id, e))?;
    let available_cols: Vec<String> = schema.iter_names().map(|s| s.to_string()).collect();
    let resolved_col = resolve_column_name(&available_cols, column, "distinct values")?;
    let resolved_lower = resolved_col.to_lowercase();

    let cascading: Vec<ColumnFilterSpec> = other_filters
        .iter()
        .filter(|f| f.col.trim().to_lowercase() != resolved_lower)
        .cloned()
        .collect();
    let filtered_lf = apply_column_filters(lf, &available_cols, &cascading)?;

    let mut val_lf = filtered_lf.select([col(&resolved_col)
        .cast(DataType::String)
        .fill_null(lit(""))
        .alias("__val")]);

    if let Some(q) = search.map(str::trim).filter(|s| !s.is_empty()) {
        let needle = q.to_lowercase();
        val_lf = val_lf.filter(
            col("__val")
                .str()
                .to_lowercase()
                .str()
                .contains_literal(lit(needle)),
        );
    }

    let grouped_df = val_lf
        .group_by([col("__val")])
        .agg([len().alias("__cnt")])
        .sort(
            ["__cnt", "__val"],
            SortMultipleOptions::default().with_order_descending_multi([true, false]),
        )
        .collect()
        .map_err(|e| format!("Failed computing distinct values for '{}': {}", resolved_col, e))?;

    let total_distinct = grouped_df.height();
    let truncated = total_distinct > safe_limit;
    let take_n = total_distinct.min(safe_limit);

    let val_col = grouped_df
        .column("__val")
        .map_err(|e| format!("Missing value column in distinct result: {}", e))?;
    let cnt_col = grouped_df
        .column("__cnt")
        .map_err(|e| format!("Missing count column in distinct result: {}", e))?;

    let mut values = Vec::with_capacity(take_n);
    for i in 0..take_n {
        let value = val_col
            .get(i)
            .map(|v| match v {
                AnyValue::Null => "".to_string(),
                AnyValue::String(s) => s.to_string(),
                AnyValue::StringOwned(s) => s.to_string(),
                other => other.to_string(),
            })
            .unwrap_or_default();
        let count = cnt_col
            .get(i)
            .ok()
            .and_then(|v| match v {
                AnyValue::UInt32(n) => Some(n as usize),
                AnyValue::UInt64(n) => Some(n as usize),
                AnyValue::Int64(n) => Some(n as usize),
                _ => None,
            })
            .unwrap_or(0);
        values.push(DistinctValueEntry { value, count });
    }

    Ok(ColumnDistinctValuesPayload {
        column: resolved_col,
        total_distinct,
        truncated,
        values,
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SqlQueryResultPayload {
    pub result_id: String,
    pub row_count: usize,
    pub columns: Vec<String>,
    pub duration_ms: u128,
    pub registered_tables: Vec<String>,
}

fn is_structural_sql_keyword(upper: &str) -> bool {
    matches!(
        upper,
        "SELECT"
            | "FROM"
            | "WHERE"
            | "JOIN"
            | "LEFT"
            | "RIGHT"
            | "INNER"
            | "OUTER"
            | "FULL"
            | "CROSS"
            | "ON"
            | "GROUP"
            | "ORDER"
            | "BY"
            | "HAVING"
            | "LIMIT"
            | "OFFSET"
            | "AS"
            | "AND"
            | "OR"
            | "NOT"
            | "IS"
            | "NULL"
            | "TRUE"
            | "FALSE"
            | "IN"
            | "LIKE"
            | "ILIKE"
            | "BETWEEN"
            | "CASE"
            | "WHEN"
            | "THEN"
            | "ELSE"
            | "END"
            | "DISTINCT"
            | "UNION"
            | "ALL"
            | "ASC"
            | "DESC"
            | "WITH"
            | "OVER"
            | "PARTITION"
            | "USING"
            | "EXCEPT"
            | "INTERSECT"
            | "CAST"
            | "EXISTS"
            | "NULLS"
            | "FIRST"
            | "LAST"
    )
}

/// Rewrites SQL column and table identifiers case-insensitively (Oracle SQL Developer style)
/// to match the exact casing in the registered Polars tables, while preserving string literals,
/// comments, SQL keywords, function calls, and `AS` aliases.
pub(crate) fn rewrite_sql_identifiers_case_insensitive(
    sql: &str,
    table_ci_map: &HashMap<String, String>,
    table_cols_ci: &HashMap<String, HashMap<String, String>>,
    global_col_ci: &HashMap<String, String>,
) -> String {
    let bytes = sql.as_bytes();
    let len = bytes.len();

    // Pass 1: collect table aliases from `FROM tbl [AS] alias` and `JOIN tbl [AS] alias`
    let mut alias_to_table: HashMap<String, String> = HashMap::new();
    {
        let mut tokens: Vec<String> = Vec::new();
        let mut i = 0;
        while i < len {
            let b = bytes[i];
            if b == b'\'' {
                i += 1;
                while i < len {
                    if bytes[i] == b'\'' {
                        if i + 1 < len && bytes[i + 1] == b'\'' {
                            i += 2;
                            continue;
                        }
                        i += 1;
                        break;
                    }
                    i += 1;
                }
                tokens.push("'STR'".to_string());
            } else if b == b'-' && i + 1 < len && bytes[i + 1] == b'-' {
                while i < len && bytes[i] != b'\n' {
                    i += 1;
                }
            } else if b == b'/' && i + 1 < len && bytes[i + 1] == b'*' {
                i += 2;
                while i + 1 < len && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                    i += 1;
                }
                i = (i + 2).min(len);
            } else if b == b'"' {
                let start = i + 1;
                i += 1;
                while i < len && bytes[i] != b'"' {
                    i += 1;
                }
                tokens.push(sql[start..i].to_string());
                if i < len {
                    i += 1;
                }
            } else if b.is_ascii_alphabetic() || b == b'_' {
                let start = i;
                while i < len && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                    i += 1;
                }
                tokens.push(sql[start..i].to_string());
            } else if b.is_ascii_whitespace() {
                i += 1;
            } else {
                tokens.push((b as char).to_string());
                i += 1;
            }
        }

        for idx in 0..tokens.len() {
            let u = tokens[idx].to_ascii_uppercase();
            if (u == "FROM" || u == "JOIN") && idx + 1 < tokens.len() {
                let tbl_lower = tokens[idx + 1].to_ascii_lowercase();
                if let Some(actual_tbl) = table_ci_map.get(&tbl_lower) {
                    let mut alias_idx = idx + 2;
                    if alias_idx < tokens.len()
                        && tokens[alias_idx].eq_ignore_ascii_case("AS")
                    {
                        alias_idx += 1;
                    }
                    if alias_idx < tokens.len() {
                        let cand = &tokens[alias_idx];
                        let cand_upper = cand.to_ascii_uppercase();
                        let is_ident = cand
                            .bytes()
                            .next()
                            .map(|c| c.is_ascii_alphabetic() || c == b'_')
                            .unwrap_or(false);
                        if is_ident && !is_structural_sql_keyword(&cand_upper) {
                            alias_to_table
                                .insert(cand.to_ascii_lowercase(), actual_tbl.clone());
                        }
                    }
                }
            }
        }
    }

    // Pass 2: rewrite identifiers in place preserving exact formatting
    let mut out = String::with_capacity(sql.len() + 16);
    let mut i = 0;
    let mut prev_word_upper = String::new();
    let mut prev_ident_lower = String::new();
    let mut after_dot = false;

    while i < len {
        let b = bytes[i];

        // Single-quoted string literal: copy verbatim
        if b == b'\'' {
            let start = i;
            i += 1;
            while i < len {
                if bytes[i] == b'\'' {
                    if i + 1 < len && bytes[i + 1] == b'\'' {
                        i += 2;
                        continue;
                    }
                    i += 1;
                    break;
                }
                i += 1;
            }
            out.push_str(&sql[start..i]);
            prev_word_upper.clear();
            after_dot = false;
            continue;
        }

        // Line comment: copy verbatim
        if b == b'-' && i + 1 < len && bytes[i + 1] == b'-' {
            let start = i;
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            out.push_str(&sql[start..i]);
            continue;
        }

        // Block comment: copy verbatim
        if b == b'/' && i + 1 < len && bytes[i + 1] == b'*' {
            let start = i;
            i += 2;
            while i + 1 < len && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(len);
            out.push_str(&sql[start..i]);
            continue;
        }

        // Double-quoted identifier: resolve column or table name case-insensitively
        if b == b'"' {
            let start = i + 1;
            i += 1;
            while i < len && bytes[i] != b'"' {
                i += 1;
            }
            let ident = &sql[start..i];
            if i < len {
                i += 1;
            }
            let ident_lower = ident.to_ascii_lowercase();
            let resolved = if prev_word_upper == "FROM" || prev_word_upper == "JOIN" {
                table_ci_map.get(&ident_lower).map(String::as_str)
            } else if prev_word_upper == "AS" {
                None
            } else if after_dot {
                let tbl = alias_to_table
                    .get(&prev_ident_lower)
                    .or_else(|| table_ci_map.get(&prev_ident_lower));
                tbl.and_then(|t| table_cols_ci.get(t))
                    .and_then(|m| m.get(&ident_lower))
                    .or_else(|| global_col_ci.get(&ident_lower))
                    .map(String::as_str)
            } else {
                global_col_ci.get(&ident_lower).map(String::as_str)
            };
            out.push('"');
            out.push_str(resolved.unwrap_or(ident));
            out.push('"');
            prev_word_upper = ident.to_ascii_uppercase();
            prev_ident_lower = ident_lower;
            after_dot = false;
            continue;
        }

        // Unquoted identifier
        if b.is_ascii_alphabetic() || b == b'_' {
            let start = i;
            while i < len && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                i += 1;
            }
            let ident = &sql[start..i];
            let ident_upper = ident.to_ascii_uppercase();
            let ident_lower = ident.to_ascii_lowercase();

            // Peek next non-whitespace char to detect function calls like COUNT(...)
            let mut peek = i;
            while peek < len && bytes[peek].is_ascii_whitespace() {
                peek += 1;
            }
            let before_lparen = peek < len && bytes[peek] == b'(';
            let before_dot = peek < len && bytes[peek] == b'.';

            let rewritten: Option<&str> = if prev_word_upper == "FROM" || prev_word_upper == "JOIN"
            {
                table_ci_map.get(&ident_lower).map(String::as_str)
            } else if prev_word_upper == "AS" || before_lparen || before_dot {
                None
            } else if after_dot {
                let tbl = alias_to_table
                    .get(&prev_ident_lower)
                    .or_else(|| table_ci_map.get(&prev_ident_lower));
                tbl.and_then(|t| table_cols_ci.get(t))
                    .and_then(|m| m.get(&ident_lower))
                    .or_else(|| global_col_ci.get(&ident_lower))
                    .map(String::as_str)
            } else if is_structural_sql_keyword(&ident_upper) {
                None
            } else {
                global_col_ci.get(&ident_lower).map(String::as_str)
            };

            out.push_str(rewritten.unwrap_or(ident));
            prev_word_upper = ident_upper;
            prev_ident_lower = ident_lower;
            after_dot = false;
            continue;
        }

        if b == b'.' {
            out.push('.');
            after_dot = true;
            i += 1;
            continue;
        }

        if b.is_ascii_whitespace() {
            out.push(b as char);
            i += 1;
            continue;
        }

        // Other punctuation/operators/digits
        let ch = sql[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
        if !b.is_ascii_digit() {
            prev_word_upper.clear();
            after_dot = false;
        }
    }

    out
}

fn needs_sql_quoting(ident: &str) -> bool {
    let mut chars = ident.chars();
    match chars.next() {
        Some(c) if c.is_ascii_alphabetic() || c == '_' => {}
        _ => return true,
    }
    !chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// Automatically wraps unquoted table names containing spaces or special characters
/// (e.g. `FROM Equipment Info e` or `JOIN Daily Report.csv r`) in double quotes
/// (`FROM "Equipment Info" e`) when they match a registered CSV stem.
pub(crate) fn auto_quote_spaced_table_names(sql: &str, table_ci_map: &HashMap<String, String>) -> String {
    let mut spaced_tables: Vec<&str> = table_ci_map
        .values()
        .map(String::as_str)
        .filter(|name| needs_sql_quoting(name))
        .collect();
    if spaced_tables.is_empty() {
        return sql.to_string();
    }
    // Longest-first so "Equipment Info Daily" matches before "Equipment Info"
    spaced_tables.sort_by(|a, b| b.len().cmp(&a.len()));

    let bytes = sql.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len + 16);
    let mut i = 0;
    let mut expect_table = false;

    while i < len {
        let b = bytes[i];

        // Single-quoted string literal: copy verbatim
        if b == b'\'' {
            let start = i;
            i += 1;
            while i < len {
                if bytes[i] == b'\'' {
                    if i + 1 < len && bytes[i + 1] == b'\'' {
                        i += 2;
                        continue;
                    }
                    i += 1;
                    break;
                }
                i += 1;
            }
            out.push_str(&sql[start..i]);
            expect_table = false;
            continue;
        }

        // Line comment: copy verbatim
        if b == b'-' && i + 1 < len && bytes[i + 1] == b'-' {
            let start = i;
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            out.push_str(&sql[start..i]);
            continue;
        }

        // Block comment: copy verbatim
        if b == b'/' && i + 1 < len && bytes[i + 1] == b'*' {
            let start = i;
            i += 2;
            while i + 1 < len && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(len);
            out.push_str(&sql[start..i]);
            continue;
        }

        // Already double-quoted identifier: copy verbatim
        if b == b'"' {
            let start = i;
            i += 1;
            while i < len && bytes[i] != b'"' {
                i += 1;
            }
            if i < len {
                i += 1;
            }
            out.push_str(&sql[start..i]);
            expect_table = false;
            continue;
        }

        if b.is_ascii_whitespace() {
            out.push(b as char);
            i += 1;
            continue;
        }

        // Right after FROM or JOIN: try matching any known spaced/special CSV table name
        if expect_table {
            let rem = &sql[i..];
            let mut matched: Option<(&str, usize)> = None;
            for &tbl in &spaced_tables {
                if rem.len() >= tbl.len()
                    && rem.is_char_boundary(tbl.len())
                    && rem[..tbl.len()].eq_ignore_ascii_case(tbl)
                {
                    let mut consumed = tbl.len();
                    let after_tbl = &rem[consumed..];
                    if after_tbl.len() >= 4
                        && after_tbl.is_char_boundary(4)
                        && after_tbl[..4].eq_ignore_ascii_case(".csv")
                    {
                        consumed += 4;
                    }
                    let boundary_ok = consumed == rem.len()
                        || matches!(
                            rem.as_bytes()[consumed],
                            b' ' | b'\t' | b'\r' | b'\n' | b',' | b';' | b')' | b'.'
                        );
                    if boundary_ok {
                        matched = Some((tbl, consumed));
                        break;
                    }
                }
            }
            if let Some((actual_tbl, consumed)) = matched {
                out.push('"');
                out.push_str(actual_tbl);
                out.push('"');
                i += consumed;
                expect_table = false;
                continue;
            }
        }

        if b.is_ascii_alphabetic() || b == b'_' {
            let start = i;
            while i < len && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                i += 1;
            }
            let word = &sql[start..i];
            out.push_str(word);
            expect_table = word.eq_ignore_ascii_case("FROM") || word.eq_ignore_ascii_case("JOIN");
            continue;
        }

        let ch = sql[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
        expect_table = false;
    }

    out
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExtraSqlTable {
    pub name: String,
    pub result_id: String,
}

/// Runs an ad-hoc Polars SQL query against the currently loaded CSV in CSV Explorer
/// (registered as both `data` and its filename stem), plus any other CSVs in the
/// working folder referenced by stem in the query.
/// Column and table identifiers are resolved case-insensitively (SQL Developer style).
pub fn run_explorer_sql_impl(
    result_id: &str,
    primary_table_name: &str,
    folder_path: Option<&str>,
    sql: &str,
) -> Result<SqlQueryResultPayload, String> {
    run_explorer_sql_with_extra_tables_impl(result_id, primary_table_name, folder_path, sql, &[])
}

/// Same as `run_explorer_sql_impl`, plus registers any additional open CSV Explorer tabs
/// (including combined CSVs, Excel sheets, or renamed tabs) so users can run cross-tab SQL JOINs.
pub fn run_explorer_sql_with_extra_tables_impl(
    result_id: &str,
    primary_table_name: &str,
    folder_path: Option<&str>,
    sql: &str,
    extra_tables: &[ExtraSqlTable],
) -> Result<SqlQueryResultPayload, String> {
    let start = std::time::Instant::now();
    let trimmed_sql = sql.trim().trim_end_matches(';').trim();
    if trimmed_sql.is_empty() {
        return Err("Enter a SQL query to run.".to_string());
    }

    let path = lookup_result_path(result_id)?;
    let mut ctx = polars::sql::SQLContext::new();
    let mut registered_tables: Vec<String> = Vec::new();
    let mut table_ci_map: HashMap<String, String> = HashMap::new();
    let mut table_cols_ci: HashMap<String, HashMap<String, String>> = HashMap::new();
    let mut global_col_ci: HashMap<String, String> = HashMap::new();

    let register_schema_cols = |tbl_name: &str,
                                mut lf: LazyFrame,
                                table_cols_ci: &mut HashMap<String, HashMap<String, String>>,
                                global_col_ci: &mut HashMap<String, String>| {
        if let Ok(schema) = lf.collect_schema() {
            let mut per_tbl = HashMap::new();
            for name in schema.iter_names() {
                let s = name.to_string();
                let low = s.to_ascii_lowercase();
                per_tbl.insert(low.clone(), s.clone());
                global_col_ci.entry(low).or_insert(s);
            }
            table_cols_ci.insert(tbl_name.to_string(), per_tbl);
        }
    };

    // Register primary loaded CSV as `data`
    let lf_data = LazyFrame::scan_parquet(&path, ScanArgsParquet::default())
        .map_err(|e| format!("Failed scanning loaded CSV '{}': {}", result_id, e))?;
    register_schema_cols(
        "data",
        lf_data.clone(),
        &mut table_cols_ci,
        &mut global_col_ci,
    );
    ctx.register("data", lf_data);
    registered_tables.push("data".to_string());
    table_ci_map.insert("data".to_string(), "data".to_string());

    // Also register under its filename stem / custom tab name (e.g. equipment_info)
    let stem_clean = primary_table_name.trim().trim_end_matches(".csv").trim();
    if !stem_clean.is_empty() && !table_ci_map.contains_key(&stem_clean.to_ascii_lowercase()) {
        let lf_stem = LazyFrame::scan_parquet(&path, ScanArgsParquet::default())
            .map_err(|e| format!("Failed scanning loaded CSV '{}': {}", result_id, e))?;
        if let Some(cols_map) = table_cols_ci.get("data").cloned() {
            table_cols_ci.insert(stem_clean.to_string(), cols_map);
        }
        ctx.register(stem_clean, lf_stem);
        registered_tables.push(stem_clean.to_string());
        table_ci_map.insert(stem_clean.to_ascii_lowercase(), stem_clean.to_string());
    }

    // Register any other open CSV Explorer tabs (combined CSVs, Excel sheets, renamed tabs)
    for extra in extra_tables {
        let tbl_clean = extra.name.trim().trim_end_matches(".csv").trim();
        let tbl_lower = tbl_clean.to_ascii_lowercase();
        if tbl_clean.is_empty() || table_ci_map.contains_key(&tbl_lower) {
            continue;
        }
        if let Ok(extra_path) = lookup_result_path(&extra.result_id) {
            if let Ok(extra_lf) = LazyFrame::scan_parquet(&extra_path, ScanArgsParquet::default()) {
                register_schema_cols(
                    tbl_clean,
                    extra_lf.clone(),
                    &mut table_cols_ci,
                    &mut global_col_ci,
                );
                ctx.register(tbl_clean, extra_lf);
                registered_tables.push(tbl_clean.to_string());
                table_ci_map.insert(tbl_lower, tbl_clean.to_string());
            }
        }
    }

    // Lazily register any other working-folder CSVs mentioned in the SQL query
    if let Some(folder) = folder_path.map(str::trim).filter(|s| !s.is_empty()) {
        let sql_lower = trimmed_sql.to_ascii_lowercase();
        if let Ok(entries) = crate::config::list_folder_csvs_impl(folder) {
            for entry in entries {
                let st_lower = entry.stem.to_ascii_lowercase();
                if table_ci_map.contains_key(&st_lower) {
                    continue;
                }
                if sql_lower.contains(&st_lower) {
                    if let Ok(other_lf) = LazyCsvReader::new(&entry.path)
                        .with_has_header(true)
                        .with_encoding(CsvEncoding::LossyUtf8)
                        .with_infer_schema_length(None)
                        .finish()
                    {
                        register_schema_cols(
                            &entry.stem,
                            other_lf.clone(),
                            &mut table_cols_ci,
                            &mut global_col_ci,
                        );
                        ctx.register(&entry.stem, other_lf);
                        registered_tables.push(entry.stem.clone());
                        table_ci_map.insert(st_lower, entry.stem.clone());
                    }
                }
            }
        }
    }

    let quoted_sql = auto_quote_spaced_table_names(trimmed_sql, &table_ci_map);
    let rewritten_sql = rewrite_sql_identifiers_case_insensitive(
        &quoted_sql,
        &table_ci_map,
        &table_cols_ci,
        &global_col_ci,
    );

    let mut df = ctx
        .execute(&rewritten_sql)
        .map_err(|e| format!("SQL error: {}", e))?
        .collect()
        .map_err(|e| format!("Failed executing SQL query: {}", e))?;

    let out_dir = results_dir()?;
    let out_result_id = next_result_id("sql_query");
    let parquet_path = out_dir.join(format!("{out_result_id}.parquet"));
    let file = File::create(&parquet_path).map_err(|e| {
        format!(
            "Failed creating SQL result parquet {}: {}",
            parquet_path.display(),
            e
        )
    })?;
    ParquetWriter::new(file)
        .finish(&mut df)
        .map_err(|e| format!("Failed writing SQL result parquet: {}", e))?;

    if let Ok(mut guard) = result_registry().lock() {
        guard.insert(out_result_id.clone(), parquet_path);
    }

    let columns: Vec<String> = df
        .get_column_names()
        .into_iter()
        .map(|s| s.to_string())
        .collect();
    let row_count = df.height();

    Ok(SqlQueryResultPayload {
        result_id: out_result_id,
        row_count,
        columns,
        duration_ms: start.elapsed().as_millis(),
        registered_tables,
    })
}

/// Removes `.parquet` files older than `max_age_secs` inside `dir` and its `results/` subfolder.
/// Best-effort: ignores files that are currently locked or cannot be removed.
pub fn cleanup_old_cache_files_in_dir(dir: &Path, max_age_secs: u64) -> usize {
    let now = SystemTime::now();
    let max_age = std::time::Duration::from_secs(max_age_secs);
    let mut removed = 0usize;

    let dirs_to_scan = [dir.to_path_buf(), dir.join("results")];
    for target_dir in dirs_to_scan {
        let Ok(entries) = fs::read_dir(&target_dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            let is_parquet = path
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| e.eq_ignore_ascii_case("parquet"))
                .unwrap_or(false);
            if !is_parquet {
                continue;
            }
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            let Ok(modified) = meta.modified() else {
                continue;
            };
            let Ok(age) = now.duration_since(modified) else {
                continue;
            };
            if age >= max_age && fs::remove_file(&path).is_ok() {
                removed += 1;
            }
        }
    }
    removed
}

/// Cleans `.parquet` cache files older than `max_age_secs` in the default TatCsvAnalyser cache directory.
pub fn cleanup_old_cache_files_impl(max_age_secs: u64) -> Result<usize, String> {
    let cache_dir = resolve_cache_dir()?;
    Ok(cleanup_old_cache_files_in_dir(&cache_dir, max_age_secs))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConcatFileRowCount {
    pub file_name: String,
    pub row_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConcatCsvResultPayload {
    pub profile: SingleCsvProfilePayload,
    pub file_count: usize,
    pub per_file_rows: Vec<ConcatFileRowCount>,
}

/// Vertically combines (UNION ALL) multiple CSV files into a single dataset when all files
/// have matching columns (optionally case-insensitive and independent of column order).
/// Returns a full `SingleCsvProfilePayload` so the combined result opens directly in CSV Explorer
/// with Data Preview, Pivot Chart, SQL Query, Column Profile, and Export CSV.
pub fn concat_matching_csvs_impl(
    csv_paths: &[String],
    add_source_column: bool,
    ignore_case: bool,
) -> Result<ConcatCsvResultPayload, String> {
    let start = std::time::Instant::now();
    if csv_paths.len() < 2 {
        return Err("Select at least 2 CSV files to combine.".to_string());
    }

    for p in csv_paths {
        if !Path::new(p).is_file() {
            return Err(format!("CSV file does not exist: {}", p));
        }
    }

    // 1. Read and validate headers of all selected CSVs against the first file
    let first_path = Path::new(&csv_paths[0]);
    let first_name = first_path
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| csv_paths[0].clone());

    let mut first_lf = LazyCsvReader::new(first_path)
        .with_has_header(true)
        .with_encoding(CsvEncoding::LossyUtf8)
        .with_infer_schema_length(None)
        .finish()
        .map_err(|e| format!("Failed to scan CSV '{}': {}", first_name, e))?;
    let first_schema = first_lf
        .collect_schema()
        .map_err(|e| format!("Failed reading schema of '{}': {}", first_name, e))?;
    let canonical_cols: Vec<String> = first_schema.iter_names().map(|s| s.to_string()).collect();
    if canonical_cols.is_empty() {
        return Err(format!("CSV '{}' has no columns.", first_name));
    }

    let norm_key = |s: &str| -> String {
        if ignore_case {
            s.trim().to_ascii_lowercase()
        } else {
            s.trim().to_string()
        }
    };
    let canonical_norm_set: HashSet<String> =
        canonical_cols.iter().map(|c| norm_key(c)).collect();

    let mut aligned_lfs: Vec<LazyFrame> = Vec::with_capacity(csv_paths.len());
    let mut per_file_rows: Vec<ConcatFileRowCount> = Vec::with_capacity(csv_paths.len());

    for raw_path in csv_paths {
        let p = Path::new(raw_path);
        let fname = p
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| raw_path.clone());

        let mut lf = LazyCsvReader::new(p)
            .with_has_header(true)
            .with_encoding(CsvEncoding::LossyUtf8)
            .with_infer_schema_length(None)
            .finish()
            .map_err(|e| format!("Failed to scan CSV '{}': {}", fname, e))?;
        let schema = lf
            .collect_schema()
            .map_err(|e| format!("Failed reading schema of '{}': {}", fname, e))?;
        let file_cols: Vec<String> = schema.iter_names().map(|s| s.to_string()).collect();

        let mut file_col_by_norm: HashMap<String, String> = HashMap::new();
        for c in &file_cols {
            file_col_by_norm.insert(norm_key(c), c.clone());
        }

        let missing: Vec<String> = canonical_cols
            .iter()
            .filter(|c| !file_col_by_norm.contains_key(&norm_key(c)))
            .cloned()
            .collect();
        let extra: Vec<String> = file_cols
            .iter()
            .filter(|c| !canonical_norm_set.contains(&norm_key(c)))
            .cloned()
            .collect();

        if !missing.is_empty() || !extra.is_empty() {
            let mut details = Vec::new();
            if !missing.is_empty() {
                details.push(format!("missing: [{}]", missing.join(", ")));
            }
            if !extra.is_empty() {
                details.push(format!("extra: [{}]", extra.join(", ")));
            }
            return Err(format!(
                "Column mismatch in '{}' vs '{}' ({}). All files must have matching columns.",
                fname,
                first_name,
                details.join("; ")
            ));
        }

        // Count rows for this file
        let cnt_df = lf
            .clone()
            .select([len().alias("__cnt")])
            .collect()
            .map_err(|e| format!("Failed counting rows in '{}': {}", fname, e))?;
        let f_rows = cnt_df
            .column("__cnt")
            .ok()
            .and_then(|c| c.get(0).ok())
            .and_then(|v| match v {
                AnyValue::UInt32(n) => Some(n as usize),
                AnyValue::UInt64(n) => Some(n as usize),
                AnyValue::Int64(n) => Some(n as usize),
                _ => None,
            })
            .unwrap_or(0);
        per_file_rows.push(ConcatFileRowCount {
            file_name: fname.clone(),
            row_count: f_rows,
        });

        // Reorder and rename columns to canonical first-file order/casing
        let mut select_exprs: Vec<Expr> = Vec::with_capacity(canonical_cols.len() + 1);
        if add_source_column {
            select_exprs.push(lit(fname.clone()).alias("__source_file"));
        }
        for canon in &canonical_cols {
            let actual = file_col_by_norm
                .get(&norm_key(canon))
                .cloned()
                .unwrap_or_else(|| canon.clone());
            if actual == *canon {
                select_exprs.push(col(&actual));
            } else {
                select_exprs.push(col(&actual).alias(canon));
            }
        }
        aligned_lfs.push(lf.select(select_exprs));
    }

    let mut combined_df = concat(
        aligned_lfs,
        UnionArgs {
            parallel: true,
            rechunk: true,
            to_supertypes: true,
            diagonal: false,
            from_partitioned_ds: false,
            maintain_order: true,
        },
    )
    .map_err(|e| format!("Failed combining CSVs: {}", e))?
    .collect()
    .map_err(|e| format!("Failed collecting combined CSVs: {}", e))?;

    let out_dir = results_dir()?;
    let result_id = next_result_id("combined_csv");
    let parquet_path = out_dir.join(format!("{result_id}.parquet"));
    let file = File::create(&parquet_path).map_err(|e| {
        format!(
            "Failed creating combined parquet {}: {}",
            parquet_path.display(),
            e
        )
    })?;
    ParquetWriter::new(file)
        .finish(&mut combined_df)
        .map_err(|e| format!("Failed writing combined parquet: {}", e))?;

    if let Ok(mut guard) = result_registry().lock() {
        guard.insert(result_id.clone(), parquet_path);
    }

    // Compute per-column profile for the combined DataFrame
    let row_count = combined_df.height();
    let columns: Vec<String> = combined_df
        .get_column_names()
        .into_iter()
        .map(|s| s.to_string())
        .collect();

    let mut minmax_exprs: Vec<Expr> = Vec::with_capacity(columns.len() * 2);
    for (idx, c) in columns.iter().enumerate() {
        minmax_exprs.push(
            col(c)
                .min()
                .cast(DataType::String)
                .alias(&format!("__min_{idx}")),
        );
        minmax_exprs.push(
            col(c)
                .max()
                .cast(DataType::String)
                .alias(&format!("__max_{idx}")),
        );
    }
    let minmax_df = if !columns.is_empty() && row_count > 0 {
        combined_df.clone().lazy().select(minmax_exprs).collect().ok()
    } else {
        None
    };

    let mut profiles = Vec::with_capacity(columns.len());
    for (idx, col_s) in combined_df.get_columns().iter().enumerate() {
        let name = col_s.name().to_string();
        let dtype = format!("{}", col_s.dtype());
        let null_count = col_s.null_count();
        let blank_count = if matches!(col_s.dtype(), DataType::String) {
            col_s
                .str()
                .map(|ca| {
                    ca.into_iter()
                        .filter(|opt| matches!(opt, Some(s) if s.trim().is_empty()))
                        .count()
                })
                .unwrap_or(0)
        } else {
            0
        };
        let non_empty_count = row_count.saturating_sub(null_count + blank_count);
        let raw_unique = col_s.n_unique().unwrap_or(0);
        let unique_non_null = if null_count > 0 {
            raw_unique.saturating_sub(1)
        } else {
            raw_unique
        };
        let non_null_count = row_count.saturating_sub(null_count);
        let duplicate_count = non_null_count.saturating_sub(unique_non_null);

        let mut sample_values: Vec<String> = Vec::new();
        let mut seen_samples: HashSet<String> = HashSet::new();
        let scan_cap = row_count.min(5000);
        for r in 0..scan_cap {
            if let Ok(av) = col_s.get(r) {
                let s = any_value_to_clean_string(av);
                let trimmed = s.trim();
                if !trimmed.is_empty() && seen_samples.insert(trimmed.to_string()) {
                    sample_values.push(trimmed.to_string());
                    if sample_values.len() >= 4 {
                        break;
                    }
                }
            }
        }

        let min_value = minmax_df
            .as_ref()
            .and_then(|m| m.column(&format!("__min_{idx}")).ok())
            .and_then(|c| c.get(0).ok())
            .map(any_value_to_clean_string)
            .filter(|s| !s.is_empty());
        let max_value = minmax_df
            .as_ref()
            .and_then(|m| m.column(&format!("__max_{idx}")).ok())
            .and_then(|c| c.get(0).ok())
            .map(any_value_to_clean_string)
            .filter(|s| !s.is_empty());

        profiles.push(ColumnProfile {
            name,
            dtype,
            null_count,
            blank_count,
            non_empty_count,
            unique_count: unique_non_null,
            duplicate_count,
            min_value,
            max_value,
            sample_values,
        });
    }

    let combined_label = format!("Combined ({} CSVs)", csv_paths.len());
    let summary_desc = per_file_rows
        .iter()
        .map(|f| format!("{} ({})", f.file_name, f.row_count))
        .collect::<Vec<_>>()
        .join(" + ");

    Ok(ConcatCsvResultPayload {
        profile: SingleCsvProfilePayload {
            result_id,
            file_name: combined_label,
            file_path: summary_desc,
            row_count,
            column_count: columns.len(),
            duration_ms: start.elapsed().as_millis(),
            columns,
            profiles,
        },
        file_count: csv_paths.len(),
        per_file_rows,
    })
}

/// Lists all worksheet names in an Excel/ODS workbook (`.xlsx`, `.xls`, `.xlsb`, `.ods`).
pub fn list_excel_sheets_impl(excel_path: &str) -> Result<Vec<String>, String> {
    use calamine::Reader;
    let src = Path::new(excel_path);
    if !src.is_file() {
        return Err(format!("Excel file does not exist: {}", excel_path));
    }
    let workbook = calamine::open_workbook_auto(src)
        .map_err(|e| format!("Failed opening Excel workbook '{}': {}", excel_path, e))?;
    Ok(workbook.sheet_names().to_vec())
}

fn excel_cell_to_string(cell: &calamine::Data) -> Option<String> {
    match cell {
        calamine::Data::Empty => None,
        calamine::Data::String(s) => {
            if s.is_empty() {
                None
            } else {
                Some(s.clone())
            }
        }
        calamine::Data::Int(i) => Some(i.to_string()),
        calamine::Data::Float(f) => {
            if f.fract() == 0.0 && f.abs() < 9_007_199_254_740_992.0 {
                Some(format!("{}", *f as i64))
            } else {
                Some(f.to_string())
            }
        }
        calamine::Data::Bool(b) => Some(b.to_string()),
        calamine::Data::DateTime(dt) => Some(dt.to_string()),
        calamine::Data::DateTimeIso(s) => Some(s.clone()),
        calamine::Data::DurationIso(s) => Some(s.clone()),
        calamine::Data::Error(e) => Some(format!("#{:?}", e)),
    }
}

/// Loads a worksheet from an Excel/ODS workbook into a cached Parquet result and returns
/// the same `SingleCsvProfilePayload` used by CSV Explorer (preview, filter, duplicates,
/// pivot charts, and Polars SQL all work seamlessly).
pub fn inspect_excel_sheet_impl(
    excel_path: &str,
    sheet_name: Option<&str>,
    header_row: usize,
) -> Result<SingleCsvProfilePayload, String> {
    use calamine::Reader;
    let start = std::time::Instant::now();
    let src = Path::new(excel_path);
    if !src.is_file() {
        return Err(format!("Excel file does not exist: {}", excel_path));
    }

    let mut workbook = calamine::open_workbook_auto(src)
        .map_err(|e| format!("Failed opening Excel workbook '{}': {}", excel_path, e))?;
    let sheets = workbook.sheet_names().to_vec();
    if sheets.is_empty() {
        return Err(format!("Excel workbook '{}' contains no sheets.", excel_path));
    }

    let target_sheet = sheet_name
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| sheets[0].clone());

    let range = workbook
        .worksheet_range(&target_sheet)
        .map_err(|e| format!("Failed reading sheet '{}' from '{}': {}", target_sheet, excel_path, e))?;

    let all_rows: Vec<&[calamine::Data]> = range.rows().collect();
    if all_rows.is_empty() {
        return Err(format!("Sheet '{}' is empty.", target_sheet));
    }

    let hdr_idx = header_row.saturating_sub(1);
    if hdr_idx >= all_rows.len() {
        return Err(format!(
            "Header row {} exceeds sheet '{}' row count ({}).",
            header_row,
            target_sheet,
            all_rows.len()
        ));
    }

    let header_cells = all_rows[hdr_idx];
    let col_count = header_cells.len();
    if col_count == 0 {
        return Err(format!("Sheet '{}' has no columns at row {}.", target_sheet, header_row));
    }

    // Build unique, non-empty column names
    let mut col_names: Vec<String> = Vec::with_capacity(col_count);
    let mut seen_names: HashMap<String, usize> = HashMap::new();
    for (idx, cell) in header_cells.iter().enumerate() {
        let base = excel_cell_to_string(cell)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| format!("Column_{}", idx + 1));
        let count = seen_names.entry(base.clone()).or_insert(0);
        *count += 1;
        if *count == 1 {
            col_names.push(base);
        } else {
            col_names.push(format!("{}_{}", base, *count));
        }
    }

    let data_rows = &all_rows[(hdr_idx + 1)..];
    let row_count = data_rows.len();

    // Build typed Polars Series per column (Int64 / Float64 if purely numeric, otherwise String)
    let mut series_vec: Vec<Column> = Vec::with_capacity(col_count);
    for (c_idx, col_name) in col_names.iter().enumerate() {
        let mut all_int = true;
        let mut all_num = true;
        let mut has_any = false;

        for row in data_rows {
            if let Some(cell) = row.get(c_idx) {
                match cell {
                    calamine::Data::Empty => {}
                    calamine::Data::Int(_) => {
                        has_any = true;
                    }
                    calamine::Data::Float(f) if f.is_finite() => {
                        has_any = true;
                        if f.fract() != 0.0 || f.abs() >= 9_007_199_254_740_992.0 {
                            all_int = false;
                        }
                    }
                    calamine::Data::String(s) if s.trim().is_empty() => {}
                    _ => {
                        has_any = true;
                        all_int = false;
                        all_num = false;
                        break;
                    }
                }
            }
        }

        let s: Series = if has_any && all_int {
            let vals: Vec<Option<i64>> = data_rows
                .iter()
                .map(|row| match row.get(c_idx) {
                    Some(calamine::Data::Int(i)) => Some(*i),
                    Some(calamine::Data::Float(f)) if f.is_finite() => Some(*f as i64),
                    _ => None,
                })
                .collect();
            Series::new(col_name.as_str().into(), vals)
        } else if has_any && all_num {
            let vals: Vec<Option<f64>> = data_rows
                .iter()
                .map(|row| match row.get(c_idx) {
                    Some(calamine::Data::Int(i)) => Some(*i as f64),
                    Some(calamine::Data::Float(f)) if f.is_finite() => Some(*f),
                    _ => None,
                })
                .collect();
            Series::new(col_name.as_str().into(), vals)
        } else {
            let vals: Vec<Option<String>> = data_rows
                .iter()
                .map(|row| row.get(c_idx).and_then(excel_cell_to_string))
                .collect();
            Series::new(col_name.as_str().into(), vals)
        };
        series_vec.push(s.into());
    }

    let mut df = DataFrame::new(series_vec)
        .map_err(|e| format!("Failed building DataFrame from Excel sheet '{}': {}", target_sheet, e))?;

    let file_name = src
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| excel_path.to_string());
    let file_stem = src
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "excel".to_string());

    let out_dir = results_dir()?;
    let result_id = next_result_id(&format!("excel_{}_{}", file_stem, target_sheet));
    let parquet_path = out_dir.join(format!("{result_id}.parquet"));
    let file = File::create(&parquet_path).map_err(|e| {
        format!(
            "Failed creating explorer parquet {}: {}",
            parquet_path.display(),
            e
        )
    })?;
    ParquetWriter::new(file)
        .finish(&mut df)
        .map_err(|e| format!("Failed writing explorer parquet: {}", e))?;

    if let Ok(mut guard) = result_registry().lock() {
        guard.insert(result_id.clone(), parquet_path);
    }

    let columns: Vec<String> = df
        .get_column_names()
        .into_iter()
        .map(|s| s.to_string())
        .collect();

    let mut minmax_exprs: Vec<Expr> = Vec::with_capacity(columns.len() * 2);
    for (idx, c) in columns.iter().enumerate() {
        minmax_exprs.push(col(c).min().cast(DataType::String).alias(&format!("__min_{idx}")));
        minmax_exprs.push(col(c).max().cast(DataType::String).alias(&format!("__max_{idx}")));
    }
    let minmax_df = if !columns.is_empty() && row_count > 0 {
        df.clone().lazy().select(minmax_exprs).collect().ok()
    } else {
        None
    };

    let mut profiles = Vec::with_capacity(columns.len());
    for (idx, col_s) in df.get_columns().iter().enumerate() {
        let name = col_s.name().to_string();
        let dtype = format!("{}", col_s.dtype());
        let null_count = col_s.null_count();
        let blank_count = if matches!(col_s.dtype(), DataType::String) {
            col_s
                .str()
                .map(|ca| {
                    ca.into_iter()
                        .filter(|opt| matches!(opt, Some(s) if s.trim().is_empty()))
                        .count()
                })
                .unwrap_or(0)
        } else {
            0
        };
        let non_empty_count = row_count.saturating_sub(null_count + blank_count);
        let raw_unique = col_s.n_unique().unwrap_or(0);
        let unique_non_null = if null_count > 0 {
            raw_unique.saturating_sub(1)
        } else {
            raw_unique
        };
        let non_null_count = row_count.saturating_sub(null_count);
        let duplicate_count = non_null_count.saturating_sub(unique_non_null);

        let mut sample_values: Vec<String> = Vec::new();
        let mut seen_samples: HashSet<String> = HashSet::new();
        let scan_cap = row_count.min(5000);
        for r in 0..scan_cap {
            if let Ok(av) = col_s.get(r) {
                let s = any_value_to_clean_string(av);
                let trimmed = s.trim();
                if !trimmed.is_empty() && seen_samples.insert(trimmed.to_string()) {
                    sample_values.push(trimmed.to_string());
                    if sample_values.len() >= 4 {
                        break;
                    }
                }
            }
        }

        let min_value = minmax_df
            .as_ref()
            .and_then(|m| m.column(&format!("__min_{idx}")).ok())
            .and_then(|c| c.get(0).ok())
            .map(any_value_to_clean_string)
            .filter(|s| !s.is_empty());
        let max_value = minmax_df
            .as_ref()
            .and_then(|m| m.column(&format!("__max_{idx}")).ok())
            .and_then(|c| c.get(0).ok())
            .map(any_value_to_clean_string)
            .filter(|s| !s.is_empty());

        profiles.push(ColumnProfile {
            name,
            dtype,
            null_count,
            blank_count,
            non_empty_count,
            unique_count: unique_non_null,
            duplicate_count,
            min_value,
            max_value,
            sample_values,
        });
    }

    Ok(SingleCsvProfilePayload {
        result_id,
        file_name: format!("{} [{}]", file_name, target_sheet),
        file_path: excel_path.to_string(),
        row_count,
        column_count: columns.len(),
        duration_ms: start.elapsed().as_millis(),
        columns,
        profiles,
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CsvDiffRow {
    /// "added" | "removed" | "modified"
    pub status: String,
    pub left_row_num: Option<usize>,
    pub right_row_num: Option<usize>,
    pub row_key: String,
    pub left_values: Vec<String>,
    pub right_values: Vec<String>,
    pub changed_col_indices: Vec<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CsvDiffPayload {
    pub result_id: String,
    pub left_file_name: String,
    pub right_file_name: String,
    pub left_row_count: usize,
    pub right_row_count: usize,
    pub key_columns: Vec<String>,
    pub columns: Vec<String>,
    pub only_in_left_columns: Vec<String>,
    pub only_in_right_columns: Vec<String>,
    pub added_count: usize,
    pub removed_count: usize,
    pub modified_count: usize,
    pub unchanged_count: usize,
    pub total_diff_rows: usize,
    pub truncated: bool,
    pub rows: Vec<CsvDiffRow>,
    pub duration_ms: u128,
}

/// Compares two CSV files either by one or more key columns (order-independent) or
/// row-by-row (when `key_columns` is empty), returning exact cell-level differences
/// and saving a full exportable diff report (CSV / Excel) in the result cache.
pub fn compare_two_csvs_impl(
    left_path: &str,
    right_path: &str,
    key_columns: &[String],
    trim_and_ci: bool,
    max_diff_rows: usize,
) -> Result<CsvDiffPayload, String> {
    let start = std::time::Instant::now();
    let l_src = Path::new(left_path);
    let r_src = Path::new(right_path);
    if !l_src.is_file() {
        return Err(format!("Baseline CSV (File A) does not exist: {}", left_path));
    }
    if !r_src.is_file() {
        return Err(format!("Target CSV (File B) does not exist: {}", right_path));
    }

    let left_file_name = l_src
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| left_path.to_string());
    let right_file_name = r_src
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| right_path.to_string());

    let left_df = LazyCsvReader::new(l_src)
        .with_has_header(true)
        .with_encoding(CsvEncoding::LossyUtf8)
        .with_infer_schema_length(None)
        .finish()
        .map_err(|e| format!("Failed scanning File A '{}': {}", left_file_name, e))?
        .collect()
        .map_err(|e| format!("Failed reading File A '{}': {}", left_file_name, e))?;

    let right_df = LazyCsvReader::new(r_src)
        .with_has_header(true)
        .with_encoding(CsvEncoding::LossyUtf8)
        .with_infer_schema_length(None)
        .finish()
        .map_err(|e| format!("Failed scanning File B '{}': {}", right_file_name, e))?
        .collect()
        .map_err(|e| format!("Failed reading File B '{}': {}", right_file_name, e))?;

    let left_cols: Vec<String> = left_df
        .get_column_names()
        .into_iter()
        .map(|s| s.to_string())
        .collect();
    let right_cols: Vec<String> = right_df
        .get_column_names()
        .into_iter()
        .map(|s| s.to_string())
        .collect();

    let mut right_col_by_lower: HashMap<String, String> = HashMap::new();
    for rc in &right_cols {
        right_col_by_lower.insert(rc.trim().to_ascii_lowercase(), rc.clone());
    }

    let mut common_left_cols: Vec<String> = Vec::new();
    let mut common_right_cols: Vec<String> = Vec::new();
    let mut only_in_left_columns: Vec<String> = Vec::new();
    let mut matched_right_lowers: HashSet<String> = HashSet::new();

    for lc in &left_cols {
        let low = lc.trim().to_ascii_lowercase();
        if let Some(rc) = right_col_by_lower.get(&low) {
            common_left_cols.push(lc.clone());
            common_right_cols.push(rc.clone());
            matched_right_lowers.insert(low);
        } else {
            only_in_left_columns.push(lc.clone());
        }
    }

    let only_in_right_columns: Vec<String> = right_cols
        .iter()
        .filter(|rc| !matched_right_lowers.contains(&rc.trim().to_ascii_lowercase()))
        .cloned()
        .collect();

    if common_left_cols.is_empty() {
        return Err("No matching columns found between File A and File B.".to_string());
    }

    // Resolve requested key column indices in `common_left_cols`
    let mut key_indices: Vec<usize> = Vec::new();
    let mut resolved_key_names: Vec<String> = Vec::new();
    for k in key_columns {
        let k_low = k.trim().to_ascii_lowercase();
        if k_low.is_empty() {
            continue;
        }
        let idx = common_left_cols
            .iter()
            .position(|c| c.trim().to_ascii_lowercase() == k_low)
            .ok_or_else(|| {
                format!(
                    "Key column '{}' is not present in both File A and File B.",
                    k
                )
            })?;
        if !key_indices.contains(&idx) {
            key_indices.push(idx);
            resolved_key_names.push(common_left_cols[idx].clone());
        }
    }

    let col_count = common_left_cols.len();
    let left_row_count = left_df.height();
    let right_row_count = right_df.height();

    // Pre-extract stringified column vectors for fast row access
    let extract_matrix = |df: &DataFrame, cols: &[String]| -> Vec<Vec<String>> {
        let n_rows = df.height();
        let mut mat: Vec<Vec<String>> = Vec::with_capacity(cols.len());
        for cname in cols {
            let mut col_vals = Vec::with_capacity(n_rows);
            if let Ok(col_s) = df.column(cname) {
                for r in 0..n_rows {
                    let s = col_s
                        .get(r)
                        .map(any_value_to_clean_string)
                        .unwrap_or_default();
                    col_vals.push(s);
                }
            } else {
                col_vals.resize(n_rows, String::new());
            }
            mat.push(col_vals);
        }
        mat
    };

    let left_mat = extract_matrix(&left_df, &common_left_cols);
    let right_mat = extract_matrix(&right_df, &common_right_cols);

    let norm_val = |s: &str| -> String {
        if trim_and_ci {
            s.trim().to_ascii_lowercase()
        } else {
            s.to_string()
        }
    };

    let get_row = |mat: &[Vec<String>], r: usize| -> Vec<String> {
        (0..col_count).map(|c| mat[c][r].clone()).collect()
    };

    let mut added_count = 0usize;
    let mut removed_count = 0usize;
    let mut modified_count = 0usize;
    let mut unchanged_count = 0usize;

    let ui_cap = max_diff_rows.clamp(1, 5000);
    let mut ui_rows: Vec<CsvDiffRow> = Vec::new();
    let mut ui_modified_count = 0usize;
    let mut ui_removed_count = 0usize;
    let mut ui_added_count = 0usize;

    // Full export buffers (written to Parquet so user can export full diff to CSV/Excel)
    let mut exp_status: Vec<String> = Vec::new();
    let mut exp_left_row: Vec<Option<i64>> = Vec::new();
    let mut exp_right_row: Vec<Option<i64>> = Vec::new();
    let mut exp_changed_cols: Vec<String> = Vec::new();
    let mut exp_col_vals: Vec<Vec<String>> = vec![Vec::new(); col_count];

    let mut push_diff = |status: &str,
                         l_num: Option<usize>,
                         r_num: Option<usize>,
                         row_key: String,
                         l_vals: Vec<String>,
                         r_vals: Vec<String>,
                         changed: Vec<usize>| {
        exp_status.push(status.to_string());
        exp_left_row.push(l_num.map(|n| n as i64));
        exp_right_row.push(r_num.map(|n| n as i64));
        let changed_names: Vec<&str> = changed
            .iter()
            .map(|&idx| common_left_cols[idx].as_str())
            .collect();
        exp_changed_cols.push(changed_names.join(", "));
        for c in 0..col_count {
            let cell = match status {
                "removed" => l_vals[c].clone(),
                "added" => r_vals[c].clone(),
                _ => {
                    if changed.contains(&c) {
                        format!("{} -> {}", l_vals[c], r_vals[c])
                    } else {
                        r_vals[c].clone()
                    }
                }
            };
            exp_col_vals[c].push(cell);
        }

        let bucket_count = match status {
            "added" => &mut ui_added_count,
            "removed" => &mut ui_removed_count,
            _ => &mut ui_modified_count,
        };
        if *bucket_count < ui_cap {
            *bucket_count += 1;
            ui_rows.push(CsvDiffRow {
                status: status.to_string(),
                left_row_num: l_num,
                right_row_num: r_num,
                row_key,
                left_values: l_vals,
                right_values: r_vals,
                changed_col_indices: changed,
            });
        }
    };

    if key_indices.is_empty() {
        // Row-by-row comparison
        let total = left_row_count.max(right_row_count);
        for r in 0..total {
            match (r < left_row_count, r < right_row_count) {
                (true, true) => {
                    let mut changed = Vec::new();
                    for c in 0..col_count {
                        if norm_val(&left_mat[c][r]) != norm_val(&right_mat[c][r]) {
                            changed.push(c);
                        }
                    }
                    if changed.is_empty() {
                        unchanged_count += 1;
                    } else {
                        modified_count += 1;
                        push_diff(
                            "modified",
                            Some(r + 1),
                            Some(r + 1),
                            format!("#{}", r + 1),
                            get_row(&left_mat, r),
                            get_row(&right_mat, r),
                            changed,
                        );
                    }
                }
                (true, false) => {
                    removed_count += 1;
                    push_diff(
                        "removed",
                        Some(r + 1),
                        None,
                        format!("#{}", r + 1),
                        get_row(&left_mat, r),
                        vec![String::new(); col_count],
                        Vec::new(),
                    );
                }
                (false, true) => {
                    added_count += 1;
                    push_diff(
                        "added",
                        None,
                        Some(r + 1),
                        format!("#{}", r + 1),
                        vec![String::new(); col_count],
                        get_row(&right_mat, r),
                        Vec::new(),
                    );
                }
                (false, false) => {}
            }
        }
    } else {
        // Key-based comparison (with deterministic occurrence suffix for duplicate keys)
        let build_key = |mat: &[Vec<String>], r: usize| -> (String, String) {
            let norm_parts: Vec<String> = key_indices
                .iter()
                .map(|&ci| norm_val(&mat[ci][r]))
                .collect();
            let disp_parts: Vec<String> = key_indices
                .iter()
                .map(|&ci| mat[ci][r].clone())
                .collect();
            (norm_parts.join("\x1f"), disp_parts.join(" | "))
        };

        let mut right_index: HashMap<String, usize> = HashMap::with_capacity(right_row_count);
        let mut right_occ: HashMap<String, usize> = HashMap::new();
        let mut right_disp_keys: Vec<String> = Vec::with_capacity(right_row_count);
        for r in 0..right_row_count {
            let (base_k, disp_k) = build_key(&right_mat, r);
            let occ = right_occ.entry(base_k.clone()).or_insert(0);
            *occ += 1;
            let unique_k = if *occ == 1 {
                base_k
            } else {
                format!("{}\x1e#{}", base_k, *occ)
            };
            right_index.insert(unique_k, r);
            right_disp_keys.push(disp_k);
        }

        let mut matched_right = vec![false; right_row_count];
        let mut left_occ: HashMap<String, usize> = HashMap::new();

        for l_r in 0..left_row_count {
            let (base_k, disp_k) = build_key(&left_mat, l_r);
            let occ = left_occ.entry(base_k.clone()).or_insert(0);
            *occ += 1;
            let unique_k = if *occ == 1 {
                base_k
            } else {
                format!("{}\x1e#{}", base_k, *occ)
            };

            if let Some(&r_r) = right_index.get(&unique_k) {
                matched_right[r_r] = true;
                let mut changed = Vec::new();
                for c in 0..col_count {
                    if norm_val(&left_mat[c][l_r]) != norm_val(&right_mat[c][r_r]) {
                        changed.push(c);
                    }
                }
                if changed.is_empty() {
                    unchanged_count += 1;
                } else {
                    modified_count += 1;
                    push_diff(
                        "modified",
                        Some(l_r + 1),
                        Some(r_r + 1),
                        disp_k,
                        get_row(&left_mat, l_r),
                        get_row(&right_mat, r_r),
                        changed,
                    );
                }
            } else {
                removed_count += 1;
                push_diff(
                    "removed",
                    Some(l_r + 1),
                    None,
                    disp_k,
                    get_row(&left_mat, l_r),
                    vec![String::new(); col_count],
                    Vec::new(),
                );
            }
        }

        for r_r in 0..right_row_count {
            if !matched_right[r_r] {
                added_count += 1;
                push_diff(
                    "added",
                    None,
                    Some(r_r + 1),
                    right_disp_keys[r_r].clone(),
                    vec![String::new(); col_count],
                    get_row(&right_mat, r_r),
                    Vec::new(),
                );
            }
        }
    }

    // Write full diff report to Parquet cache for 1-click CSV / Excel export
    let mut exp_cols: Vec<Column> = Vec::with_capacity(col_count + 4);
    exp_cols.push(Series::new("__diff_status".into(), exp_status).into());
    exp_cols.push(Series::new("__left_row".into(), exp_left_row).into());
    exp_cols.push(Series::new("__right_row".into(), exp_right_row).into());
    exp_cols.push(Series::new("__changed_columns".into(), exp_changed_cols).into());
    for (c_idx, cname) in common_left_cols.iter().enumerate() {
        exp_cols.push(
            Series::new(cname.as_str().into(), std::mem::take(&mut exp_col_vals[c_idx])).into(),
        );
    }

    let mut diff_df = DataFrame::new(exp_cols)
        .map_err(|e| format!("Failed building diff DataFrame: {}", e))?;
    let out_dir = results_dir()?;
    let result_id = next_result_id("csv_diff");
    let parquet_path = out_dir.join(format!("{result_id}.parquet"));
    let file = File::create(&parquet_path).map_err(|e| {
        format!(
            "Failed creating diff parquet {}: {}",
            parquet_path.display(),
            e
        )
    })?;
    ParquetWriter::new(file)
        .finish(&mut diff_df)
        .map_err(|e| format!("Failed writing diff parquet: {}", e))?;

    if let Ok(mut guard) = result_registry().lock() {
        guard.insert(result_id.clone(), parquet_path);
    }

    let total_diff_rows = added_count + removed_count + modified_count;
    let truncated = total_diff_rows > ui_rows.len();

    Ok(CsvDiffPayload {
        result_id,
        left_file_name,
        right_file_name,
        left_row_count,
        right_row_count,
        key_columns: resolved_key_names,
        columns: common_left_cols,
        only_in_left_columns,
        only_in_right_columns,
        added_count,
        removed_count,
        modified_count,
        unchanged_count,
        total_diff_rows,
        truncated,
        rows: ui_rows,
        duration_ms: start.elapsed().as_millis(),
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FolderCsvDiffEntry {
    pub file_name: String,
    /// "identical" | "changed" | "only_left" | "only_right"
    pub status: String,
    pub left_path: Option<String>,
    pub right_path: Option<String>,
    pub left_size_bytes: Option<u64>,
    pub right_size_bytes: Option<u64>,
    pub left_row_count: Option<usize>,
    pub right_row_count: Option<usize>,
    pub added_columns: Vec<String>,
    pub removed_columns: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FolderDiffPayload {
    pub left_folder: String,
    pub right_folder: String,
    pub total_files: usize,
    pub identical_count: usize,
    pub changed_count: usize,
    pub only_left_count: usize,
    pub only_right_count: usize,
    pub entries: Vec<FolderCsvDiffEntry>,
    pub duration_ms: u128,
}

fn files_bytes_equal(a: &Path, b: &Path, size_a: u64, size_b: u64) -> bool {
    use std::io::Read;
    if size_a != size_b {
        return false;
    }
    let (Ok(mut fa), Ok(mut fb)) = (File::open(a), File::open(b)) else {
        return false;
    };
    let mut buf_a = vec![0u8; 65536];
    let mut buf_b = vec![0u8; 65536];
    loop {
        let Ok(na) = fa.read(&mut buf_a) else {
            return false;
        };
        let Ok(nb) = fb.read(&mut buf_b) else {
            return false;
        };
        if na != nb {
            return false;
        }
        if na == 0 {
            return true;
        }
        if buf_a[..na] != buf_b[..nb] {
            return false;
        }
    }
}

fn fast_csv_row_count(path: &Path) -> Option<usize> {
    let df = LazyCsvReader::new(path)
        .with_has_header(true)
        .with_encoding(CsvEncoding::LossyUtf8)
        .with_infer_schema_length(Some(0))
        .finish()
        .ok()?
        .select([len().alias("__cnt")])
        .collect()
        .ok()?;
    df.column("__cnt")
        .ok()?
        .get(0)
        .ok()?
        .try_extract::<u64>()
        .ok()
        .map(|n| n as usize)
}

/// Compares all `.csv` files between two folders by filename (case-insensitive).
/// Uses a fast streaming byte check to mark identical files without parsing them,
/// and computes row count & header diffs for changed files.
pub fn compare_two_folders_impl(
    left_folder: &str,
    right_folder: &str,
) -> Result<FolderDiffPayload, String> {
    let start = std::time::Instant::now();
    let left_trimmed = left_folder.trim();
    let right_trimmed = right_folder.trim();
    if left_trimmed.is_empty() || right_trimmed.is_empty() {
        return Err("Select both Folder A (Baseline) and Folder B (Target).".to_string());
    }

    let left_csvs = crate::config::list_folder_csvs_impl(left_trimmed)?;
    let right_csvs = crate::config::list_folder_csvs_impl(right_trimmed)?;

    let mut left_by_lower: HashMap<String, crate::config::FolderCsvEntry> = HashMap::new();
    for f in left_csvs {
        left_by_lower.insert(f.name.to_ascii_lowercase(), f);
    }
    let mut right_by_lower: HashMap<String, crate::config::FolderCsvEntry> = HashMap::new();
    for f in right_csvs {
        right_by_lower.insert(f.name.to_ascii_lowercase(), f);
    }

    let mut all_keys: Vec<String> = left_by_lower
        .keys()
        .chain(right_by_lower.keys())
        .cloned()
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    all_keys.sort();

    let mut entries = Vec::with_capacity(all_keys.len());
    let mut identical_count = 0usize;
    let mut changed_count = 0usize;
    let mut only_left_count = 0usize;
    let mut only_right_count = 0usize;

    for key in all_keys {
        match (left_by_lower.get(&key), right_by_lower.get(&key)) {
            (Some(lf), Some(rf)) => {
                let lp = Path::new(&lf.path);
                let rp = Path::new(&rf.path);
                if files_bytes_equal(lp, rp, lf.size_bytes, rf.size_bytes) {
                    identical_count += 1;
                    entries.push(FolderCsvDiffEntry {
                        file_name: lf.name.clone(),
                        status: "identical".to_string(),
                        left_path: Some(lf.path.clone()),
                        right_path: Some(rf.path.clone()),
                        left_size_bytes: Some(lf.size_bytes),
                        right_size_bytes: Some(rf.size_bytes),
                        left_row_count: None,
                        right_row_count: None,
                        added_columns: Vec::new(),
                        removed_columns: Vec::new(),
                    });
                } else {
                    changed_count += 1;
                    let l_headers = crate::config::read_csv_headers(lp).unwrap_or_default();
                    let r_headers = crate::config::read_csv_headers(rp).unwrap_or_default();
                    let l_set: HashSet<String> =
                        l_headers.iter().map(|h| h.trim().to_ascii_lowercase()).collect();
                    let r_set: HashSet<String> =
                        r_headers.iter().map(|h| h.trim().to_ascii_lowercase()).collect();
                    let removed_columns: Vec<String> = l_headers
                        .iter()
                        .filter(|h| !r_set.contains(&h.trim().to_ascii_lowercase()))
                        .cloned()
                        .collect();
                    let added_columns: Vec<String> = r_headers
                        .iter()
                        .filter(|h| !l_set.contains(&h.trim().to_ascii_lowercase()))
                        .cloned()
                        .collect();

                    entries.push(FolderCsvDiffEntry {
                        file_name: lf.name.clone(),
                        status: "changed".to_string(),
                        left_path: Some(lf.path.clone()),
                        right_path: Some(rf.path.clone()),
                        left_size_bytes: Some(lf.size_bytes),
                        right_size_bytes: Some(rf.size_bytes),
                        left_row_count: fast_csv_row_count(lp),
                        right_row_count: fast_csv_row_count(rp),
                        added_columns,
                        removed_columns,
                    });
                }
            }
            (Some(lf), None) => {
                only_left_count += 1;
                entries.push(FolderCsvDiffEntry {
                    file_name: lf.name.clone(),
                    status: "only_left".to_string(),
                    left_path: Some(lf.path.clone()),
                    right_path: None,
                    left_size_bytes: Some(lf.size_bytes),
                    right_size_bytes: None,
                    left_row_count: None,
                    right_row_count: None,
                    added_columns: Vec::new(),
                    removed_columns: Vec::new(),
                });
            }
            (None, Some(rf)) => {
                only_right_count += 1;
                entries.push(FolderCsvDiffEntry {
                    file_name: rf.name.clone(),
                    status: "only_right".to_string(),
                    left_path: None,
                    right_path: Some(rf.path.clone()),
                    left_size_bytes: None,
                    right_size_bytes: Some(rf.size_bytes),
                    left_row_count: None,
                    right_row_count: None,
                    added_columns: Vec::new(),
                    removed_columns: Vec::new(),
                });
            }
            (None, None) => {}
        }
    }

    // Float changed files to the top, then missing/added files, then identical
    let rank = |s: &str| -> u8 {
        match s {
            "changed" => 0,
            "only_left" => 1,
            "only_right" => 2,
            _ => 3,
        }
    };
    entries.sort_by(|a, b| {
        rank(&a.status)
            .cmp(&rank(&b.status))
            .then_with(|| a.file_name.to_ascii_lowercase().cmp(&b.file_name.to_ascii_lowercase()))
    });

    Ok(FolderDiffPayload {
        left_folder: left_trimmed.to_string(),
        right_folder: right_trimmed.to_string(),
        total_files: entries.len(),
        identical_count,
        changed_count,
        only_left_count,
        only_right_count,
        entries,
        duration_ms: start.elapsed().as_millis(),
    })
}







