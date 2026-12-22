pub mod config;
pub mod engine;
pub mod precheck;
pub mod sql_converter;

use config::{
    delete_file_set_impl, get_files_fingerprint_impl, list_folder_csvs_impl,
    load_workspace_config_from_dir, read_csv_headers, upsert_file_set_impl, FolderCsvEntry,
    SlotSpec, WorkspaceConfigPayload,
};
use engine::{
    cache_csv_to_parquet_impl, check_csv_duplicates_impl, cleanup_old_cache_files_impl,
    compare_two_csvs_impl, compare_two_folders_impl, concat_matching_csvs_impl,
    execute_join_pipeline_with_folder_impl, export_result_impl, get_column_distinct_values_impl,
    get_filtered_result_page_impl, get_multi_filtered_sorted_result_page_impl,
    get_result_chart_data_impl, get_result_multi_pivot_data_impl, get_result_page_impl,
    get_result_pivot_data_impl, inspect_excel_sheet_impl, inspect_single_csv_impl,
    list_excel_sheets_impl, run_explorer_sql_with_extra_tables_impl, ChartSeriesPayload,
    ColumnDistinctValuesPayload, ColumnFilterSpec, ConcatCsvResultPayload, CsvDiffPayload,
    DuplicateCheckPayload, ExtraSqlTable, FolderDiffPayload, MultiPivotPayload,
    PipelineRunSummary, PivotDataPayload, PivotQueryRequest, PreviewPage,
    SingleCsvProfilePayload, SqlQueryResultPayload,
};
use precheck::{run_precheck_with_folder_impl, PrecheckReport};
use sql_converter::{
    delete_join_rule_impl, export_rules_impl, generate_rule_chain_from_sql_impl,
    generate_rule_from_sql_impl, import_config_json_impl, save_generated_rule_impl,
    save_rule_chain_impl, upsert_join_rule_impl, DraftJoinChain, DraftJoinRule,
    ImportConfigSummary,
};
use std::collections::{BTreeMap, HashMap};

#[tauri::command]
async fn get_csv_headers(file_path: String) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || read_csv_headers(std::path::Path::new(&file_path)))
        .await
        .map_err(|e| format!("Worker task failed: {}", e))?
}

#[tauri::command]
async fn get_files_fingerprint(paths: Vec<String>) -> Result<HashMap<String, String>, String> {
    tauri::async_runtime::spawn_blocking(move || get_files_fingerprint_impl(&paths))
        .await
        .map_err(|e| format!("Worker task failed: {}", e))?
}

#[tauri::command]
async fn list_folder_csvs(folder_path: String) -> Result<Vec<FolderCsvEntry>, String> {
    tauri::async_runtime::spawn_blocking(move || list_folder_csvs_impl(&folder_path))
        .await
        .map_err(|e| format!("Worker task failed: {}", e))?
}

#[tauri::command]
async fn upsert_file_set(
    config_dir: Option<String>,
    file_set_name: String,
    description: String,
    slots: BTreeMap<String, SlotSpec>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        upsert_file_set_impl(config_dir.as_deref(), &file_set_name, &description, slots)
    })
    .await
    .map_err(|e| format!("Worker task failed: {}", e))?
}

#[tauri::command]
async fn delete_file_set(
    config_dir: Option<String>,
    file_set_name: String,
) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        delete_file_set_impl(config_dir.as_deref(), &file_set_name)
    })
    .await
    .map_err(|e| format!("Worker task failed: {}", e))?
}

#[tauri::command]
async fn load_workspace_config(
    config_dir: Option<String>,
) -> Result<WorkspaceConfigPayload, String> {
    tauri::async_runtime::spawn_blocking(move || {
        load_workspace_config_from_dir(config_dir.as_deref())
    })
    .await
    .map_err(|e| format!("Worker task failed: {}", e))?
}

#[tauri::command]
async fn run_precheck(
    config_dir: Option<String>,
    active_file_set: String,
    folder_path: Option<String>,
    slot_file_map: HashMap<String, String>,
) -> Result<Vec<PrecheckReport>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        run_precheck_with_folder_impl(
            config_dir.as_deref(),
            &active_file_set,
            folder_path.as_deref(),
            &slot_file_map,
        )
    })
    .await
    .map_err(|e| format!("Worker task failed: {}", e))?
}

#[tauri::command]
async fn cache_csv_to_parquet(csv_path: String, cache_key: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || cache_csv_to_parquet_impl(&csv_path, &cache_key))
        .await
        .map_err(|e| format!("Worker task failed: {}", e))?
}

#[tauri::command]
async fn execute_join_pipeline(
    config_dir: Option<String>,
    active_file_set: String,
    folder_path: Option<String>,
    slot_file_map: HashMap<String, String>,
    rule_names: Vec<String>,
    use_parquet_cache: bool,
) -> Result<PipelineRunSummary, String> {
    tauri::async_runtime::spawn_blocking(move || {
        execute_join_pipeline_with_folder_impl(
            config_dir.as_deref(),
            &active_file_set,
            folder_path.as_deref(),
            &slot_file_map,
            &rule_names,
            use_parquet_cache,
        )
    })
    .await
    .map_err(|e| format!("Worker task failed: {}", e))?
}

#[tauri::command]
async fn get_result_page(
    result_id: String,
    offset: usize,
    limit: usize,
) -> Result<PreviewPage, String> {
    tauri::async_runtime::spawn_blocking(move || get_result_page_impl(&result_id, offset, limit))
        .await
        .map_err(|e| format!("Worker task failed: {}", e))?
}

#[tauri::command]
async fn get_result_chart_data(
    result_id: String,
    chart_type: String,
    x_column: String,
    y_column: Option<String>,
    aggregation: String,
    max_points: usize,
) -> Result<ChartSeriesPayload, String> {
    tauri::async_runtime::spawn_blocking(move || {
        get_result_chart_data_impl(
            &result_id,
            &chart_type,
            &x_column,
            y_column.as_deref(),
            &aggregation,
            max_points,
        )
    })
    .await
    .map_err(|e| format!("Worker task failed: {}", e))?
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn get_result_pivot_data(
    result_id: String,
    row_column: String,
    series_column: Option<String>,
    value_column: Option<String>,
    aggregation: String,
    filter_column: Option<String>,
    filter_value: Option<String>,
    sort_by: String,
    max_rows: usize,
    max_series: usize,
) -> Result<PivotDataPayload, String> {
    tauri::async_runtime::spawn_blocking(move || {
        get_result_pivot_data_impl(
            &result_id,
            &row_column,
            series_column.as_deref(),
            value_column.as_deref(),
            &aggregation,
            filter_column.as_deref(),
            filter_value.as_deref(),
            &sort_by,
            max_rows,
            max_series,
        )
    })
    .await
    .map_err(|e| format!("Worker task failed: {}", e))?
}

#[tauri::command]
async fn export_result(
    result_id: String,
    destination_path: String,
    format: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        export_result_impl(&result_id, &destination_path, &format)
    })
    .await
    .map_err(|e| format!("Worker task failed: {}", e))?
}

#[tauri::command]
async fn generate_rule_from_sql(sql: String, dialect: String) -> Result<DraftJoinRule, String> {
    tauri::async_runtime::spawn_blocking(move || generate_rule_from_sql_impl(&sql, &dialect))
        .await
        .map_err(|e| format!("Worker task failed: {}", e))?
}

#[tauri::command]
async fn generate_rule_chain_from_sql(
    sql: String,
    dialect: String,
) -> Result<DraftJoinChain, String> {
    tauri::async_runtime::spawn_blocking(move || generate_rule_chain_from_sql_impl(&sql, &dialect))
        .await
        .map_err(|e| format!("Worker task failed: {}", e))?
}

#[tauri::command]
async fn save_generated_rule(
    config_dir: Option<String>,
    rule_json: serde_json::Value,
    target_file: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        save_generated_rule_impl(config_dir.as_deref(), rule_json, &target_file)
    })
    .await
    .map_err(|e| format!("Worker task failed: {}", e))?
}

#[tauri::command]
async fn upsert_join_rule(
    config_dir: Option<String>,
    original_name: Option<String>,
    rule_json: serde_json::Value,
    target_file: String,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        upsert_join_rule_impl(
            config_dir.as_deref(),
            original_name.as_deref(),
            rule_json,
            &target_file,
        )
    })
    .await
    .map_err(|e| format!("Worker task failed: {}", e))?
}

#[tauri::command]
async fn delete_join_rule(config_dir: Option<String>, rule_name: String) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        delete_join_rule_impl(config_dir.as_deref(), &rule_name)
    })
    .await
    .map_err(|e| format!("Worker task failed: {}", e))?
}

#[tauri::command]
async fn save_rule_chain(
    config_dir: Option<String>,
    rules_json: Vec<serde_json::Value>,
    target_file: String,
) -> Result<usize, String> {
    tauri::async_runtime::spawn_blocking(move || {
        save_rule_chain_impl(config_dir.as_deref(), rules_json, &target_file)
    })
    .await
    .map_err(|e| format!("Worker task failed: {}", e))?
}

#[tauri::command]
async fn export_rules(
    config_dir: Option<String>,
    destination_path: String,
    rule_names: Vec<String>,
    include_file_sets: bool,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        export_rules_impl(
            config_dir.as_deref(),
            &destination_path,
            &rule_names,
            include_file_sets,
        )
    })
    .await
    .map_err(|e| format!("Worker task failed: {}", e))?
}

#[tauri::command]
async fn inspect_single_csv(csv_path: String) -> Result<SingleCsvProfilePayload, String> {
    tauri::async_runtime::spawn_blocking(move || inspect_single_csv_impl(&csv_path))
        .await
        .map_err(|e| format!("Worker task failed: {}", e))?
}

#[tauri::command]
async fn check_csv_duplicates(
    result_id: String,
    key_columns: Vec<String>,
    trim_and_ci: bool,
    limit: usize,
) -> Result<DuplicateCheckPayload, String> {
    tauri::async_runtime::spawn_blocking(move || {
        check_csv_duplicates_impl(&result_id, &key_columns, trim_and_ci, limit)
    })
    .await
    .map_err(|e| format!("Worker task failed: {}", e))?
}

#[tauri::command]
async fn get_filtered_result_page(
    result_id: String,
    filter_column: Option<String>,
    filter_value: Option<String>,
    nulls_only: Option<bool>,
    filters: Option<Vec<ColumnFilterSpec>>,
    sort_column: Option<String>,
    sort_desc: Option<bool>,
    offset: usize,
    limit: usize,
) -> Result<PreviewPage, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let has_sort = sort_column
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .is_some();
        if filters.is_some() || has_sort {
            let list = filters.unwrap_or_default();
            get_multi_filtered_sorted_result_page_impl(
                &result_id,
                &list,
                sort_column.as_deref(),
                sort_desc.unwrap_or(false),
                offset,
                limit,
            )
        } else {
            get_filtered_result_page_impl(
                &result_id,
                filter_column.as_deref(),
                filter_value.as_deref(),
                nulls_only.unwrap_or(false),
                offset,
                limit,
            )
        }
    })
    .await
    .map_err(|e| format!("Worker task failed: {}", e))?
}

#[tauri::command]
async fn get_column_distinct_values(
    result_id: String,
    column: String,
    other_filters: Option<Vec<ColumnFilterSpec>>,
    search: Option<String>,
    limit: Option<usize>,
) -> Result<ColumnDistinctValuesPayload, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let others = other_filters.unwrap_or_default();
        get_column_distinct_values_impl(
            &result_id,
            &column,
            &others,
            search.as_deref(),
            limit.unwrap_or(200),
        )
    })
    .await
    .map_err(|e| format!("Worker task failed: {}", e))?
}

#[tauri::command]
async fn get_result_multi_pivot_data(
    request: PivotQueryRequest,
) -> Result<MultiPivotPayload, String> {
    tauri::async_runtime::spawn_blocking(move || get_result_multi_pivot_data_impl(&request))
        .await
        .map_err(|e| format!("Worker task failed: {}", e))?
}

#[tauri::command]
async fn run_explorer_sql(
    result_id: String,
    primary_table_name: String,
    folder_path: Option<String>,
    sql: String,
    extra_tables: Option<Vec<ExtraSqlTable>>,
) -> Result<SqlQueryResultPayload, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let extras = extra_tables.unwrap_or_default();
        run_explorer_sql_with_extra_tables_impl(
            &result_id,
            &primary_table_name,
            folder_path.as_deref(),
            &sql,
            &extras,
        )
    })
    .await
    .map_err(|e| format!("Worker task failed: {}", e))?
}

#[tauri::command]
async fn concat_matching_csvs(
    csv_paths: Vec<String>,
    add_source_column: bool,
    ignore_case: bool,
) -> Result<ConcatCsvResultPayload, String> {
    tauri::async_runtime::spawn_blocking(move || {
        concat_matching_csvs_impl(&csv_paths, add_source_column, ignore_case)
    })
    .await
    .map_err(|e| format!("Worker task failed: {}", e))?
}

#[tauri::command]
async fn import_config_json(
    config_dir: Option<String>,
    source_path: String,
) -> Result<ImportConfigSummary, String> {
    tauri::async_runtime::spawn_blocking(move || {
        import_config_json_impl(config_dir.as_deref(), &source_path)
    })
    .await
    .map_err(|e| format!("Worker task failed: {}", e))?
}

#[tauri::command]
async fn list_excel_sheets(excel_path: String) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || list_excel_sheets_impl(&excel_path))
        .await
        .map_err(|e| format!("Worker task failed: {}", e))?
}

#[tauri::command]
async fn inspect_excel_sheet(
    excel_path: String,
    sheet_name: Option<String>,
    header_row: usize,
) -> Result<SingleCsvProfilePayload, String> {
    tauri::async_runtime::spawn_blocking(move || {
        inspect_excel_sheet_impl(&excel_path, sheet_name.as_deref(), header_row)
    })
    .await
    .map_err(|e| format!("Worker task failed: {}", e))?
}

#[tauri::command]
async fn compare_two_csvs(
    left_path: String,
    right_path: String,
    key_columns: Vec<String>,
    trim_and_ci: bool,
    max_diff_rows: usize,
) -> Result<CsvDiffPayload, String> {
    tauri::async_runtime::spawn_blocking(move || {
        compare_two_csvs_impl(
            &left_path,
            &right_path,
            &key_columns,
            trim_and_ci,
            max_diff_rows,
        )
    })
    .await
    .map_err(|e| format!("Worker task failed: {}", e))?
}

#[tauri::command]
async fn compare_two_folders(
    left_folder: String,
    right_folder: String,
) -> Result<FolderDiffPayload, String> {
    tauri::async_runtime::spawn_blocking(move || {
        compare_two_folders_impl(&left_folder, &right_folder)
    })
    .await
    .map_err(|e| format!("Worker task failed: {}", e))?
}

#[tauri::command]
fn get_app_version() -> String {
    env!("TAT_APP_VERSION").to_string()
}

#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    let trimmed = url.trim();
    if !trimmed.starts_with("https://github.com/YongTat/TatCsvAnalyzer/") {
        return Err("Only official TatCsvAnalyser GitHub links can be opened.".to_string());
    }
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("cmd")
            .args(["/C", "start", "", trimmed])
            .spawn()
            .map_err(|e| format!("Failed opening browser: {}", e))?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(trimmed)
            .spawn()
            .map_err(|e| format!("Failed opening browser: {}", e))?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(trimmed)
            .spawn()
            .map_err(|e| format!("Failed opening browser: {}", e))?;
    }
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|_app| {
            // Auto-clean cached .parquet files older than 24 hours in the background
            std::thread::spawn(|| {
                let _ = cleanup_old_cache_files_impl(24 * 60 * 60);
            });
            Ok(())
        })
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .invoke_handler(tauri::generate_handler![
            get_app_version,
            open_external_url,
            get_csv_headers,
            get_files_fingerprint,
            list_folder_csvs,
            upsert_file_set,
            delete_file_set,
            load_workspace_config,
            run_precheck,
            cache_csv_to_parquet,
            execute_join_pipeline,
            get_result_page,
            get_filtered_result_page,
            get_column_distinct_values,
            get_result_chart_data,
            get_result_pivot_data,
            get_result_multi_pivot_data,
            inspect_single_csv,
            list_excel_sheets,
            inspect_excel_sheet,
            compare_two_csvs,
            compare_two_folders,
            check_csv_duplicates,
            run_explorer_sql,
            concat_matching_csvs,
            export_result,
            generate_rule_from_sql,
            generate_rule_chain_from_sql,
            save_generated_rule,
            upsert_join_rule,
            delete_join_rule,
            save_rule_chain,
            export_rules,
            import_config_json
        ])
        .run(tauri::generate_context!())
        .expect("error while running TatCsvAnalyser");
}
