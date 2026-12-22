import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open, save } from "@tauri-apps/plugin-dialog";
import {
  AlertTriangle,
  BarChart3,
  BookmarkPlus,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Code2,
  Download,
  FileSearch,
  FolderOpen,
  KeyRound,
  Play,
  RefreshCw,
  Table2,
} from "lucide-react";
import { ResultPivotView } from "../components/ResultPivotView";
import { SearchableSelect } from "../components/SearchableSelect";
import { SqlAutocompleteTextarea } from "../components/SqlAutocompleteTextarea";
import {
  ColumnDistinctValuesResponse,
  TableColumnFilter,
  TableSortSpec,
  VirtualPreviewTable,
} from "../components/VirtualPreviewTable";
import {
  DuplicateCheckPayload,
  ExplorerSqlLaunchRequest,
  FolderCsvEntry,
  PreviewPage,
  SingleCsvProfilePayload,
  SqlQueryResultPayload,
} from "../types";

export interface OpenTabSqlTable {
  name: string;
  result_id: string;
  columns: string[];
}

interface CsvExplorerProps {
  folderPath: string | null;
  folderCsvs: FolderCsvEntry[];
  launchRequest?: ExplorerSqlLaunchRequest | null;
  initialProfile?: SingleCsvProfilePayload | null;
  externalTableName?: string;
  otherOpenTables?: OpenTabSqlTable[];
  onSaveAsRule?: (sql: string) => void;
  onTitleChange?: (title: string) => void;
  onProfileChange?: (resultId: string, columns: string[]) => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function isExcelPath(path: string): boolean {
  return /\.(xlsx|xls|xlsb|ods)$/i.test(path.trim());
}

export const CsvExplorer: React.FC<CsvExplorerProps> = ({
  folderPath,
  folderCsvs,
  launchRequest = null,
  initialProfile = null,
  externalTableName,
  otherOpenTables = [],
  onSaveAsRule,
  onTitleChange,
  onProfileChange,
}) => {
  const [selectedPath, setSelectedPath] = useState<string>("");
  const [excelSheets, setExcelSheets] = useState<string[]>([]);
  const [excelSheet, setExcelSheet] = useState<string>("");
  const [excelHeaderRow, setExcelHeaderRow] = useState<number>(1);
  const [profile, setProfile] = useState<SingleCsvProfilePayload | null>(
    initialProfile
  );
  const [pickerExpanded, setPickerExpanded] = useState<boolean>(
    !initialProfile
  );
  const [inspecting, setInspecting] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const [subTab, setSubTab] = useState<"preview" | "pivot" | "sql" | "profile">(
    "preview"
  );

  // Filtered & sorted preview state (supports multiple simultaneous column filters with AND logic)
  const [page, setPage] = useState<PreviewPage | null>(null);
  const [pageLoading, setPageLoading] = useState<boolean>(false);
  const [pageLimit, setPageLimit] = useState<number>(100);
  const [appliedFilters, setAppliedFilters] = useState<TableColumnFilter[]>([]);
  const [sortSpec, setSortSpec] = useState<TableSortSpec | null>(null);

  // Column profile filter state
  const [profileSearch, setProfileSearch] = useState<string>("");
  const [issuesOnly, setIssuesOnly] = useState<boolean>(false);

  // Composite key duplicate checker state
  const [dupKeyCols, setDupKeyCols] = useState<string[]>([]);
  const [dupTrimCi, setDupTrimCi] = useState<boolean>(true);
  const [dupLoading, setDupLoading] = useState<boolean>(false);
  const [dupResult, setDupResult] = useState<DuplicateCheckPayload | null>(
    null
  );

  // Ad-hoc Polars SQL Query state
  const sqlTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [tableName, setTableName] = useState<string>(
    externalTableName ||
      (initialProfile ? initialProfile.file_name.replace(/\.csv$/i, "") : "")
  );

  useEffect(() => {
    if (externalTableName && externalTableName.trim()) {
      setTableName(externalTableName.trim());
    }
  }, [externalTableName]);
  const [sqlText, setSqlText] = useState<string>("SELECT * FROM data LIMIT 100");
  const [sqlRunning, setSqlRunning] = useState<boolean>(false);
  const [sqlError, setSqlError] = useState<string | null>(null);
  const [sqlResult, setSqlResult] = useState<SqlQueryResultPayload | null>(null);
  const [sqlPage, setSqlPage] = useState<PreviewPage | null>(null);
  const [sqlPageLoading, setSqlPageLoading] = useState<boolean>(false);
  const [sqlPageLimit, setSqlPageLimit] = useState<number>(100);
  const [sqlViewMode, setSqlViewMode] = useState<"table" | "pivot">("table");

  const loadPage = useCallback(
    async (
      resultId: string,
      offset: number,
      limit: number,
      flts: TableColumnFilter[],
      sort: TableSortSpec | null = null
    ) => {
      setPageLoading(true);
      try {
        const nextPage = await invoke<PreviewPage>("get_filtered_result_page", {
          resultId,
          filters: flts.map((f) => ({
            col: f.col,
            val: f.val,
            nulls_only: f.nullsOnly,
            selected_values: f.selectedValues ?? [],
          })),
          sortColumn: sort?.col ?? null,
          sortDesc: sort?.desc ?? false,
          offset,
          limit,
        });
        setPage(nextPage);
      } catch (err) {
        setError(String(err));
      } finally {
        setPageLoading(false);
      }
    },
    []
  );

  const runInspect = useCallback(
    async (
      pathToInspect: string,
      sheetOverride?: string,
      headerRowOverride?: number
    ) => {
      const trimmed = pathToInspect.trim();
      if (!trimmed) return;
      setInspecting(true);
      setError(null);
      setStatusMsg(null);
      setDupResult(null);
      setDupKeyCols([]);
      setSqlResult(null);
      setSqlPage(null);
      setSqlError(null);
      setAppliedFilters([]);
      setSortSpec(null);

      try {
        let res: SingleCsvProfilePayload;
        if (isExcelPath(trimmed)) {
          const sheets = await invoke<string[]>("list_excel_sheets", {
            excelPath: trimmed,
          });
          setExcelSheets(sheets);
          const chosenSheet =
            sheetOverride && sheets.includes(sheetOverride)
              ? sheetOverride
              : sheets[0] ?? "";
          const hdr = Math.max(1, headerRowOverride ?? 1);
          setExcelSheet(chosenSheet);
          setExcelHeaderRow(hdr);
          res = await invoke<SingleCsvProfilePayload>("inspect_excel_sheet", {
            excelPath: trimmed,
            sheetName: chosenSheet || null,
            headerRow: hdr,
          });
          setTableName(chosenSheet || "excel_sheet");
        } else {
          setExcelSheets([]);
          setExcelSheet("");
          setExcelHeaderRow(1);
          res = await invoke<SingleCsvProfilePayload>("inspect_single_csv", {
            csvPath: trimmed,
          });
          setTableName(res.file_name.replace(/\.csv$/i, ""));
        }

        setProfile(res);
        setSelectedPath(trimmed);
        setPickerExpanded(false);
        onTitleChange?.(res.file_name);
        onProfileChange?.(res.result_id, res.columns);
        await loadPage(res.result_id, 0, pageLimit, [], null);
        return res;
      } catch (err) {
        setError(String(err));
        return null;
      } finally {
        setInspecting(false);
      }
    },
    [loadPage, pageLimit, onTitleChange, onProfileChange]
  );

  // Load page 0 automatically when opened with a pre-computed combined CSV profile
  const initialLoadedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!initialProfile || initialLoadedRef.current === initialProfile.result_id) {
      return;
    }
    initialLoadedRef.current = initialProfile.result_id;
    setProfile(initialProfile);
    setPickerExpanded(false);
    setTableName(initialProfile.file_name.replace(/\.csv$/i, ""));
    setAppliedFilters([]);
    setSortSpec(null);
    onProfileChange?.(initialProfile.result_id, initialProfile.columns);
    loadPage(initialProfile.result_id, 0, pageLimit, [], null);
  }, [initialProfile, loadPage, pageLimit, onProfileChange]);

  // Handle "Open in CSV Explorer" handoff from Pre-Analysis Check reports
  const lastLaunchIdRef = useRef<number | null>(null);
  useEffect(() => {
    if (!launchRequest || launchRequest.id === lastLaunchIdRef.current) return;
    lastLaunchIdRef.current = launchRequest.id;
    let cancelled = false;

    (async () => {
      setSubTab("sql");
      setSqlText(launchRequest.sql);
      setSqlError(null);
      const loaded = await runInspect(launchRequest.csvPath);
      if (cancelled || !loaded) return;
      setSqlRunning(true);
      try {
        const stem = loaded.file_name.replace(/\.csv$/i, "");
        const res = await invoke<SqlQueryResultPayload>("run_explorer_sql", {
          resultId: loaded.result_id,
          primaryTableName: stem,
          folderPath: folderPath ?? null,
          sql: launchRequest.sql,
          extraTables: otherOpenTables.map((t) => ({
            name: t.name,
            result_id: t.result_id,
          })),
        });
        if (cancelled) return;
        setSqlResult(res);
        setSqlViewMode("table");
        const nextPage = await invoke<PreviewPage>("get_result_page", {
          resultId: res.result_id,
          offset: 0,
          limit: sqlPageLimit,
        });
        if (!cancelled) {
          setSqlPage(nextPage);
        }
      } catch (err) {
        if (!cancelled) {
          setSqlError(String(err));
          setSqlResult(null);
          setSqlPage(null);
        }
      } finally {
        if (!cancelled) setSqlRunning(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [launchRequest, runInspect, folderPath, sqlPageLimit, otherOpenTables]);

  const handleBrowseAnyCsv = async () => {
    const picked = await open({
      multiple: false,
      directory: false,
      title: "Select any CSV or Excel file to inspect",
      filters: [
        {
          name: "CSV & Excel Files",
          extensions: ["csv", "txt", "xlsx", "xls", "xlsb", "ods"],
        },
        { name: "CSV Files", extensions: ["csv", "txt"] },
        { name: "Excel Workbooks", extensions: ["xlsx", "xls", "xlsb", "ods"] },
      ],
    });
    if (typeof picked === "string" && picked.trim().length > 0) {
      setSelectedPath(picked);
      await runInspect(picked);
    }
  };

  const handleFiltersChange = async (nextFilters: TableColumnFilter[]) => {
    if (!profile) return;
    setAppliedFilters(nextFilters);
    await loadPage(profile.result_id, 0, pageLimit, nextFilters, sortSpec);
  };

  const handleSortChange = async (nextSort: TableSortSpec | null) => {
    if (!profile) return;
    setSortSpec(nextSort);
    await loadPage(profile.result_id, 0, pageLimit, appliedFilters, nextSort);
  };

  const fetchDistinctValues = useCallback(
    async (
      colName: string,
      otherFilters: TableColumnFilter[],
      search: string
    ): Promise<ColumnDistinctValuesResponse> => {
      if (!profile) {
        return { column: colName, total_distinct: 0, truncated: false, values: [] };
      }
      return invoke<ColumnDistinctValuesResponse>("get_column_distinct_values", {
        resultId: profile.result_id,
        column: colName,
        otherFilters: otherFilters.map((f) => ({
          col: f.col,
          val: f.val,
          nulls_only: f.nullsOnly,
          selected_values: f.selectedValues ?? [],
        })),
        search: search.trim() ? search.trim() : null,
        limit: 200,
      });
    },
    [profile]
  );

  const handleJumpToNulls = async (colName: string) => {
    if (!profile) return;
    const colLower = colName.toLowerCase();
    const rest = appliedFilters.filter((f) => f.col.toLowerCase() !== colLower);
    const nextFilters: TableColumnFilter[] = [
      ...rest,
      { col: colName, val: "", nullsOnly: true, selectedValues: [] },
    ];
    setAppliedFilters(nextFilters);
    setSubTab("preview");
    await loadPage(profile.result_id, 0, pageLimit, nextFilters, sortSpec);
  };

  const toggleDupKeyCol = (colName: string) => {
    setDupKeyCols((prev) =>
      prev.includes(colName)
        ? prev.filter((c) => c !== colName)
        : [...prev, colName]
    );
  };

  const handleCheckDuplicates = async () => {
    if (!profile || dupKeyCols.length === 0) return;
    setDupLoading(true);
    setError(null);
    try {
      const res = await invoke<DuplicateCheckPayload>("check_csv_duplicates", {
        resultId: profile.result_id,
        keyColumns: dupKeyCols,
        trimAndCi: dupTrimCi,
        limit: 100,
      });
      setDupResult(res);
    } catch (err) {
      setError(String(err));
    } finally {
      setDupLoading(false);
    }
  };

  const handleExport = async (format: "csv" | "xlsx" | "parquet") => {
    if (!profile) return;
    const baseName = profile.file_name
      .replace(/\.(csv|xlsx|xls|xlsb|ods)$/i, "")
      .replace(/[\\/:*?"<>|]+/g, "_");
    const dest = await save({
      title: `Export ${profile.file_name} as ${format.toUpperCase()}`,
      defaultPath: `${baseName}.${format}`,
      filters: [{ name: format.toUpperCase(), extensions: [format] }],
    });
    if (!dest) return;
    try {
      const savedPath = await invoke<string>("export_result", {
        resultId: profile.result_id,
        destinationPath: dest,
        format,
      });
      setStatusMsg(`Exported to ${savedPath}`);
    } catch (err) {
      setError(String(err));
    }
  };

  const loadSqlPage = useCallback(
    async (resId: string, offset: number, limit: number) => {
      setSqlPageLoading(true);
      try {
        const nextPage = await invoke<PreviewPage>("get_result_page", {
          resultId: resId,
          offset,
          limit,
        });
        setSqlPage(nextPage);
      } catch (err) {
        setSqlError(String(err));
      } finally {
        setSqlPageLoading(false);
      }
    },
    []
  );

  const handleRunSql = async (overrideSql?: string) => {
    if (!profile) return;
    const query = (overrideSql ?? sqlText).trim();
    if (!query) return;
    setSqlRunning(true);
    setSqlError(null);
    try {
      const stem =
        tableName.trim().replace(/\.csv$/i, "") ||
        profile.file_name.replace(/\.csv$/i, "");
      const res = await invoke<SqlQueryResultPayload>("run_explorer_sql", {
        resultId: profile.result_id,
        primaryTableName: stem,
        folderPath: folderPath ?? null,
        sql: query,
        extraTables: otherOpenTables.map((t) => ({
          name: t.name,
          result_id: t.result_id,
        })),
      });
      setSqlResult(res);
      setSqlViewMode("table");
      await loadSqlPage(res.result_id, 0, sqlPageLimit);
    } catch (err) {
      setSqlError(String(err));
      setSqlResult(null);
      setSqlPage(null);
    } finally {
      setSqlRunning(false);
    }
  };

  const insertIntoSql = (snippet: string) => {
    const el = sqlTextareaRef.current;
    if (!el) {
      setSqlText((prev) => (prev ? `${prev} ${snippet}` : snippet));
      return;
    }
    const start = el.selectionStart ?? sqlText.length;
    const end = el.selectionEnd ?? sqlText.length;
    const next = sqlText.slice(0, start) + snippet + sqlText.slice(end);
    setSqlText(next);
    requestAnimationFrame(() => {
      el.focus();
      const pos = start + snippet.length;
      el.setSelectionRange(pos, pos);
    });
  };

  const handleExportSql = async (format: "csv" | "xlsx" | "parquet") => {
    if (!sqlResult) return;
    const dest = await save({
      title: `Export SQL Result as ${format.toUpperCase()}`,
      defaultPath: `sql_query_result.${format}`,
      filters: [{ name: format.toUpperCase(), extensions: [format] }],
    });
    if (!dest) return;
    try {
      const savedPath = await invoke<string>("export_result", {
        resultId: sqlResult.result_id,
        destinationPath: dest,
        format,
      });
      setStatusMsg(`Exported SQL result to ${savedPath}`);
    } catch (err) {
      setSqlError(String(err));
    }
  };

  const colsWithIssuesCount = useMemo(() => {
    if (!profile) return 0;
    return profile.profiles.filter((p) => p.null_count > 0 || p.blank_count > 0)
      .length;
  }, [profile]);

  const filteredProfiles = useMemo(() => {
    if (!profile) return [];
    const q = profileSearch.trim().toLowerCase();
    return profile.profiles.filter((p) => {
      if (
        issuesOnly &&
        p.null_count === 0 &&
        p.blank_count === 0 &&
        p.duplicate_count === 0
      ) {
        return false;
      }
      if (q && !p.name.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [profile, profileSearch, issuesOnly]);

  return (
    <div className="stack">
      {/* Top File Picker Card (auto-collapses once a CSV is loaded) */}
      <div
        className="card"
        style={
          !pickerExpanded && profile
            ? { padding: "10px 16px", marginBottom: 0 }
            : { marginBottom: 0 }
        }
      >
        <div
          className="card-header"
          style={
            !pickerExpanded && profile
              ? { marginBottom: 0, flexWrap: "wrap", gap: 8 }
              : { flexWrap: "wrap", gap: 8 }
          }
        >
          <div className="row-flex" style={{ gap: 10, flexWrap: "wrap" }}>
            <h3 className="card-title row-flex">
              <FileSearch size={17} color="#38bdf8" />
              {!pickerExpanded && profile
                ? profile.file_name
                : "Single-CSV Explorer & Pivot Chart"}
            </h3>
            {!pickerExpanded && profile ? (
              <span
                className="muted mono"
                style={{ fontSize: 11 }}
                title={profile.file_path}
              >
                {profile.file_path}
              </span>
            ) : (
              <div className="muted" style={{ fontSize: 12, width: "100%" }}>
                Inspect, filter, check nulls/duplicates, run SQL, and build
                Pivot Charts on any single CSV — no join rule required.
              </div>
            )}
          </div>

          <div className="row-flex" style={{ gap: 6 }}>
            {profile && (
              <>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => setPickerExpanded((prev) => !prev)}
                  title={
                    pickerExpanded
                      ? "Collapse file picker"
                      : "Expand to select a different CSV"
                  }
                >
                  {pickerExpanded ? (
                    <>
                      <ChevronUp size={14} />
                      Hide Picker
                    </>
                  ) : (
                    <>
                      <ChevronDown size={14} />
                      Change CSV
                    </>
                  )}
                </button>
                {excelSheets.length > 0 && (
                  <>
                    <select
                      className="select"
                      style={{
                        width: "auto",
                        minWidth: 120,
                        maxWidth: 200,
                        height: 28,
                        padding: "2px 8px",
                        fontSize: 12,
                      }}
                      value={excelSheet}
                      disabled={inspecting}
                      title="Select Excel worksheet"
                      onChange={(e) => {
                        const nextSheet = e.target.value;
                        setExcelSheet(nextSheet);
                        runInspect(profile.file_path, nextSheet, excelHeaderRow);
                      }}
                    >
                      {excelSheets.map((sh) => (
                        <option key={sh} value={sh}>
                          Sheet: {sh}
                        </option>
                      ))}
                    </select>
                    <label
                      className="row-flex muted"
                      style={{ fontSize: 11, gap: 4 }}
                      title="1-based row number containing column headers"
                    >
                      Header row:
                      <input
                        type="number"
                        className="input mono"
                        min={1}
                        value={excelHeaderRow}
                        disabled={inspecting}
                        onChange={(e) => {
                          const nextHdr = Math.max(1, Number(e.target.value) || 1);
                          setExcelHeaderRow(nextHdr);
                          runInspect(profile.file_path, excelSheet, nextHdr);
                        }}
                        style={{
                          width: 52,
                          height: 28,
                          padding: "2px 6px",
                          fontSize: 12,
                        }}
                      />
                    </label>
                  </>
                )}
                <button
                  className="btn btn-sm"
                  onClick={() =>
                    excelSheets.length > 0
                      ? runInspect(profile.file_path, excelSheet, excelHeaderRow)
                      : runInspect(profile.file_path)
                  }
                  disabled={inspecting}
                >
                  <RefreshCw size={14} />
                  Reload
                </button>
                <button
                  className="btn btn-sm"
                  onClick={() => handleExport("csv")}
                >
                  <Download size={14} />
                  Export CSV
                </button>
                <button
                  className="btn btn-sm"
                  onClick={() => handleExport("xlsx")}
                >
                  <Download size={14} />
                  Export Excel
                </button>
              </>
            )}
          </div>
        </div>

        {(pickerExpanded || !profile) && (
          <>
            <div
              className="row-flex"
              style={{ gap: 10, alignItems: "flex-end" }}
            >
              <div style={{ flex: 1, minWidth: 260 }}>
                <label className="field-label">
                  Select CSV from Working Folder ({folderCsvs.length})
                </label>
                <SearchableSelect
                  options={folderCsvs.map((f) => ({
                    value: f.path,
                    label: f.name,
                    meta: formatBytes(f.size_bytes),
                  }))}
                  value={
                    folderCsvs.some((f) => f.path === selectedPath)
                      ? selectedPath
                      : ""
                  }
                  onChange={(val) => {
                    if (val) {
                      setSelectedPath(val);
                      runInspect(val);
                    }
                  }}
                  disabled={inspecting || folderCsvs.length === 0}
                  placeholder={
                    folderCsvs.length > 0
                      ? "-- Pick or search a CSV to inspect --"
                      : folderPath
                        ? "No CSV files found in working folder"
                        : "Select a working folder or click Browse CSV / Excel"
                  }
                  searchPlaceholder="Type to search CSV file name..."
                />
              </div>

              <button
                className="btn"
                onClick={handleBrowseAnyCsv}
                disabled={inspecting}
              >
                <FolderOpen size={15} />
                Browse CSV / Excel…
              </button>

              {selectedPath && (
                <button
                  className="btn btn-primary"
                  onClick={() =>
                    isExcelPath(selectedPath)
                      ? runInspect(selectedPath, excelSheet, excelHeaderRow)
                      : runInspect(selectedPath)
                  }
                  disabled={inspecting}
                >
                  <FileSearch size={15} />
                  {inspecting ? "Inspecting…" : "Inspect File"}
                </button>
              )}
            </div>

            {profile && (
              <div className="muted mono" style={{ fontSize: 11, marginTop: 8 }}>
                Loaded: {profile.file_path}
              </div>
            )}
          </>
        )}
      </div>

      {error && <div className="alert alert-err">{error}</div>}
      {statusMsg && <div className="alert alert-ok">{statusMsg}</div>}

      {!profile && !inspecting && (
        <div
          className="card"
          style={{ textAlign: "center", padding: "36px 20px" }}
        >
          <FileSearch
            size={32}
            color="#38bdf8"
            style={{ marginBottom: 10, opacity: 0.8 }}
          />
          <div style={{ fontWeight: 600, fontSize: 15, marginBottom: 6 }}>
            Pick any CSV above to start exploring
          </div>
          <div className="muted" style={{ fontSize: 13 }}>
            You can preview &amp; filter rows, build 2D Pivot Charts &amp;
            Tables, check null/blank counts per column, and verify
            single/composite key uniqueness without defining a join.
          </div>
        </div>
      )}

      {profile && (
        <>
          {/* KPI Strip */}
          <div className="kpi-grid">
            <div className="kpi">
              <div className="kpi-label">Total Rows</div>
              <div className="kpi-val">
                {profile.row_count.toLocaleString()}
              </div>
            </div>
            <div className="kpi">
              <div className="kpi-label">Columns</div>
              <div className="kpi-val">{profile.column_count}</div>
            </div>
            <div className="kpi">
              <div className="kpi-label">Cols with Nulls / Blanks</div>
              <div
                className="kpi-val"
                style={{
                  color: colsWithIssuesCount > 0 ? "#fbbf24" : "#22c55e",
                }}
              >
                {colsWithIssuesCount}
              </div>
            </div>
            <div className="kpi">
              <div className="kpi-label">Load &amp; Profile Time</div>
              <div className="kpi-val">{profile.duration_ms} ms</div>
            </div>
          </div>

          {/* Sub-Tabs Card */}
          <div className="card">
            <div
              className="row-flex"
              style={{
                justifyContent: "space-between",
                marginBottom: 14,
                borderBottom: "1px solid var(--border)",
                paddingBottom: 10,
              }}
            >
              <div className="row-flex" style={{ gap: 6 }}>
                <button
                  className={`btn btn-sm ${subTab === "preview" ? "btn-primary" : ""}`}
                  onClick={() => setSubTab("preview")}
                >
                  <Table2 size={14} />
                  Data Preview
                </button>
                <button
                  className={`btn btn-sm ${subTab === "pivot" ? "btn-primary" : ""}`}
                  onClick={() => setSubTab("pivot")}
                >
                  <BarChart3 size={14} />
                  Pivot Chart &amp; Table
                </button>
                <button
                  className={`btn btn-sm ${subTab === "sql" ? "btn-primary" : ""}`}
                  onClick={() => setSubTab("sql")}
                >
                  <Code2 size={14} />
                  SQL Query
                </button>
                <button
                  className={`btn btn-sm ${subTab === "profile" ? "btn-primary" : ""}`}
                  onClick={() => setSubTab("profile")}
                >
                  <KeyRound size={14} />
                  Column Profile &amp; Duplicates
                </button>
              </div>

              <span className="chip mono">{profile.file_name}</span>
            </div>

            {/* SUB-TAB 1: DATA PREVIEW WITH IN-HEADER FILTER & DRAG-REORDER */}
            {subTab === "preview" && (
              <div className="stack">
                <VirtualPreviewTable
                  page={page}
                  loading={pageLoading}
                  activeFilters={appliedFilters}
                  unfilteredTotalRows={profile.row_count}
                  onFiltersChange={handleFiltersChange}
                  onFetchDistinctValues={fetchDistinctValues}
                  sort={sortSpec}
                  onSortChange={handleSortChange}
                  onPageChange={(nextOffset) =>
                    loadPage(
                      profile.result_id,
                      nextOffset,
                      pageLimit,
                      appliedFilters,
                      sortSpec
                    )
                  }
                  onLimitChange={(nextLimit) => {
                    setPageLimit(nextLimit);
                    loadPage(
                      profile.result_id,
                      0,
                      nextLimit,
                      appliedFilters,
                      sortSpec
                    );
                  }}
                />
              </div>
            )}

            {/* SUB-TAB 2: PIVOT CHART & TABLE */}
            {subTab === "pivot" && (
              <ResultPivotView
                resultId={profile.result_id}
                columns={profile.columns}
              />
            )}

            {/* SUB-TAB 3: AD-HOC POLARS SQL QUERY */}
            {subTab === "sql" && (
              <div className="stack">
                <div
                  style={{
                    padding: 12,
                    borderRadius: 8,
                    background: "rgba(15, 23, 42, 0.45)",
                    border: "1px solid var(--border)",
                  }}
                >
                  <div
                    className="row-flex"
                    style={{
                      justifyContent: "space-between",
                      marginBottom: 8,
                      flexWrap: "wrap",
                      gap: 8,
                    }}
                  >
                    <div
                      className="row-flex muted"
                      style={{ fontSize: 12, gap: 6, flexWrap: "wrap" }}
                    >
                      <span>
                        Query table <span className="mono">data</span> or
                      </span>
                      {(() => {
                        const norm = tableName
                          .trim()
                          .replace(/\.csv$/i, "")
                          .toLowerCase();
                        const isReserved = norm === "data";
                        const isDuplicate =
                          norm.length > 0 &&
                          otherOpenTables.some(
                            (t) => t.name.trim().toLowerCase() === norm
                          );
                        const hasConflict = isReserved || isDuplicate;
                        return (
                          <>
                            <input
                              className="input mono"
                              value={tableName}
                              onChange={(e) => {
                                const next = e.target.value;
                                setTableName(next);
                                const trimmed = next.trim();
                                const nextNorm = trimmed
                                  .replace(/\.csv$/i, "")
                                  .toLowerCase();
                                const conflict =
                                  !nextNorm ||
                                  nextNorm === "data" ||
                                  otherOpenTables.some(
                                    (t) =>
                                      t.name.trim().toLowerCase() === nextNorm
                                  );
                                if (trimmed && !conflict) {
                                  onTitleChange?.(trimmed);
                                }
                              }}
                              title={
                                isReserved
                                  ? '"data" is reserved for the active tab'
                                  : isDuplicate
                                    ? "Another open tab already uses this SQL table name"
                                    : "Rename this SQL table (and tab title) to reference it in queries"
                              }
                              placeholder="table_name"
                              style={{
                                width: 170,
                                padding: "2px 7px",
                                fontSize: 12,
                                height: 26,
                                color: hasConflict ? "#fb7185" : "#38bdf8",
                                borderColor: hasConflict
                                  ? "#fb7185"
                                  : "rgba(56, 189, 248, 0.35)",
                              }}
                            />
                            {hasConflict && (
                              <span
                                style={{
                                  color: "#fb7185",
                                  fontSize: 11,
                                  fontWeight: 600,
                                }}
                              >
                                {isReserved
                                  ? '("data" is reserved)'
                                  : "(duplicate tab name)"}
                              </span>
                            )}
                          </>
                        );
                      })()}
                      <span>
                        (or <span className="mono">JOIN</span> other open tabs /
                        folder CSVs). <span className="mono">Ctrl+Enter</span>{" "}
                        to run.
                      </span>
                    </div>
                    <div className="row-flex" style={{ gap: 6 }}>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => {
                          const q = "SELECT * FROM data LIMIT 100";
                          setSqlText(q);
                          handleRunSql(q);
                        }}
                      >
                        Top 100
                      </button>
                      {profile.columns.length > 0 && (
                        <>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => {
                              const c0 = profile.columns[0];
                              const q = `SELECT "${c0}", COUNT(*) AS row_count\nFROM data\nGROUP BY "${c0}"\nORDER BY row_count DESC\nLIMIT 50`;
                              setSqlText(q);
                              handleRunSql(q);
                            }}
                          >
                            Group Count
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => {
                              const c0 = profile.columns[0];
                              const q = `SELECT *\nFROM data\nWHERE "${c0}" IS NULL\nLIMIT 100`;
                              setSqlText(q);
                              handleRunSql(q);
                            }}
                          >
                            Find Nulls
                          </button>
                        </>
                      )}
                      {onSaveAsRule && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={!sqlText.trim()}
                          onClick={() => {
                            const stem =
                              tableName.trim().replace(/\.csv$/i, "") ||
                              profile.file_name.replace(/\.csv$/i, "");
                            const quotedStem = /^[A-Za-z_][A-Za-z0-9_]*$/.test(
                              stem
                            )
                              ? stem
                              : `"${stem.replace(/"/g, '""')}"`;
                            const normalized = sqlText.replace(
                              /\b(FROM|JOIN)\s+data\b/gi,
                              `$1 ${quotedStem}`
                            );
                            onSaveAsRule(normalized);
                          }}
                          title="Send this SQL query to the SQL Rule Generator to save as a reusable check/join rule"
                        >
                          <BookmarkPlus size={13} />
                          Save as Rule
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        disabled={sqlRunning || !sqlText.trim()}
                        onClick={() => handleRunSql()}
                      >
                        <Play size={13} />
                        {sqlRunning ? "Running…" : "Run SQL"}
                      </button>
                    </div>
                  </div>

                  {/* Clickable open-tab table chips for cross-tab SQL JOINs */}
                  {otherOpenTables.length > 0 && (
                    <div
                      className="row-flex"
                      style={{
                        flexWrap: "wrap",
                        gap: 5,
                        marginBottom: 6,
                      }}
                    >
                      <span className="muted" style={{ fontSize: 11 }}>
                        Other Open Tabs (click to insert):
                      </span>
                      {otherOpenTables.map((t) => (
                        <button
                          key={t.result_id + ":" + t.name}
                          type="button"
                          className="chip mono"
                          style={{
                            cursor: "pointer",
                            fontSize: 11,
                            padding: "2px 7px",
                            color: "#22c55e",
                            borderColor: "rgba(34, 197, 94, 0.35)",
                          }}
                          onClick={() =>
                            insertIntoSql(
                              /^[A-Za-z_][A-Za-z0-9_]*$/.test(t.name)
                                ? t.name
                                : `"${t.name.replace(/"/g, '""')}"`
                            )
                          }
                          title={`Insert open tab table "${t.name}" (${t.columns.length} columns)`}
                        >
                          {t.name}
                        </button>
                      ))}
                    </div>
                  )}

                  {/* Clickable column chips for quick insertion */}
                  <div
                    className="row-flex"
                    style={{
                      flexWrap: "wrap",
                      gap: 5,
                      marginBottom: 8,
                      maxHeight: 74,
                      overflowY: "auto",
                    }}
                  >
                    <span className="muted" style={{ fontSize: 11 }}>
                      Columns (click to insert):
                    </span>
                    {profile.columns.map((c) => (
                      <button
                        key={c}
                        type="button"
                        className="chip mono"
                        style={{
                          cursor: "pointer",
                          fontSize: 11,
                          padding: "2px 7px",
                          color: "var(--text)",
                        }}
                        onClick={() =>
                          insertIntoSql(
                            /^[A-Za-z_][A-Za-z0-9_]*$/.test(c)
                              ? c
                              : `"${c.replace(/"/g, '""')}"`
                          )
                        }
                        title={`Insert ${c}`}
                      >
                        {c}
                      </button>
                    ))}
                  </div>

                  <SqlAutocompleteTextarea
                    textareaRef={sqlTextareaRef}
                    rows={5}
                    value={sqlText}
                    onChange={setSqlText}
                    onRunShortcut={() => handleRunSql()}
                    primaryTableName={
                      tableName.trim().replace(/\.csv$/i, "") ||
                      profile.file_name.replace(/\.csv$/i, "")
                    }
                    primaryColumns={profile.columns}
                    extraTables={otherOpenTables}
                    folderCsvs={folderCsvs}
                    placeholder="SELECT * FROM data WHERE ... LIMIT 100  (Ctrl+Space for suggestions, Ctrl+Enter to run)"
                  />
                </div>

                {sqlError && <div className="alert alert-err">{sqlError}</div>}

                {sqlResult && (
                  <div className="stack">
                    <div
                      className="row-flex"
                      style={{
                        justifyContent: "space-between",
                        flexWrap: "wrap",
                        gap: 8,
                      }}
                    >
                      <div className="row-flex" style={{ gap: 8 }}>
                        <span className="badge badge-ok">
                          {sqlResult.row_count.toLocaleString()} rows ×{" "}
                          {sqlResult.columns.length} cols
                        </span>
                        <span className="muted" style={{ fontSize: 12 }}>
                          {sqlResult.duration_ms} ms · Tables:{" "}
                          <span className="mono">
                            {sqlResult.registered_tables.join(", ")}
                          </span>
                        </span>
                      </div>
                      <div className="row-flex" style={{ gap: 6 }}>
                        <button
                          className={`btn btn-sm ${sqlViewMode === "table" ? "btn-primary" : ""}`}
                          onClick={() => setSqlViewMode("table")}
                        >
                          <Table2 size={13} />
                          Table
                        </button>
                        <button
                          className={`btn btn-sm ${sqlViewMode === "pivot" ? "btn-primary" : ""}`}
                          onClick={() => setSqlViewMode("pivot")}
                        >
                          <BarChart3 size={13} />
                          Pivot Result
                        </button>
                        <button
                          className="btn btn-sm"
                          onClick={() => handleExportSql("csv")}
                        >
                          <Download size={13} />
                          Export CSV
                        </button>
                        <button
                          className="btn btn-sm"
                          onClick={() => handleExportSql("xlsx")}
                        >
                          <Download size={13} />
                          Export Excel
                        </button>
                      </div>
                    </div>

                    {sqlViewMode === "table" ? (
                      <VirtualPreviewTable
                        page={sqlPage}
                        loading={sqlPageLoading}
                        onPageChange={(nextOffset) =>
                          loadSqlPage(
                            sqlResult.result_id,
                            nextOffset,
                            sqlPageLimit
                          )
                        }
                        onLimitChange={(nextLimit) => {
                          setSqlPageLimit(nextLimit);
                          loadSqlPage(sqlResult.result_id, 0, nextLimit);
                        }}
                      />
                    ) : (
                      <ResultPivotView
                        resultId={sqlResult.result_id}
                        columns={sqlResult.columns}
                      />
                    )}
                  </div>
                )}
              </div>
            )}

            {/* SUB-TAB 3: COLUMN PROFILE & COMPOSITE DUPLICATE CHECKER */}
            {subTab === "profile" && (
              <div className="stack">
                {/* Composite Key Duplicate Checker */}
                <div
                  style={{
                    padding: 14,
                    borderRadius: 10,
                    background: "rgba(15, 23, 42, 0.45)",
                    border: "1px solid var(--border)",
                  }}
                >
                  <div
                    className="row-flex"
                    style={{
                      justifyContent: "space-between",
                      marginBottom: 8,
                    }}
                  >
                    <div
                      className="row-flex"
                      style={{ fontWeight: 700, fontSize: 13 }}
                    >
                      <KeyRound size={15} color="#38bdf8" />
                      Single / Composite Key Duplicate Checker
                    </div>
                    <div className="row-flex" style={{ gap: 10 }}>
                      <label
                        className="row-flex"
                        style={{ fontSize: 12, cursor: "pointer", gap: 6 }}
                      >
                        <input
                          type="checkbox"
                          checked={dupTrimCi}
                          onChange={(e) => setDupTrimCi(e.target.checked)}
                        />
                        Trim &amp; Case-Insensitive
                      </label>
                      {dupKeyCols.length > 0 && (
                        <button
                          className="btn btn-sm"
                          onClick={() => {
                            setDupKeyCols([]);
                            setDupResult(null);
                          }}
                        >
                          Clear Keys
                        </button>
                      )}
                      <button
                        className="btn btn-sm btn-primary"
                        disabled={dupKeyCols.length === 0 || dupLoading}
                        onClick={handleCheckDuplicates}
                      >
                        {dupLoading
                          ? "Checking…"
                          : `Check Duplicates (${dupKeyCols.length} col${dupKeyCols.length === 1 ? "" : "s"})`}
                      </button>
                    </div>
                  </div>

                  <div className="muted" style={{ fontSize: 12, marginBottom: 8 }}>
                    Click one or more columns below to verify uniqueness (e.g.
                    select a primary key or composite key):
                  </div>

                  <div
                    className="row-flex"
                    style={{
                      flexWrap: "wrap",
                      gap: 6,
                      maxHeight: 110,
                      overflowY: "auto",
                    }}
                  >
                    {profile.columns.map((c) => {
                      const active = dupKeyCols.includes(c);
                      return (
                        <button
                          key={c}
                          type="button"
                          className={`btn btn-sm mono ${active ? "btn-primary" : ""}`}
                          style={{ fontSize: 11, padding: "4px 9px" }}
                          onClick={() => toggleDupKeyCol(c)}
                        >
                          {c}
                        </button>
                      );
                    })}
                  </div>

                  {dupResult && (
                    <div style={{ marginTop: 12 }}>
                      {dupResult.duplicate_key_groups === 0 ? (
                        <div className="alert alert-ok row-flex">
                          <CheckCircle2 size={16} />
                          <span>
                            <strong>All keys unique!</strong>{" "}
                            {dupResult.distinct_keys.toLocaleString()} distinct
                            key combinations across{" "}
                            {dupResult.total_rows.toLocaleString()} rows for{" "}
                            <span className="mono">
                              [{dupResult.key_columns.join(", ")}]
                            </span>
                            .
                          </span>
                        </div>
                      ) : (
                        <div className="stack" style={{ gap: 10 }}>
                          <div className="alert alert-warn row-flex">
                            <AlertTriangle size={16} />
                            <span>
                              Found{" "}
                              <strong>
                                {dupResult.duplicate_key_groups.toLocaleString()}
                              </strong>{" "}
                              duplicate key groups (
                              <strong>
                                {dupResult.extra_duplicate_rows.toLocaleString()}
                              </strong>{" "}
                              extra duplicate rows) for{" "}
                              <span className="mono">
                                [{dupResult.key_columns.join(", ")}]
                              </span>
                              .
                            </span>
                          </div>

                          <div
                            style={{
                              maxHeight: 240,
                              overflowY: "auto",
                              border: "1px solid var(--border)",
                              borderRadius: 8,
                            }}
                          >
                            <table className="table">
                              <thead>
                                <tr>
                                  {dupResult.key_columns.map((kc) => (
                                    <th key={kc} className="mono">
                                      {kc}
                                    </th>
                                  ))}
                                  <th style={{ textAlign: "right" }}>
                                    Occurrences
                                  </th>
                                </tr>
                              </thead>
                              <tbody>
                                {dupResult.top_duplicates.map((grp, i) => (
                                  <tr key={i}>
                                    {grp.values.map((val, j) => (
                                      <td key={j} className="mono">
                                        {val}
                                      </td>
                                    ))}
                                    <td
                                      className="mono"
                                      style={{
                                        textAlign: "right",
                                        fontWeight: 700,
                                        color: "#fbbf24",
                                      }}
                                    >
                                      {grp.count.toLocaleString()}
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {/* Per-Column Quality Profile Table */}
                <div>
                  <div
                    className="row-flex"
                    style={{
                      justifyContent: "space-between",
                      marginBottom: 10,
                    }}
                  >
                    <div style={{ fontWeight: 700, fontSize: 13 }}>
                      Per-Column Data Quality ({filteredProfiles.length} /{" "}
                      {profile.profiles.length} columns)
                    </div>
                    <div className="row-flex" style={{ gap: 10 }}>
                      <input
                        className="input"
                        style={{ width: 200 }}
                        placeholder="Search column name…"
                        value={profileSearch}
                        onChange={(e) => setProfileSearch(e.target.value)}
                      />
                      <label
                        className="row-flex"
                        style={{ fontSize: 12, cursor: "pointer", gap: 6 }}
                      >
                        <input
                          type="checkbox"
                          checked={issuesOnly}
                          onChange={(e) => setIssuesOnly(e.target.checked)}
                        />
                        Nulls / Blanks / Dups only
                      </label>
                    </div>
                  </div>

                  <div
                    style={{
                      overflowX: "auto",
                      maxHeight: 420,
                      overflowY: "auto",
                      border: "1px solid var(--border)",
                      borderRadius: 8,
                    }}
                  >
                    <table className="table">
                      <thead>
                        <tr>
                          <th>Column</th>
                          <th>Type</th>
                          <th style={{ textAlign: "right" }}>Nulls</th>
                          <th style={{ textAlign: "right" }}>Blanks</th>
                          <th style={{ textAlign: "right" }}>Unique</th>
                          <th style={{ textAlign: "right" }}>Duplicates</th>
                          <th>Min / Max</th>
                          <th>Sample Values</th>
                          <th>Action</th>
                        </tr>
                      </thead>
                      <tbody>
                        {filteredProfiles.map((colProf) => {
                          const missingTotal =
                            colProf.null_count + colProf.blank_count;
                          return (
                            <tr key={colProf.name}>
                              <td className="mono" style={{ fontWeight: 600 }}>
                                {colProf.name}
                              </td>
                              <td className="mono muted" style={{ fontSize: 11 }}>
                                {colProf.dtype}
                              </td>
                              <td
                                className="mono"
                                style={{
                                  textAlign: "right",
                                  color:
                                    colProf.null_count > 0
                                      ? "#f87171"
                                      : undefined,
                                  fontWeight:
                                    colProf.null_count > 0 ? 700 : undefined,
                                }}
                              >
                                {colProf.null_count.toLocaleString()}
                              </td>
                              <td
                                className="mono"
                                style={{
                                  textAlign: "right",
                                  color:
                                    colProf.blank_count > 0
                                      ? "#fbbf24"
                                      : undefined,
                                  fontWeight:
                                    colProf.blank_count > 0 ? 700 : undefined,
                                }}
                              >
                                {colProf.blank_count.toLocaleString()}
                              </td>
                              <td
                                className="mono"
                                style={{ textAlign: "right" }}
                              >
                                {colProf.unique_count.toLocaleString()}
                              </td>
                              <td
                                className="mono"
                                style={{ textAlign: "right" }}
                              >
                                {colProf.duplicate_count.toLocaleString()}
                              </td>
                              <td
                                className="mono muted"
                                style={{ fontSize: 11, maxWidth: 180 }}
                              >
                                {colProf.min_value || colProf.max_value
                                  ? `${colProf.min_value ?? "—"} … ${colProf.max_value ?? "—"}`
                                  : "—"}
                              </td>
                              <td
                                className="mono muted"
                                style={{ fontSize: 11, maxWidth: 220 }}
                              >
                                {colProf.sample_values.length > 0
                                  ? colProf.sample_values.join(", ")
                                  : "—"}
                              </td>
                              <td>
                                {missingTotal > 0 ? (
                                  <button
                                    className="btn btn-sm"
                                    style={{ fontSize: 11, padding: "3px 8px" }}
                                    onClick={() =>
                                      handleJumpToNulls(colProf.name)
                                    }
                                  >
                                    View Nulls ({missingTotal})
                                  </button>
                                ) : (
                                  <span
                                    className="badge badge-ok"
                                    style={{ fontSize: 10 }}
                                  >
                                    Clean
                                  </span>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
};
