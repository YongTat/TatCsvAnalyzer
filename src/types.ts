export interface SlotSpec {
  required_columns: string[];
}

export interface FileSetSpec {
  description: string;
  slots: Record<string, SlotSpec>;
}

export interface FileSetsConfig {
  version: number;
  file_sets: Record<string, FileSetSpec>;
}

export interface JoinEndpoint {
  file_set?: string;
  slot?: string;
  from_output?: string;
  alias?: string;
}

export interface JoinKeySpec {
  left: string;
  right: string;
  trim: boolean;
  case_insensitive: boolean;
}

export interface SelectColumnsSpec {
  left: string[];
  right: string[];
}

export interface PrecheckSpec {
  check_missing_columns: boolean;
  flag_unmatched_left_keys: boolean;
  flag_duplicate_right_keys: boolean;
  sample_limit: number;
}

export interface PassCondition {
  /** "zero_rows" (== 0), "non_empty" (> 0), "eq", "lte", "gte", "lt", "gt" */
  mode: string;
  threshold: number;
}

export interface JoinRule {
  name: string;
  group?: string | null;
  description: string;
  left: JoinEndpoint;
  right: JoinEndpoint;
  keys: JoinKeySpec[];
  join_type: string;
  select_columns: SelectColumnsSpec;
  precheck: PrecheckSpec;
  save_as?: string | null;
  sql_query?: string | null;
  pass_condition?: PassCondition | null;
}

export interface ExplorerSqlLaunchRequest {
  id: number;
  csvPath: string;
  sql: string;
  title?: string;
}

export interface WorkspaceConfigPayload {
  config_dir: string;
  file_sets: FileSetsConfig;
  join_rules: JoinRule[];
  overrides_applied: boolean;
  warnings: string[];
}

export interface SessionContext {
  active_file_set: string | null;
  folder_path: string | null;
  /** Keyed by `${file_set}.${slot}` -> absolute CSV path */
  slot_files: Record<string, string>;
}

export interface PrecheckReport {
  rule_name: string;
  missing_left_columns: string[];
  missing_right_columns: string[];
  unmatched_left_key_count: number;
  sample_unmatched_keys: string[];
  duplicate_right_key_count: number;
  warnings: string[];
  passed: boolean;
  sql_row_count?: number | null;
  pass_condition_summary?: string | null;
}

export interface StepExecutionSummary {
  rule_name: string;
  save_as: string | null;
  result_id: string;
  row_count: number;
  columns: string[];
  parquet_path: string;
  duration_ms: number;
}

export interface PipelineRunSummary {
  steps: StepExecutionSummary[];
  final_result_id: string | null;
  final_row_count: number;
  final_columns: string[];
}

export interface PreviewPage {
  total_rows: number;
  offset: number;
  limit: number;
  columns: string[];
  rows: string[][];
}

export interface DraftSelectedColumns {
  left: string[];
  right: string[];
  unqualified: string[];
}

export interface DraftJoinRule {
  name: string;
  description: string;
  left_alias: string;
  right_alias: string;
  left_file_set: string;
  left_slot: string;
  left_from_output?: string | null;
  right_file_set: string;
  right_slot: string;
  keys: JoinKeySpec[];
  join_type: string;
  selected_columns: DraftSelectedColumns;
  save_as?: string | null;
  sql_query?: string | null;
  pass_condition?: PassCondition | null;
  warnings: string[];
}

export interface DraftJoinChain {
  chain_name: string;
  steps: DraftJoinRule[];
  warnings: string[];
}

export interface FolderCsvEntry {
  name: string;
  stem: string;
  path: string;
  size_bytes: number;
}

export interface PrecheckSnapshot {
  reports: PrecheckReport[];
  lastRunAt: string;
  activeFileSet: string;
  slotFiles: Record<string, string>;
  fileFingerprints: Record<string, string>;
  rulesSignature: string;
}

export interface ChartPoint {
  label: string;
  value: number;
}

export interface ChartSeriesPayload {
  chart_type: string;
  x_column: string;
  y_column?: string | null;
  aggregation: string;
  points: ChartPoint[];
  total_groups: number;
}

export interface PivotDataPayload {
  row_column: string;
  series_column?: string | null;
  value_column?: string | null;
  aggregation: string;
  row_labels: string[];
  series_labels: string[];
  matrix: number[][];
  row_totals: number[];
  col_totals: number[];
  grand_total: number;
  total_rows_matched: number;
  total_series_matched: number;
}

export interface PivotMetricSpec {
  aggregation: "count" | "sum" | "mean" | "min" | "max";
  value_column?: string | null;
}

export interface PivotFilterSpec {
  column: string;
  value: string;
  exact: boolean;
}

export interface PivotQueryRequest {
  result_id: string;
  row_columns: string[];
  series_columns: string[];
  metrics: PivotMetricSpec[];
  filters: PivotFilterSpec[];
  sort_by: "total_desc" | "label_asc";
  max_rows: number;
  max_series: number;
}

export interface MultiPivotPayload {
  row_columns: string[];
  series_columns: string[];
  metric_labels: string[];
  row_tuples: string[][];
  row_labels: string[];
  series_labels: string[];
  matrix: number[][];
  row_totals: number[];
  col_totals: number[];
  grand_total: number;
  total_rows_matched: number;
  total_series_matched: number;
  rows_after_filter: number;
}

export interface ColumnProfile {
  name: string;
  dtype: string;
  null_count: number;
  blank_count: number;
  non_empty_count: number;
  unique_count: number;
  duplicate_count: number;
  min_value?: string | null;
  max_value?: string | null;
  sample_values: string[];
}

export interface SingleCsvProfilePayload {
  result_id: string;
  file_name: string;
  file_path: string;
  row_count: number;
  column_count: number;
  duration_ms: number;
  columns: string[];
  profiles: ColumnProfile[];
}

export interface DuplicateKeyGroup {
  values: string[];
  count: number;
}

export interface DuplicateCheckPayload {
  key_columns: string[];
  total_rows: number;
  distinct_keys: number;
  duplicate_key_groups: number;
  extra_duplicate_rows: number;
  top_duplicates: DuplicateKeyGroup[];
}

export interface SqlQueryResultPayload {
  result_id: string;
  row_count: number;
  columns: string[];
  duration_ms: number;
  registered_tables: string[];
}

export interface ConcatFileRowCount {
  file_name: string;
  row_count: number;
}

export interface ConcatCsvResultPayload {
  profile: SingleCsvProfilePayload;
  file_count: number;
  per_file_rows: ConcatFileRowCount[];
}

export interface CsvDiffRow {
  status: "added" | "removed" | "modified";
  left_row_num: number | null;
  right_row_num: number | null;
  row_key: string;
  left_values: string[];
  right_values: string[];
  changed_col_indices: number[];
}

export interface CsvDiffPayload {
  result_id: string;
  left_file_name: string;
  right_file_name: string;
  left_row_count: number;
  right_row_count: number;
  key_columns: string[];
  columns: string[];
  only_in_left_columns: string[];
  only_in_right_columns: string[];
  added_count: number;
  removed_count: number;
  modified_count: number;
  unchanged_count: number;
  total_diff_rows: number;
  truncated: boolean;
  rows: CsvDiffRow[];
  duration_ms: number;
}

export interface FolderCsvDiffEntry {
  file_name: string;
  status: "identical" | "changed" | "only_left" | "only_right";
  left_path: string | null;
  right_path: string | null;
  left_size_bytes: number | null;
  right_size_bytes: number | null;
  left_row_count: number | null;
  right_row_count: number | null;
  added_columns: string[];
  removed_columns: string[];
}

export interface FolderDiffPayload {
  left_folder: string;
  right_folder: string;
  total_files: number;
  identical_count: number;
  changed_count: number;
  only_left_count: number;
  only_right_count: number;
  entries: FolderCsvDiffEntry[];
  duration_ms: number;
}

export type ActiveTab =
  | "precheck"
  | "explorer"
  | "compare"
  | "runner"
  | "editor"
  | "generator";
